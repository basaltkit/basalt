import { Audit } from '@basaltkit/audit'
import { describe, expect, it } from 'vitest'
import { openAuditDatabase, SqliteAuditStore } from '../src/index.js'

/**
 * BK-U21 · `record(event, payload, { tx })` writes inside the caller's
 * transaction: the entry commits with the change it describes and disappears
 * when that rolls back, so the trail never states a fact that did not happen.
 */
describe('SqliteAuditStore — record inside the caller transaction', () => {
  for (const integrity of ['none', 'hash-chain'] as const) {
    it(`a rolled-back transaction leaves no entry; a committed one does (integrity ${integrity})`, async () => {
      const db = openAuditDatabase()
      const audit = new Audit(new SqliteAuditStore(db), undefined, undefined, { integrity })
      db.exec('CREATE TABLE units (id TEXT PRIMARY KEY)')

      db.exec('BEGIN')
      db.prepare('INSERT INTO units (id) VALUES (?)').run('u1')
      await audit.record('unit:created', { id: 'u1' }, { tx: db })
      db.exec('ROLLBACK')
      expect(await audit.trail()).toEqual([])

      db.exec('BEGIN')
      db.prepare('INSERT INTO units (id) VALUES (?)').run('u2')
      const first = await audit.record('unit:created', { id: 'u2' }, { tx: db })
      const second = await audit.record('unit:renamed', { id: 'u2' }, { tx: db })
      db.exec('COMMIT')

      expect((await audit.trail()).map((e) => e.event).sort()).toEqual(['unit:created', 'unit:renamed'])
      if (integrity === 'hash-chain') {
        // the second entry links to the first, seen inside the same transaction
        expect(second.prevHash).toBe(first.hash)
        expect((await audit.verify()).ok).toBe(true)
      }
    })
  }

  it('refuses a tx that is not a connection', async () => {
    const audit = new Audit(new SqliteAuditStore(openAuditDatabase()))
    await expect(audit.record('x', {}, { tx: {} })).rejects.toThrow(/DatabaseSync/)
  })
})
