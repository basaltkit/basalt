import { describe, it } from 'vitest'
import { exerciseTrailQueries } from '../../audit/tests/trail-queries.js'
import { openAuditDatabase, SqliteAuditStore } from '../src/index.js'

describe('SqliteAuditStore: subject, until and a keyset cursor (LexFirma E7)', () => {
  it('filters, pages and verifies like the memory store', async () => {
    await exerciseTrailQueries(new SqliteAuditStore(openAuditDatabase()))
  })
})
