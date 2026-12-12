import { describe, expect, it } from 'vitest'
import { Audit, AuditChainConflictError, type AuditEntry, type AuditStore, MemoryAuditStore } from '../src/index.js'

/**
 * BK-U21 · `record(event, payload, { tx })`. A tiny transactional stand-in:
 * `inTransaction(tx)` stages writes in `tx.pending` (visible to reads through
 * the same transaction), `commit` moves them into the store, `rollback` drops them.
 */
class TxStore extends MemoryAuditStore {
  locks: Array<string | undefined> = []
  inTransaction(tx: unknown): AuditStore {
    const t = tx as { pending: AuditEntry[] }
    const base = this
    return {
      append: async (entry) => void t.pending.push(entry),
      query: (q) => base.query(q),
      get: async (id) => t.pending.find((e) => e.id === id) ?? (await base.get(id)),
      chainHead: async (tenantId) => {
        const own = t.pending.filter((e) => e.tenantId === tenantId && e.seq !== undefined).at(-1)
        if (own) return { seq: own.seq!, hash: own.hash! }
        return base.chainHead(tenantId)
      },
      lockChain: async (tenantId) => void base.locks.push(tenantId),
    }
  }
  async commit(tx: { pending: AuditEntry[] }): Promise<void> {
    for (const entry of tx.pending) await this.append(entry)
    tx.pending.length = 0
  }
}

describe('Audit.record({ tx })', () => {
  it('writes through the transaction: nothing before commit, everything after, a verifiable chain', async () => {
    const store = new TxStore()
    const audit = new Audit(store, undefined, undefined, { integrity: 'hash-chain' })
    await audit.record('before')
    const tx = { pending: [] as AuditEntry[] }
    const a = await audit.record('in-tx:1', {}, { tx })
    const b = await audit.record('in-tx:2', {}, { tx })
    expect((await audit.trail()).map((e) => e.event)).toEqual(['before'])
    expect(b.prevHash).toBe(a.hash)
    expect(store.locks).toEqual([undefined, undefined])
    await store.commit(tx)
    expect((await audit.trail()).length).toBe(3)
    expect((await audit.verify()).ok).toBe(true)
  })

  it('a rollback leaves the trail as it was', async () => {
    const store = new TxStore()
    const audit = new Audit(store)
    await audit.record('dropped', {}, { tx: { pending: [] } })
    expect(await audit.trail()).toEqual([])
  })

  it('a link taken concurrently surfaces as a 409 instead of being retried inside the caller transaction', async () => {
    const store = new TxStore()
    const audit = new Audit(store, undefined, undefined, { integrity: 'hash-chain' })
    const tx = { pending: [] as AuditEntry[] }
    await audit.record('in-tx', {}, { tx })
    await audit.record('outside') // takes seq 1 first
    const error = await store.commit(tx).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AuditChainConflictError)
    expect((error as AuditChainConflictError & { status: number }).status).toBe(409)
  })

  it('refuses a store that cannot write inside a transaction, and a tx that is not a handle', async () => {
    const audit = new Audit(new MemoryAuditStore())
    await expect(audit.record('x', {}, { tx: { pending: [] } })).rejects.toThrow(/inTransaction/)
    await expect(new Audit(new TxStore()).record('x', {}, { tx: 'nope' })).rejects.toThrow(TypeError)
  })
})
