import { expect } from 'vitest'
import { Audit, type AuditStore } from '@basaltkit/audit'

/**
 * LexFirma E7: the trail had no cursor, no upper bound and no notion of what an
 * entry is about, so the app read `audit_entries` directly with `LIKE`.
 * Shared by every bundled store: `audit-sqlite` and `audit-prisma` run it too.
 */
export async function exerciseTrailQueries(store: AuditStore): Promise<void> {
  const audit = new Audit(store, undefined, () => false, { integrity: 'hash-chain' })
  for (let i = 1; i <= 5; i++) {
    await audit.record('matter:updated', { n: i }, { subject: { type: 'matter', id: i % 2 === 0 ? 'm2' : 'm1' } })
  }
  await audit.record('login', { n: 6 })

  // Same-millisecond writes still come back newest first.
  const all = await audit.trail()
  expect(all.map((e) => (e.payload as { n: number }).n)).toEqual([6, 5, 4, 3, 2, 1])

  // Subject filter.
  const m1 = await audit.trail({ subjectType: 'matter', subjectId: 'm1' })
  expect(m1.map((e) => (e.payload as { n: number }).n)).toEqual([5, 3, 1])
  expect(m1.every((e) => e.subjectType === 'matter' && e.subjectId === 'm1')).toBe(true)

  // Keyset pages: no repeats, no gaps.
  const pages: number[][] = []
  let before: { at: number; id: string } | undefined
  for (;;) {
    const page = await audit.trail({ limit: 2, ...(before ? { before } : {}) })
    if (page.length === 0) break
    pages.push(page.map((e) => (e.payload as { n: number }).n))
    const last = page[page.length - 1]!
    before = { at: last.at, id: last.id }
  }
  expect(pages).toEqual([[6, 5], [4, 3], [2, 1]])

  // `until` is exclusive; `since` inclusive.
  const at = all[0]!.at
  expect(await audit.trail({ until: at - 1_000_000 })).toEqual([])
  expect((await audit.trail({ since: at, until: at + 1 })).length).toBeGreaterThan(0)

  // The subject is covered by the hash: the chain verifies.
  expect((await audit.verify()).ok).toBe(true)
}

