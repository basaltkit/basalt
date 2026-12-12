---
'@basaltkit/audit': minor
'@basaltkit/audit-prisma': minor
'@basaltkit/audit-sqlite': minor
---

`audit.record(event, payload, { tx })` writes the entry inside the caller's transaction, so it commits with the change it describes or disappears with it (BK-U21). New optional `AuditStore.inTransaction(tx)` and `AuditStore.lockChain(tenantId)`; `PrismaAuditStore` implements both (a PostgreSQL `pg_advisory_xact_lock` on the chain, skipped on MySQL/SQLite) and `SqliteAuditStore` implements `inTransaction`. A store without it throws instead of writing outside the transaction. `AuditChainConflictError` now carries status 409.
