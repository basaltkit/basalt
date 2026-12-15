import { describe, expect, it } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import { Audit, MemoryAuditStore, auditEntryId } from '../src/index.js'
import { exerciseTrailQueries } from './trail-queries.js'

describe('trail(): subject, until and a keyset cursor (memory store)', () => {
  it('filters, pages and verifies', async () => {
    await exerciseTrailQueries(new MemoryAuditStore())
  })

  it('a forged subject breaks the hash', async () => {
    const store = new MemoryAuditStore()
    await new Audit(store, undefined, () => false, { integrity: 'hash-chain' }).record('matter:updated', {}, {
      subject: { type: 'matter', id: 'm1' },
    })
    // A store whose reads return the row with another subject: a tampered column.
    const forge = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(forge) : v && typeof v === 'object' && 'subjectId' in v ? { ...v, subjectId: 'm2' } : v
    const tampered = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? async (...args: unknown[]) => forge(await value.apply(target, args)) : value
      },
    })
    const reader = new Audit(tampered, undefined, () => false, { integrity: 'hash-chain' })
    expect((await reader.verify()).ok).toBe(false)
  })

  it('the plugin resolver gives captured entries a subject; a manual one states its own', async () => {
    const store = new MemoryAuditStore()
    const audit = new Audit(store, undefined, () => false, {
      subject: (event, payload) => (event === 'matter:opened' ? { type: 'matter', id: (payload as { id: string }).id } : undefined),
    })
    await audit.capture('hook', 'matter:opened', { id: 'm9' })
    await audit.capture('hook', 'other', { id: 'x' })
    const [other, opened] = await audit.trail()
    expect(opened).toMatchObject({ subjectType: 'matter', subjectId: 'm9' })
    expect(other!.subjectType).toBeUndefined()
  })

  it('rejects a malformed subject and a malformed cursor', async () => {
    const audit = new Audit(new MemoryAuditStore())
    await expect(audit.record('e', {}, { subject: { type: '', id: 'x' } })).rejects.toThrow(/subject/)
    await expect(audit.trail({ before: { at: 'x' } as never })).rejects.toThrow(/before/)
    await expect(runWithContext({}, () => audit.trail({ until: Number.NaN }))).rejects.toThrow(/until/)
  })

  it('ids are UUIDv7 and increase within a millisecond', () => {
    const a = auditEntryId(1_700_000_000_000)
    const b = auditEntryId(1_700_000_000_000)
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(b > a).toBe(true)
  })
})
