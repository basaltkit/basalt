import { describe, expect, it, vi } from 'vitest'
import {
  Audit,
  AUDIT,
  AUDIT_SEALER,
  AUDIT_STAGED_QUARANTINED_EVENT,
  AuditOutsideTransactionError,
  AuditSealer,
  AuditStagedTamperError,
  type AuditStagedEntry,
  type AuditStore,
  auditPlugin,
  checkAuditStagedMac,
  computeAuditStagedMac,
  createAuditQuarantineCommand,
  createAuditVerifyCommand,
  MemoryAuditStore,
} from '../src/index.js'
import { createApp } from '@basaltkit/core'

/**
 * RFC 0006 · `chaining: 'deferred'`. `record()` stages; the sealer chains.
 * A transactional stand-in: `inTransaction(tx)` buffers staged entries in
 * `tx.pending`; `commit` stages them in the store, `rollback` drops them.
 */
class TxStore extends MemoryAuditStore {
  inTransaction(tx: unknown): AuditStore {
    const t = tx as { pending: AuditStagedEntry[] }
    const base = this
    return {
      append: () => Promise.reject(new Error('a deferred record must never append inside the transaction')),
      query: (q) => base.query(q),
      stage: async (entry: AuditStagedEntry) => void t.pending.push(entry),
      stagedChains: () => base.stagedChains(),
      sealChain: () => Promise.reject(new Error('never sealed inside the caller transaction')),
      stagedStats: () => base.stagedStats(),
      readStaged: (r: { afterPos?: string; limit: number }) => base.readStaged(r),
    } as AuditStore
  }
  async commit(tx: { pending: AuditStagedEntry[] }): Promise<void> {
    for (const e of tx.pending) await this.stage(e)
    tx.pending.length = 0
  }
}

const KEY = 'k'.repeat(32)
const deferred = (store = new TxStore(), extra: Record<string, unknown> = {}) =>
  new Audit(store, undefined, undefined, { integrity: { mode: 'hash-chain', key: KEY, keyId: 'k1', erasable: true }, chaining: 'deferred', ...extra })

