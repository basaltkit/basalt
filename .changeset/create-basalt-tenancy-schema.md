---
'create-basalt': minor
---

`--tenancy=schema` (BK-U07): scaffolds the canonical two-plane app of the multi-tenant pattern — one PostgreSQL schema per tenant, `prisma/schema.prisma` (central) and `prisma/tenants/schema.prisma` (tenant) with two generated clients (`#central/*`, `#tenant/*`), stores built over the plane in context, `tenantDb()` / `centralDb()`, `prismaPlugin({ schemaPerTenant, assertMigrated: { forbiddenTables } })`, host resolution with the reserved list (header resolver only under `NODE_ENV=test`), `tenantBoundTokens()`, permissions per plane, a platform route with `tenant: 'never'`, the `platform:admin`, `tenant:owner` and `tenant:migration:new` commands, a deploy config with `tenants: 'subdomain'` and tenant migrations, and the seven isolation tests in `tests/isolation.test.ts`. Implies `--prisma` and the CLI; refused with `--billing`, `--ui` or `--mcp`, and `add ui` / `add mcp` refuse on such an app. The CI scaffold job runs it end to end against PostgreSQL.
