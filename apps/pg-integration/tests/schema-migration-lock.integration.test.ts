import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PrismaPg } from '@prisma/adapter-pg'
import { withSchemaMigrationLock } from '@basaltkit/prisma'

// BK-005: the per-schema migration lock, through a real Prisma 7 interactive
// transaction. Same schema → serialized; different schemas → in parallel.
// Gated on TEST_DATABASE_URL.
const url = process.env['TEST_DATABASE_URL']

type Client = Parameters<typeof withSchemaMigrationLock>[0] & { $disconnect(): Promise<void> }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!url)('withSchemaMigrationLock on PostgreSQL', () => {
  let admin: Client

  beforeAll(async () => {
    const clientModule: string = '../generated/client/index.js'
    const { PrismaClient } = (await import(clientModule)) as { PrismaClient: new (options: unknown) => Client }
    admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 10 }) })
  })

  afterAll(async () => {
    await admin?.$disconnect()
  })

  async function overlap(schemaA: string, schemaB: string): Promise<boolean> {
    const spans: [number, number][] = []
    const hold = async () => {
      const start = Date.now()
      await sleep(400)
      spans.push([start, Date.now()])
    }
    await Promise.all([
      withSchemaMigrationLock(admin, schemaA, hold),
      withSchemaMigrationLock(admin, schemaB, hold),
    ])
    const [a, b] = spans as [[number, number], [number, number]]
    return a[0] < b[1] && b[0] < a[1]
  }

  it('serializes two migrations of the same schema', async () => {
    expect(await overlap('tenant_lock_a', 'tenant_lock_a')).toBe(false)
  })

  it('lets different schemas migrate at the same time', async () => {
    expect(await overlap('tenant_lock_a', 'tenant_lock_b')).toBe(true)
  })

  it('releases the lock when the migration throws', async () => {
    await expect(withSchemaMigrationLock(admin, 'tenant_lock_c', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    await expect(withSchemaMigrationLock(admin, 'tenant_lock_c', async () => 'ok', { timeoutMs: 5_000 })).resolves.toBe('ok')
  })
})
