---
"@basaltkit/prisma": minor
---

**Tenant schemas migrate in parallel without P1002 (BK-005).** `prisma migrate deploy` takes one advisory lock for the whole database and gives up after about 10 seconds. In schema mode each tenant has its own `_prisma_migrations`, so that lock only queued unrelated tenants, and tenants provisioned or migrated at the same time failed with `P1002`.

When `provision` is a `PrismaClient`, `migrateTenants` (and so `tenant:migrate` and provisioning) now migrates each tenant while a transaction holds `pg_advisory_xact_lock` on that tenant's schema, and turns Prisma's database-wide lock off for the run (`PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=1`, unless your `env` sets it). The same schema is still never migrated twice at once. Options: `schemaLock: { timeoutMs }` bounds one tenant's migration (default 10 minutes); `schemaLock: false` keeps Prisma's lock. New exports: `withSchemaMigrationLock(client, schema, fn)` and `SCHEMA_MIGRATION_LOCK`. `MigrateFn` receives `schemaLocked: true` when the lock is held.
