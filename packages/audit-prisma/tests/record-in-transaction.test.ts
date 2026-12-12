import { Audit, type AuditEntry } from '@basaltkit/audit'
import { describe, expect, it } from 'vitest'
import { PrismaAuditStore, type PrismaAuditClient } from '../src/index.js'

/**
 * BK-U21 · `record(event, payload, { tx })` writes through the transaction
 * client Prisma hands to `$transaction(async (tx) => ...)`, never through the
 * store's own client (another connection, outside the caller's transaction).
 */
type Row = Record<string, unknown> & { chain?: string | null; seq?: number | null; hash?: string | null; id: string }

function client(name: string, rows: Row[], raw: string[], rawError?: Error) {
  const c: PrismaAuditClient & { name: string; creates: number } = {
    name,
    creates: 0,
    auditEntry: {
      async create({ data }: { data: Row }) {
        c.creates++
        rows.push({ ...data })
        return data as never
      },
      async findMany(args: { where?: { chain?: string; id?: string }; take?: number }) {
        let out = rows.filter((r) => (args.where?.chain === undefined || r.chain === args.where.chain) && (args.where?.id === undefined || r.id === args.where.id))
        out = [...out].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))
        return (args.take === undefined ? out : out.slice(0, args.take)) as never
      },
    },
    async $executeRawUnsafe(query: string) {
      raw.push(query)
      if (rawError) throw rawError
      return 1
    },
  }
  return c
}

describe('PrismaAuditStore.inTransaction', () => {
  it('writes through the tx client and takes the chain advisory lock first', async () => {
    const committed: Row[] = []
    const staged: Row[] = []
    const raw: string[] = []
    const own = client('own', committed, raw)
    const tx = client('tx', staged, raw)
    const audit = new Audit(new PrismaAuditStore(own), undefined, undefined, { integrity: 'hash-chain' })

    const entry: AuditEntry = await audit.record('unit:created', { id: 'u1' }, { tx })
    expect(own.creates).toBe(0)
    expect(tx.creates).toBe(1)
    expect(entry.seq).toBe(1)
    expect(raw).toEqual(['SELECT pg_advisory_xact_lock(1096114543, hashtext($1))'])
  })

  it('skips the lock from then on where the database has no advisory locks (MySQL, SQLite)', async () => {
    const raw: string[] = []
    const store = new PrismaAuditStore(client('own', [], raw))
    const missing = new Error('Raw query failed. Code: `1305`. Message: `FUNCTION app.pg_advisory_xact_lock does not exist`')
    const audit = new Audit(store, undefined, undefined, { integrity: 'hash-chain' })
    await audit.record('a', {}, { tx: client('tx', [], raw, missing) })
    await audit.record('b', {}, { tx: client('tx', [], raw, missing) })
    expect(raw).toHaveLength(1)
  })

  it('rethrows any other lock failure (a deadlock aborts the caller transaction)', async () => {
    const store = new PrismaAuditStore(client('own', [], []))
    const audit = new Audit(store, undefined, undefined, { integrity: 'hash-chain' })
    const deadlock = new Error('deadlock detected')
    await expect(audit.record('a', {}, { tx: client('tx', [], [], deadlock) })).rejects.toThrow(/deadlock/)
  })

  it('without integrity it does not lock, and refuses something that is not a tx client', async () => {
    const raw: string[] = []
    const store = new PrismaAuditStore(client('own', [], raw))
    const tx = client('tx', [], raw)
    await new Audit(store).record('a', {}, { tx })
    expect(tx.creates).toBe(1)
    expect(raw).toEqual([])
    expect(() => store.inTransaction({})).toThrow(/transaction client/)
  })
})
