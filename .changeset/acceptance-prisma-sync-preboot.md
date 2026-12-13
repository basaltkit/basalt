---
'create-basalt': minor
---

`bin/basalt.ts` runs `basalt prisma:sync` without booting the app, like `make:*` and `db:status`: it only edits `prisma/schema.prisma`, but booting made it fail on a new database (`assertMigrated` refuses an unmigrated one), so a new app could not merge the framework models before its first migration. `update` patches an untouched 1.17 bin; a customised one gets the block to paste (with the same `prismaSyncCommand` options it passes). Without tenancy, the generated README no longer describes a "tenant-scoped client".
