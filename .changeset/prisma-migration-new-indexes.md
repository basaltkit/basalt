---
"@basaltkit/prisma": minor
---

**`tenant:migration:new` keeps hand-written indexes.** An index written in a migration's SQL because `schema.prisma` cannot express it (a unique over `COALESCE(...)`, a partial index) was dropped by the next generated migration. `tenantMigrationNewCommand({ keepIndexes })` leaves those `DROP INDEX` statements out, and any other index a migration drops is now printed as a warning. `filterDroppedIndexes(sql, keep)` is exported.

**The scratch schema's name is exported.** `AUTHORING_SCHEMA_PREFIX` (`_basalt_authoring_`) and `AUTHORING_SCHEMA_PATTERN` let a tenant `prisma.config.ts` that only accepts tenant schemas also accept the authoring run.
