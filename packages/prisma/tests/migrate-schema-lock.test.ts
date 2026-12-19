import { describe, expect, it } from 'vitest'
import { migrateTenants, SCHEMA_MIGRATION_LOCK, type MigrateFn, type SchemaProvisioner } from '../src/index.js'

// BK-005 (SmartLand): Prisma's database-wide advisory lock made tenants
// migrated at the same time fail with P1002. Schema mode now locks per schema.
function fakeClient() {
  const locks: unknown[][] = []
  const executed: string[] = []
  const tx: SchemaProvisioner = {
    $executeRawUnsafe: async (query, ...values) => {
      if (query.includes('pg_advisory_xact_lock')) locks.push(values)
      return 0
    },
  }
  const client = {
    $executeRawUnsafe: async (query: string) => {
      executed.push(query)
      return 0
    },
    $queryRawUnsafe: async () => [{ count: 3 }],
    transactions: [] as { maxWait?: number; timeout?: number }[],
    async $transaction<T>(fn: (tx: SchemaProvisioner) => Promise<T>, options?: { maxWait?: number; timeout?: number }) {
      client.transactions.push(options ?? {})
      return fn(tx)
    },
  }
  return { client, locks, executed }
}

describe('migrateTenants per-schema lock (BK-005)', () => {
  it('locks each tenant schema and tells the migrator it holds the lock', async () => {
    const { client, locks } = fakeClient()
    const seen: Parameters<MigrateFn>[0][] = []
    const results = await migrateTenants({
      tenants: ['a', 'b'],
      target: { mode: 'schema', url: 'postgresql://host/app', provision: client },
      migrate: async (info) => {
        seen.push(info)
      },
    })
    expect(results.every((r) => r.ok)).toBe(true)
    expect(locks).toEqual([
      [SCHEMA_MIGRATION_LOCK, 'tenant_a'],
      [SCHEMA_MIGRATION_LOCK, 'tenant_b'],
    ])
    expect(seen.map((i) => i.schemaLocked)).toEqual([true, true])
    expect(client.transactions[0]?.timeout).toBe(10 * 60_000)
  })

  it('schemaLock: { timeoutMs } bounds the transaction', async () => {
    const { client } = fakeClient()
    await migrateTenants({
      tenants: ['a'],
      target: { mode: 'schema', url: 'postgresql://host/app', provision: client },
      migrate: async () => {},
      schemaLock: { timeoutMs: 1234 },
    })
    expect(client.transactions[0]?.timeout).toBe(1234)
  })

  it('schemaLock: false, or a provisioner without $transaction, keeps Prisma\'s lock', async () => {
    const { client, locks } = fakeClient()
    const seen: Parameters<MigrateFn>[0][] = []
    const migrate: MigrateFn = async (info) => {
      seen.push(info)
    }
    await migrateTenants({ tenants: ['a'], target: { mode: 'schema', url: 'postgresql://host/app', provision: client }, migrate, schemaLock: false })
    const plain: SchemaProvisioner = { $executeRawUnsafe: async () => 0 }
    await migrateTenants({ tenants: ['b'], target: { mode: 'schema', url: 'postgresql://host/app', provision: plain }, migrate })
    expect(locks).toEqual([])
    expect(seen.map((i) => i.schemaLocked)).toEqual([undefined, undefined])
  })

  it('a failing migration is still reported per tenant', async () => {
    const { client } = fakeClient()
    const results = await migrateTenants({
      tenants: ['a', 'b'],
      target: { mode: 'schema', url: 'postgresql://host/app', provision: client },
      migrate: async ({ tenantId }) => {
        if (tenantId === 'a') throw new Error('boom')
      },
    })
    expect(results.map((r) => [r.tenantId, r.ok])).toEqual([['a', false], ['b', true]])
  })
})
