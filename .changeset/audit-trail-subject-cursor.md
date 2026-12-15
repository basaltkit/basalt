---
'@basaltkit/audit': minor
'@basaltkit/audit-prisma': minor
'@basaltkit/audit-sqlite': minor
---

The trail can be paged and asked about one record (LexFirma E7).

- `trail({ until })` bounds a period (exclusive); `trail({ before: { at, id } })` is a keyset cursor — pass the last entry of a page — stable while entries are appended.
- `record(…, { subject: { type, id } })` and `auditPlugin({ subject: (event, payload) => … })` say what an entry is about; `trail({ subjectType, subjectId })` filters by it. The subject is covered by the entry's hash only when present, so every existing chain still verifies.
- Entry ids are now time-ordered UUIDv7s (`auditEntryId()`) and every bundled store orders the trail by `at`, then `id`, both descending — two entries in the same millisecond come back in write order on all of them (the SQLite store ordered ties by `rowid`, Prisma left them undefined).
- `audit-prisma`: two nullable columns `subjectType` / `subjectId` and an index — written only for entries with a subject, so no migration is needed until you use one (see "Upgrading: entry subjects"). `audit-sqlite` adds them itself in `migrate()`.
- README: how to audit a read (`document:downloaded`) — reads emit no hook and are recorded where they matter (LexFirma A2).