describe("chaining: 'deferred'", () => {
  it('stages on record, chains on seal; the chain verifies', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    const e = await audit.record('a.created', { id: 1 })
    expect(e.seq).toBeUndefined()
    expect(await audit.trail()).toEqual([])
    expect((await audit.stagedStatus()).count).toBe(1)
    expect(await audit.seal()).toEqual({ sealed: 1, busy: false })
    const [chained] = await audit.trail()
    expect(chained).toMatchObject({ id: e.id, event: 'a.created', seq: 1 })
    expect(chained!.hash).toMatch(/^v3:hmac-sha256:k1:/)
    expect((await audit.verify()).ok).toBe(true)
    expect((await audit.stagedStatus()).count).toBe(0)
  })

  it('with { tx }: nothing staged before commit, nothing at all after rollback', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    const committed = { pending: [] as AuditStagedEntry[] }
    const rolledBack = { pending: [] as AuditStagedEntry[] }
    await audit.record('kept', {}, { tx: committed })
    await audit.record('dropped', {}, { tx: rolledBack })
    expect((await audit.stagedStatus()).count).toBe(0)
    await store.commit(committed)
    rolledBack.pending.length = 0 // rollback
    await audit.seal()
    expect((await audit.trail()).map((x) => x.event)).toEqual(['kept'])
  })

  it('keeps the order of several entries of one transaction, and links after the existing head', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    await audit.record('first')
    await audit.seal()
    const tx = { pending: [] as AuditStagedEntry[] }
    for (const n of [1, 2, 3]) await audit.record(`in-tx.${n}`, {}, { tx })
    await audit.record('other')
    await store.commit(tx)
    await audit.seal()
    const chain = (await audit.trail()).sort((a, b) => a.seq! - b.seq!)
    expect(chain.map((x) => [x.seq, x.event])).toEqual([[1, 'first'], [2, 'other'], [3, 'in-tx.1'], [4, 'in-tx.2'], [5, 'in-tx.3']])
    expect((await audit.verify()).ok).toBe(true)
  })

  it('seals in batches; a full backlog drains', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    for (let i = 0; i < 1203; i++) await audit.record('bulk', { i })
    const sealer = new AuditSealer(() => audit, { batch: 500 })
    expect(await sealer.drain()).toBe(1203)
    expect((await audit.verify()).checked).toBe(1203)
  })

  it('refuses an entry altered while waiting: nothing of that batch is chained, the sealer is halted', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    await audit.record('a')
    const b = await audit.record('b', { amount: 10 })
    store.tamperStaged(b.id, { payload: { amount: 1_000_000 } })
    await expect(audit.seal()).rejects.toBeInstanceOf(AuditStagedTamperError)
    expect(await audit.trail()).toEqual([])
    expect(audit.sealerStatus()).toMatchObject({ halted: true, errorsTotal: 1, lastError: { code: 'AUDIT_STAGED_TAMPERED' } })
    expect((await audit.verifyStaged()).tampered).toEqual([b.id])
  })

  it('quarantine: sets the entry aside with reason and authorizer, attests it in the chain, and the sealer resumes', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    await audit.record('a')
    const b = await audit.record('b', { amount: 10 })
    await audit.record('c')
    store.tamperStaged(b.id, { payload: { amount: 1 } })
    await expect(audit.seal()).rejects.toBeInstanceOf(AuditStagedTamperError)
    const r = await audit.quarantineStaged(b.id, { reasonRef: 'INC-42', authorizedBy: 'dpo@uni' }, store)
    expect(r.macValid).toBe(false)
    expect(r.attestation).toMatchObject({ event: AUDIT_STAGED_QUARANTINED_EVENT, actorId: 'dpo@uni', seq: 1 })
    expect(r.attestation.payload).toMatchObject({ entryId: b.id, event: 'b', macValid: false, reasonRef: 'INC-42', authorizedBy: 'dpo@uni' })
    expect(store.quarantined).toHaveLength(1)
    expect(store.quarantined[0]).toMatchObject({ reasonRef: 'INC-42', authorizedBy: 'dpo@uni', attestationId: r.attestation.id })
    expect(store.quarantined[0]!.entry.payload).toEqual({ amount: 1 })
    expect(await audit.seal()).toEqual({ sealed: 2, busy: false })
    expect(audit.sealerStatus().halted).toBe(false)
    expect((await audit.trail()).map((e) => e.event).sort()).toEqual(['a', AUDIT_STAGED_QUARANTINED_EVENT, 'c'].sort())
    expect((await audit.verify()).ok).toBe(true)
  })

  it('quarantine validates the reason and the authorizer, and the event name is reserved', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    const e = await audit.record('a')
    await expect(audit.quarantineStaged(e.id, { reasonRef: '', authorizedBy: 'x' }, store)).rejects.toThrow(TypeError)
    await expect(audit.quarantineStaged(e.id, { reasonRef: 'R-1', authorizedBy: '' }, store)).rejects.toThrow(TypeError)
    await expect(audit.record(AUDIT_STAGED_QUARANTINED_EVENT, {})).rejects.toThrow(TypeError)
  })

  it('the seal covers every field the hash will; a seal under an unknown key fails', () => {
    const entry = { id: 'x', source: 'manual' as const, event: 'e', payload: { a: 1 }, actorId: 'u', at: 1, requestId: 'r' }
    const signer = { id: 'k1', key: KEY }
    const mac = computeAuditStagedMac(entry, signer)
    const keys = new Map([['k1', KEY]])
    expect(checkAuditStagedMac({ ...entry, mac }, keys)).toBe(true)
    for (const change of [{ payload: { a: 2 } }, { actorId: 'v' }, { at: 2 }, { event: 'f' }, { requestId: 's' }, { ip: '1.2.3.4' }]) {
      expect(checkAuditStagedMac({ ...entry, ...change, mac }, keys)).toBe(false)
    }
    expect(checkAuditStagedMac({ ...entry, mac }, new Map([['k2', KEY]]))).toBe(false)
    expect(checkAuditStagedMac({ ...entry, mac: computeAuditStagedMac(entry) }, keys)).toBe(false) // unkeyed seal on a keyed chain
  })

  it('a seal made under a retired key still verifies through verifyKeys', async () => {
    const store = new TxStore()
    const old = deferred(store)
    await old.record('before-rotation')
    const rotated = new Audit(store, undefined, undefined, {
      integrity: { mode: 'hash-chain', key: 'n'.repeat(32), keyId: 'k2', verifyKeys: [{ id: 'k1', key: KEY }], erasable: true },
      chaining: 'deferred',
    })
    expect(await rotated.seal()).toEqual({ sealed: 1, busy: false })
    expect((await rotated.verify()).ok).toBe(true)
  })

  it('needs hash-chain integrity and a staging store', () => {
    expect(() => new Audit(new MemoryAuditStore(), undefined, undefined, { chaining: 'deferred' })).toThrow(/hash-chain/)
    const noStaging = { append: async () => {}, query: async () => [], chainHead: async () => undefined, readChain: async () => [], countUnchained: async () => 0, chainTenants: async () => [] } as AuditStore
    expect(() => new Audit(noStaging, undefined, undefined, { integrity: 'hash-chain', chaining: 'deferred' })).toThrow(/stage/)
    expect(() => new Audit(new MemoryAuditStore(), undefined, undefined, { integrity: 'hash-chain', chaining: 'later' as never })).toThrow(/chaining/)
  })
})

