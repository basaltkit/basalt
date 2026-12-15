---
'@basaltkit/scheduler': minor
---

Ready-made cross-replica locks (LexFirma E16): `redisScheduleLock(ioredis)` (`SET … PX … NX`, compare-and-delete release) and `sqlScheduleLock({ execute, dialect? })` (one atomic `INSERT … ON CONFLICT … WHERE expires_at <= now` on a table created with `scheduleLockTableSql()`; Postgres or SQLite, any driver — Prisma's `$executeRawUnsafe` fits as is). Both serve `.onOneServer()` and `defineReconciler({ lock })`, and release only a key the process still holds. No new dependency.
