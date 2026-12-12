---
'@basaltkit/cli': minor
'@basaltkit/prisma': minor
---

Commands run in the central plane (BK-U01), and `prismaMigrator` takes an `envKey` (BK-U05).

- `runCli` runs each command inside a context of its own, filled by the plugins' `'cli:enrichers'` (new `CliEnricher` type) — the CLI counterpart of `http:enrichers`. An enclosing context is kept.
- `prismaPlugin` registers a CLI enricher that puts its central `client` in `ctx().db`, so `db()` and stores over `tenantClient()` (auth, permissions, audit) work in `basalt tenant:create` and friends; the audit entry of a created tenant is no longer lost to `DB_UNAVAILABLE`.
- `prismaMigrator({ envKey })` also sets the tenant's URL in that variable, for a tenant config that reads a prefixed name instead of `DATABASE_URL`. `prismaMigrateEnv()` is exported for testing.