describe('ambientTransaction guard', () => {
  it('refuses a record without tx, or with another tx, while a transaction is open', async () => {
    const store = new TxStore()
    let ambient: unknown
    const audit = deferred(store, { ambientTransaction: () => ambient })
    ambient = { pending: [] }
    await expect(audit.record('x')).rejects.toBeInstanceOf(AuditOutsideTransactionError)
    await expect(audit.record('x', {}, { tx: { pending: [] } })).rejects.toMatchObject({ code: 'AUDIT_OUTSIDE_TRANSACTION', details: { reason: 'foreign-tx' } })
    await expect(audit.record('x', {}, { tx: ambient })).resolves.toBeDefined()
    ambient = undefined
    await expect(audit.record('y')).resolves.toBeDefined()
  })

  it('applies in inline mode too', async () => {
    const audit = new Audit(new MemoryAuditStore(), undefined, undefined, { integrity: 'hash-chain', ambientTransaction: () => ({}) })
    await expect(audit.record('x')).rejects.toBeInstanceOf(AuditOutsideTransactionError)
  })

  it('a hook captured inside an open transaction joins it', async () => {
    const store = new TxStore()
    const tx = { pending: [] as AuditStagedEntry[] }
    let ambient: unknown = tx
    const audit = deferred(store, { ambientTransaction: () => ambient })
    await audit.capture('hook', 'auth:login', {})
    expect(tx.pending).toHaveLength(1)
    ambient = undefined
    await audit.capture('hook', 'auth:logout', {})
    expect((await audit.stagedStatus()).count).toBe(1)
  })
})

describe('AuditSealer', () => {
  it('backs off on failure, reports it, and recovers', async () => {
    vi.useFakeTimers()
    try {
      const store = new TxStore()
      const audit = deferred(store)
      await audit.record('a')
      const errors: unknown[] = []
      let fail = 2
      const real = audit.seal.bind(audit)
      audit.seal = async (o) => (fail-- > 0 ? Promise.reject(new Error('db down')) : real(o))
      const sealer = new AuditSealer(() => audit, { intervalMs: 10, backoffMaxMs: 40, onError: (e) => errors.push(e) })
      sealer.start()
      await vi.advanceTimersByTimeAsync(200)
      await sealer.stop()
      expect(errors).toHaveLength(2)
      expect((await audit.trail()).map((e) => e.event)).toEqual(['a'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('auditPlugin({ chaining: "deferred" })', () => {
  it('registers the sealer, seals in the background and stops on shutdown', async () => {
    const store = new TxStore()
    const app = createApp({
      plugins: [auditPlugin({ store, integrity: { mode: 'hash-chain', key: KEY }, chaining: 'deferred', hooks: [], events: [], seal: { intervalMs: 5 } })],
    })
    await app.boot()
    const audit = app.container.get(AUDIT)
    await audit.record('bg')
    app.container.get(AUDIT_SEALER).kick()
    await vi.waitFor(async () => expect((await audit.trail()).length).toBe(1))
    await app.shutdown()
  })

  it('audit:verify --staged --max-staged-age fails on a tampered or old staged entry', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    const e = await audit.record('x')
    const out: string[] = []
    const io = { log: (m: string) => out.push(m), error: (m: string) => out.push(`ERR ${m}`) }
    const cmd = createAuditVerifyCommand(() => audit)
    expect(await cmd.handle({ flags: { staged: true, 'max-staged-age': '3600' }, io })).toBe(0)
    store.tamperStaged(e.id, { event: 'y' })
    expect(await cmd.handle({ flags: { staged: true }, io })).toBe(1)
    expect(out.some((l) => l.startsWith('ERR staged: TAMPERED'))).toBe(true)
  })

  it('audit:staged:quarantine needs the reason and the authorizer, and closes the owner store', async () => {
    const store = new TxStore()
    const audit = deferred(store)
    const e = await audit.record('x')
    const close = vi.fn(async () => {})
    const cmd = createAuditQuarantineCommand(() => audit, async () => ({ store, close }))
    const io = { log: () => {}, error: () => {} }
    await expect(cmd.handle({ flags: {}, io, args: [e.id] })).rejects.toThrow(/reason-ref/)
    expect(await cmd.handle({ flags: { 'reason-ref': 'T-1', 'authorized-by': 'ops' }, io, args: [e.id] })).toBe(0)
    expect(close).toHaveBeenCalled()
    expect(store.quarantined).toHaveLength(1)
  })
})

describe("chaining: 'inline' is unchanged", () => {
  it('record() still chains at once', async () => {
    const audit = new Audit(new MemoryAuditStore(), undefined, undefined, { integrity: 'hash-chain' })
    const e = await audit.record('x')
    expect(e.seq).toBe(1)
    expect(audit.chainingMode).toBe('inline')
    await expect(audit.seal()).rejects.toThrow(/deferred/)
  })
})
