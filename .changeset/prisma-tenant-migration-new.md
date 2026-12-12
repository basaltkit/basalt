---
'@basaltkit/prisma': minor
---

`tenantMigrationNewCommand()` → `basalt tenant:migration:new <name>` (BK-U06): writes the next tenant-plane migration of a schema-per-tenant app. It replays the tenant history into a scratch schema, diffs it against the tenant schema (`prisma migrate diff --from-config-datasource --to-schema`), writes `<migrationsDir>/<timestamp>_<name>/migration.sql` and always drops the scratch schema. No tenant schema is touched; apply with `basalt tenant:migrate`.
