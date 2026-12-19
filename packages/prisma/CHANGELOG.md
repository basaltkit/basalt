# @basaltkit/prisma

## 4.7.0

### Minor Changes

- c70a5f9: **`tenant:migration:new` keeps hand-written indexes.** An index written in a migration's SQL because `schema.prisma` cannot express it (a unique over `COALESCE(...)`, a partial index) was dropped by the next generated migration. `tenantMigrationNewCommand({ keepIndexes })` leaves those `DROP INDEX` statements out, and any other index a migration drops is now printed as a warning. `filterDroppedIndexes(sql, keep)` is exported.
  
  **The scratch schema's name is exported.** `AUTHORING_SCHEMA_PREFIX` (`_basalt_authoring_`) and `AUTHORING_SCHEMA_PATTERN` let a tenant `prisma.config.ts` that only accepts tenant schemas also accept the authoring run.
- e1faa44: `modelFields(client, model)` and `runtimeModels(client)` (BK-015): a model's fields and table as the generated client describes them. The one module that reads Prisma's internal `_runtimeDataModel` — the P2002 field mapping now goes through it too. Prisma 7's data model carries no `isRequired`/`isList`, so those stay `undefined` instead of being guessed; a client with no data model throws `PRISMA_DATA_MODEL_UNAVAILABLE`, pointing at `basalt prisma:fields`.
- 387a286: **Tenant schemas migrate in parallel without P1002 (BK-005).** `prisma migrate deploy` takes one advisory lock for the whole database and gives up after about 10 seconds. In schema mode each tenant has its own `_prisma_migrations`, so that lock only queued unrelated tenants, and tenants provisioned or migrated at the same time failed with `P1002`.
  
  When `provision` is a `PrismaClient`, `migrateTenants` (and so `tenant:migrate` and provisioning) now migrates each tenant while a transaction holds `pg_advisory_xact_lock` on that tenant's schema, and turns Prisma's database-wide lock off for the run (`PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=1`, unless your `env` sets it). The same schema is still never migrated twice at once. Options: `schemaLock: { timeoutMs }` bounds one tenant's migration (default 10 minutes); `schemaLock: false` keeps Prisma's lock. New exports: `withSchemaMigrationLock(client, schema, fn)` and `SCHEMA_MIGRATION_LOCK`. `MigrateFn` receives `schemaLocked: true` when the lock is held.

## 4.6.0

### Minor Changes

- f73b2e1: A P2002 that names only its index now gets `details.fields`. Through `@prisma/adapter-pg`, PostgreSQL reports `constraint: { index: 'clients_clientNumber_key' }` with no columns, so the 409 carried no `details.fields`.
  
  `prismaPlugin` now reads the fields back from the index name. It uses Prisma's default constraint name, `<table>_<columns>_key`, and the data model of the clients it hands out: the table from `@@map` or the model name, and the fields by name. That covers `@unique` and `@@unique` on columns without `@map`.
  
  Anything it cannot read with certainty stays without `details.fields`, never with a wrong one:
  - a `map:` name;
  - a mapped column;
  - a name cut at 63 characters;
  - a name that splits into fields in two ways.
  
  New exports: `createPrismaErrorMapper({ uniqueIndex })`, `UniqueIndexes` and the `UniqueIndexLookup` type.

## 4.5.1

### Patch Changes

- 6fdc0fa: `prismaErrorMapper` names the fields of a unique violation (`409 DB_UNIQUE_VIOLATION`, `details.fields`) with driver adapters too (`@prisma/adapter-pg`, …). They leave `meta.target` empty and report the columns under `meta.driverAdapterError.cause.constraint.fields` (LexFirma round 3).

## 4.5.0

### Minor Changes

- 2d9f690: Errors can be mapped to responses, and the toolkit's messages translated. `httpErrorsPlugin({ map, messages })`: `map` turns an error with no status (a driver's, a library's) into a toolkit error, before the mappers packages add to the new `HTTP_ERROR_MAPPERS` bucket; `messages` rewrites the client-facing message of any code (`NOT_FOUND`, `HTTP_VALIDATION`, `AUTH_REQUIRED`, …) with a string or a function of the body. It applies on Fastify, Express and Hono alike — in a route, before it (a pre-hook), to the 404 of an unknown path — and to `@basaltkit/mcp` tool results; the reporter still gets the original error. `errorResponderFor(container)` is what the adapters call.
  
  `prismaPlugin` registers `prismaErrorMapper` by default (`httpErrors: false` turns it off): a unique violation `P2002` answers 409 `DB_UNIQUE_VIOLATION` with `details.fields`, a foreign key `P2003` 409 `DB_FOREIGN_KEY_VIOLATION`, `P2025` 404 `DB_RECORD_NOT_FOUND`, an unreachable database 503 `DB_UNREACHABLE` — all previously 500. Other Prisma errors stay 500, and the driver's text never reaches the client.

### Patch Changes

- Updated dependencies [2d9f690]
  - @basaltkit/core@1.7.1

## 4.4.0

### Minor Changes

- 12e1a6b: Commands run in the central plane (BK-U01), and `prismaMigrator` takes an `envKey` (BK-U05).
  
  - `runCli` runs each command inside a context of its own, filled by the plugins' `'cli:enrichers'` (new `CliEnricher` type) — the CLI counterpart of `http:enrichers`. An enclosing context is kept.
  - `prismaPlugin` registers a CLI enricher that puts its central `client` in `ctx().db`, so `db()` and stores over `tenantClient()` (auth, permissions, audit) work in `basalt tenant:create` and friends; the audit entry of a created tenant is no longer lost to `DB_UNAVAILABLE`.
  - `prismaMigrator({ envKey })` also sets the tenant's URL in that variable, for a tenant config that reads a prefixed name instead of `DATABASE_URL`. `prismaMigrateEnv()` is exported for testing.
- b0ad646: Never `prisma db push` (BK-U04): an app that boots with `assertMigrated` refuses a database without migration history. `basalt prisma:sync` now suggests `prisma migrate dev` (with each plane's `--config` when it has one), `--migrate` uses that config too, and `--push` is refused. `basalt ai:make --migrate` / `--yes` and the MCP `basalt_make { migrate: true }` run `prisma migrate dev --name add_<models>` + `prisma generate` instead of `db push`. New export `runPrismaMigrate(baseDir, name)`; `runPrismaPush` is deprecated and now does the same.
- a062950: `tenantMigrationNewCommand()` → `basalt tenant:migration:new <name>` (BK-U06): writes the next tenant-plane migration of a schema-per-tenant app. It replays the tenant history into a scratch schema, diffs it against the tenant schema (`prisma migrate diff --from-config-datasource --to-schema`), writes `<migrationsDir>/<timestamp>_<name>/migration.sql` and always drops the scratch schema. No tenant schema is touched; apply with `basalt tenant:migrate`.

## 4.3.1

### Patch Changes

- 08f1af8: `basalt help <command>` (or `basalt <command> --help`) prints a command's usage line, description and flags without running it. `CommandDefinition` gains optional `usage` (what follows the name: `'<id> [--force] [--yes]'`) and `flags` (`{ '--yes': 'Skip the confirmation' }`). The framework's commands — `routes`, `dev`, `upgrade`, `publish`, `tenant:*`, `queue:*`, `db:status`, `prisma:sync`, `ai:fix|plan|make`, `audit:verify`, `generate:docs`, `schedule:run`, `mail:preview` — move their usage out of the description into these fields, so `basalt list` shows one short line per command. New export: `renderCommandHelp`.

## 4.3.0

### Minor Changes

- 71bc8f2: `dropTenantSchema(client, schema)`: the mirror of `provisionTenantSchema` — `DROP SCHEMA IF EXISTS "<schema>" CASCADE`, idempotent, name validated, and `public`/`information_schema`/`pg_*` refused. Wire it as `tenancyPlugin({ onDeprovision: (tenant) => dropTenantSchema(db, tenantSchema(tenant.id)) })` so `basalt tenant:destroy` removes the tenant's schema with its record, instead of each app writing that SQL by hand.

## 4.2.0

### Minor Changes

- 9a9aa77: `dbStatusCommand({ shards: { urls } })` checks every shard of a `ShardRouter` too. `prisma migrate dev`/`status` only see `DATABASE_URL`, so a shard could fall behind while the central database reported "up to date", and a tenant's request failed on its shard with `P2021`. Each shard gets its own line (`shard 0`, `shard 1`, … — URLs never printed) and a pending one says to run `prisma migrate deploy` with `DATABASE_URL` set to it; `--json` rows carry `plane: 'shard'` and `shard`.

### Patch Changes

- 6dcc3c8: `bin/basalt.ts` gains `basalt db:status`: it runs `dbStatusCommand()` without booting the app (like `make:*`), so it reports where the migrations stand even while the app refuses to start on an unmigrated database. `basalt update` patches an untouched bin (now including the 1.16 template) and prints just this block for a customised one; `doctor` lists it among the pre-boot commands. `db:status` now prints "up to date" (it printed "up to-date").

## 4.1.1

### Patch Changes

- 3452f07: Correction to the 4.1.0 notes on `pgSchemaClient`: it does **not** carry schema-per-tenant over to Prisma 8.
  
  4.1.0 said the `search_path` it sets is honoured "by every Prisma version and driver, for model queries and raw SQL", and that on a later Prisma only the `build` function changes. Both are wrong for Prisma 8. Its ORM names the schema in every statement (`"public"."Project"`), so a connection's `search_path` does not move model queries, and its client has no `schema` option. This was verified against the Prisma 8 release candidate in `apps/prisma8-integration`.
  
  On Prisma 7 nothing changes, and `pgSchemaClient` is correct as documented there: the adapter's `schema` option carries the model queries and the `search_path` carries raw SQL. The JSDoc, the README and the tenancy and database-per-tenant guides now say so. Basalt will ship a supported Prisma 8 path when Prisma 8 is stable.
- 9f2feaa: The Prisma CLI is always the project's own: `npx --no -- prisma …`, never a download.
  
  `migrateTenants`/`prismaMigrator`, `db:status`, `prisma:sync --migrate|--push` and `ai:make --migrate` ran `npx prisma …`. In a project (or a CI image) without a local `prisma`, npx installed whatever npm calls `latest`, and since October 2026 that is the Prisma 8 release candidate, whose CLI has no `migrate deploy`, `migrate status` or `db push`. npx now refuses instead ("npx canceled due to missing packages"), so a missing CLI is a clear error rather than a different Prisma. `--` keeps Prisma's flags away from npx's own option parser. Nothing changes for a project that has `prisma` installed.

## 4.1.0

### Minor Changes

- 28e3f12: `pgSchemaClient` and `pgSchemaConnection`: schema-per-tenant that works on Prisma 7 and does not depend on the Prisma version.
  
  `schemaPerTenant` hands `createClient` a URL with `?schema=<name>`. A Prisma 7 driver adapter ignores that parameter, so a factory that only forwards the URL puts every tenant in `public`. `pgSchemaClient(build)` sets the tenant's schema on the connection's `search_path` (the libpq `options` parameter in the connection string, honoured by node-postgres and so by `@prisma/adapter-pg`, and by a client built on a `pg.Pool`), then calls `build({ connectionString, schema, searchPath })`. It fails closed: a URL without a schema, or a schema that is not a plain identifier, throws `PgSchemaConnectionError` instead of connecting.
  
  ```ts
  createClient: pgSchemaClient(({ connectionString, schema }) =>
    new PrismaClient({ adapter: new PrismaPg({ connectionString }, { schema }) })),
  ```
  
  Basalt never builds the client itself: on a later Prisma, only `build` changes. Tested end to end against PostgreSQL with Prisma 7 and `PrismaPg`: rows land in each tenant's schema, raw SQL runs there, and nothing reaches `public`.

## 4.0.0

### Major Changes

- 86fea74: The optional `@basaltkit/http` peer range moves from 2.x to `^3`; no API change. The major is forced by the peer leaving its 2.x range: the request lease reads `ctx().onDispose` from the app's http pipeline, so the plugin must sit next to the same `@basaltkit/http` the adapter runs. Upgrade it together with `@basaltkit/http` 3 and a 3.x adapter.

### Patch Changes

- Updated dependencies [0d6e137]
- Updated dependencies [14181b0]
- Updated dependencies [24c317b]
  - @basaltkit/http@3.0.0

## 3.1.0

### Minor Changes

- e124a8e: Guard against migrating the wrong plane (BK-030).
  
  - `assertMigrated({ forbiddenTables })` (and `prismaPlugin({ assertMigrated: { forbiddenTables } })`): tables that must NOT exist — typically tenant tables recreated in the central database by a root `prisma migrate dev`. Any present one fails with `DatabasePlaneMixedError` (`PRISMA_PLANE_MIXED`, `details.tables`). Checked the same way as `tables`, so it works on PostgreSQL, MySQL and SQLite.
  - `prisma:sync` with `targets`: prints the missing per-plane `prisma.config.ts` (own `schema` and `migrations.path`; `--yes` writes it, never over an existing file), and warns when the root `prisma.config.ts` still declares `migrations`/`datasource`, printing a generate-only replacement (never rewritten for you). New helpers `planeConfigTs()` and `generateOnlyRootConfigTs()`.
- 5855174: Readable database failures and a read-only `db:status` (BK-041).
  
  - `describeDbError(error, { url?, role? })` maps a database failure to `{ code, cause, fix }`: `DB_PERMISSION_DENIED` (SQLSTATE `42501`, also inside Prisma `P2010`; `P1010`) with the `GRANT` for the app role, `DB_NOT_EMPTY_BASELINE` (`P3005`) with the `prisma migrate resolve --applied` baseline, `DB_UNREACHABLE` (`P1001`/`P1002`/`P1000`/`P1003`, `ECONNREFUSED`, …) and `DB_NOT_MIGRATED` (`P2021`, `42P01`). Credentials are redacted.
  - `assertMigrated` attaches the diagnosis as `error.details.diagnosis` (the error code stays `PRISMA_NOT_MIGRATED`), and reports a permission failure as such — including PostgreSQL's silent case, where a role without `USAGE` on a schema sees its tables as "does not exist" — instead of "could not verify" or "not migrated".
  - `tenant:migrate` prints the fix under a failing tenant.
  - `dbStatusCommand()` builds `basalt db:status`: runs `prisma migrate status` for the central plane and every tenant, never changes anything, exits 1 on pending/failed/drifted/unreachable planes, `--json` for CI. Also exported: `parseMigrateStatus`, `prismaStatusArgs`, `npxPrismaRunner`.
- e600b0a: Fix (BK-077): `prismaPlugin` now **leases** the tenant client for each HTTP request and each `tenancy.run()` instead of handing it out with `pool.get()`. Before, a client counted as "in use" for `idleMs` (30 s) after every request, so on defaults the 11th distinct tenant within 30 s waited 10 s and got a 503 `PRISMA_POOL_EXHAUSTED` while nothing was running.
  
  - HTTP (needs `@basaltkit/http` >= 2.8, now declared as an optional peer): the lease is taken as soon as the tenant is known — on the tenancy enricher's `tenancy:switched` or in the plugin's own enricher, whichever runs first — and released through the request's disposer sink (`ctx().onDispose`) once the response has ended (streams, event streams, errors, client aborts and a later enricher or guard rejecting the request included, on Fastify, Express and Hono). Exactly one lease per request, whichever order tenancy, prisma and your own enrichers are registered in; an enricher between `tenancyPlugin` and `prismaPlugin` sees `ctx().db`.
  - `tenancy.run()` (needs `@basaltkit/tenancy` >= 3.2): leased on `tenancy:switched` (`via: 'run'`), released on `tenancy:exited`; nested runs get their own lease and leave the outer client untouched.
  - Legacy paths keep the old behaviour, 30 s window included: on a pipeline without `ctx().onDispose` (`@basaltkit/http` < 2.8), and for a `tenancy:switched` without `via` (`@basaltkit/tenancy` < 3.2, a hand-rolled emit), the plugin leases nothing it could never give back — it holds the client for 30 s and then returns it on its own, as `pool.get()` did. The same 30 s hand-out applies to a switch emitted on a request (or `tenancy.run()`) context whose owner already ended — a timer the handler left behind, a hook fired after the response — so such a lease is never parked in a slot nothing will release again.
  - The pool the plugin builds defaults `idleMs` to 1 000 ms (a grace period, no longer a request budget). `TenantClientPool`'s own default (30 s) and `DB_POOL.get()` are unchanged.
  - `TenantPoolExhaustedError` details gain `leased` and `recentlyUsed`, and the message advises "raise `max`" or "lower `idleMs`" accordingly. The error is now `expose: false`: the message and details stay in the server log, and the 503 body only carries the code and "Service unavailable.".
  
  Upgrade notes:
  
  - Upgrade `@basaltkit/http` and your adapter to this release alongside (and `@basaltkit/tenancy` for leasing inside `tenancy.run()`); without them you keep the previous 30 s time-based behaviour.
  - `ctx().db` after the response: the request's lease ends with its response, and the client then stays reserved for only 1 s. Work that outlives the reply (a fire-and-forget promise, a handler that answers before awaiting its writes) must `await` before replying or run in `tenancy.run()` / `DB_POOL.use()`.
  - If you relied on `DB_POOL.get()` against the plugin's pool for work longer than 1 s, use `DB_POOL.use()`/`acquire()` or pass `idleMs` explicitly.
  - Size `max` by the distinct tenants active within a few seconds. Over-subscription no longer answers 503: it churns (an idle client is closed and a new one opened on each request when more tenants than `max` take turns). Monitor client creations (calls to `forTenant`).

### Patch Changes

- Updated dependencies [7a3fd88]
  - @basaltkit/core@1.6.0

## 3.0.0

### Major Changes

- e53db52: Framework audit, pass 2 (FA-067, FA-070).
  
  - **Breaking — the per-tenant pool never evicts a client in use (FA-067).**
    `TenantClientPool` used to evict by recency alone: with more active tenants
    than `max`, a client still serving a request was `$disconnect()`ed under it,
    its in-flight queries failed, and Prisma reconnected it *outside* the pool,
    where nothing bounded or closed it again. Now only **idle** clients are
    evicted: a client handed out by `get()` (what `prismaPlugin` does per
    request) counts as in use for `idleMs` (default 30 s), and a client held
    through the new `acquire()` / `use()` leases is never evicted until
    released. When all `max` clients are in use, a new tenant waits up to
    `acquireTimeoutMs` (default 10 s) and then fails with the new
    `TenantPoolExhaustedError` (`PRISMA_POOL_EXHAUSTED`, 503) — the cap is never
    exceeded. Concurrent creations now count against `max` too.
    **Migration:** size `max` for the number of tenants active *at the same
    time* (it used to be survivable to undersize it; it now answers 503). Keep
    `idleMs` above your longest request, or run long work in
    `pool.use(tenantId, fn)`. `prismaPlugin` takes `idleMs` and
    `acquireTimeoutMs`. `new TenantClientPool({ …, idleMs: 0 })` restores
    evict-on-the-spot for callers that manage their own clients.
  - **Breaking — RLS policy predicate (FA-070/I3).** `rlsPolicySql` and
    `rlsSearchFunctionSql` now compare against
    `NULLIF(current_setting('<setting>', true), '')`. Once a pooled session has
    set the tenant in any transaction, `current_setting(…, true)` returns `''`
    (not `NULL`) afterwards, so the old policy matched rows whose tenant column
    is `''` for a session with no tenant. **Migration:** re-run the generated
    SQL (both are idempotent) in a new migration.
  - **`tenancy:switched` fails closed without a client (FA-070/D4).**
    `tenancy.run(B)` copies the surrounding context; when the plugin has no
    client for `B` (e.g. `resolveClient` returned `undefined`), the outer
    tenant's `ctx.db` used to stay in place and `B`'s writes landed in `A`'s
    database. It is now cleared, so `db()` throws `DbUnavailableError`.
  - **Class instances (DTOs) are scoped like plain objects (FA-070/D5).** Prisma
    serialises any object argument by its enumerable keys; the tenant scoper
    only recognised plain objects, so a DTO as `data` skipped the
    cross-tenant-write check (a row could be moved to another tenant), a DTO in
    a nested `connect`/`where` ran unscoped, and a DTO `create` lost every field
    but the tenant. They are now read the way Prisma reads them.

### Minor Changes

- b69ea05: MySQL no longer truncates long values silently (framework audit FA-070).
  
  On MySQL Prisma maps a bare `String` to `VARCHAR(191)`, and a server outside
  strict mode cuts a longer value with only a warning: a webhook URL delivered
  elsewhere, a file `path` stopped naming its object, JSON payloads stopped
  parsing, and a truncated audit payload or hash broke the hash chain for good.
  
  - Each package ships **`schema.mysql.prisma`** (exported as
    `@basaltkit/<pkg>/schema.mysql.prisma`): the same models with the free-text
    columns widened (`@db.Text`, `@db.MediumText`, `@db.VarChar(255)`) and the
    keys left at `VARCHAR(191)`. `comments-prisma`'s variant stores `mentions` as
    `Json` (MySQL has no scalar lists); the store now reads either form.
  - Every factory and store class takes an optional **`columnLimits`**
    (`'mysql'` — the preset matching that schema, exported as
    `<domain>MysqlColumnLimits` — or your own per-model limits, in characters or
    `{ bytes }`). With it set, a value longer than its column is refused with
    `ColumnLengthError` (`COLUMN_LENGTH_EXCEEDED`, 422) before anything is
    written. The outbox's diagnostic `lastError` is shortened (marked
    `…[truncated]`) instead, so `markFailed` still counts the attempt.
  - `basalt prisma:sync` (`@basaltkit/prisma`) copies the MySQL variant when the
    app's `datasource` provider is `mysql`, and warns about a package without one.
  
  Unset, nothing changes: PostgreSQL and SQLite are unaffected, and existing
  calls keep their signatures (the option is a new trailing parameter).

### Patch Changes

- b69ea05: MySQL column limits for `auth-prisma`, `permissions-prisma` and `teams-prisma` (framework audit FA-070, completing the set).
  
  The same guard the other `*-prisma` packages gained: on MySQL a bare `String`
  is `VARCHAR(191)`, and a server outside strict mode truncates a longer value
  silently — a cut password hash never verifies, a cut sealed TOTP secret no
  longer opens, a cut invitation email no longer names its recipient, and two
  long permission names cut to one prefix collapse into a single grant.
  
  - Each package ships **`schema.mysql.prisma`** (exported as
    `@basaltkit/<pkg>/schema.mysql.prisma`). `auth-prisma`: `AuthUser.email`
    `VARCHAR(254)`; `passwordHash`, the API key `name`, the MFA `secret`, the
    account link `subject`/`email` and the passkey
    `credentialId`/`publicKey`/`transports`/`deviceName` `TEXT`; `scopes` and
    `recoveryCodes` `Json` (MySQL has no scalar lists — the stores now read
    either form). `teams-prisma`: invitation `email` `VARCHAR(254)`.
    `permissions-prisma`: every column is part of a composite primary key and
    stays `VARCHAR(191)`. Keys stay indexable within InnoDB's 3 072-byte limit.
  - Every factory and store class takes an optional **`columnLimits`**
    (`'mysql'` — `authMysqlColumnLimits`, `permissionsMysqlColumnLimits`,
    `teamsMysqlColumnLimits` — or your own). With it set, a value longer than
    its column is refused with `ColumnLengthError` (`COLUMN_LENGTH_EXCEEDED`,
    422) before anything is written; `grantToRole`/`grantToUser` check the whole
    batch first.
  - `basalt prisma:sync` now finds a MySQL variant for every package; its
    warning for an (older) package without one suggests upgrading it.
  
  Unset, nothing changes: PostgreSQL and SQLite are unaffected, and existing
  calls keep their signatures (the option is a new trailing parameter).
- Updated dependencies [e54b7b1]
  - @basaltkit/core@1.5.0

## 2.3.0

### Minor Changes

- d232f5f: Keep the GIN index when full-text search runs under row-level security (BK-023).
  
  Following both recommendations at once — `rlsPolicySql` /
  `tenancyExtension({ rls: true })` for tenant isolation, and
  `@basaltkit/search-postgres` for search — silently produced sequential scans.
  PostgreSQL may only evaluate a qualifier *before* a row-security policy when the
  qualifier is `LEAKPROOF`, and the text-search operator `@@` is not: for the
  application role the policy applies to, `tsv @@ plainto_tsquery(…)` can never be
  an index condition, so it is demoted to a filter applied after the policy and
  the GIN index drops out of the plan. Nothing warned, and small datasets never
  showed it. Measured here on 30 200 documents (PostgreSQL 16): `Bitmap Index Scan
  on basalt_search_tsv_idx`, 4.9 ms as the owner, against `Seq Scan`, 14.7 ms with
  30 197 rows discarded, as the RLS role — and the gap grows with the corpus.
  
  **`@basaltkit/prisma`** — new `rlsSearchFunctionSql(options)`, next to
  `rlsPolicySql` and built to the same rules as `crossTenantScanSql`: it generates
  an idempotent `SECURITY DEFINER` search function that re-applies the tenant
  predicate itself, so inside it `@@` is an index condition again (1.9 ms on the
  same data). It takes **no tenant parameter** — the tenant comes from
  `current_setting(<setting>, true)`, byte for byte the value the policy reads and
  the one the RLS extension already sets — so an unset setting yields no rows,
  never all rows. Pinned `search_path`, `STABLE` / `PARALLEL SAFE`, every
  identifier validated and quoted, `EXECUTE` revoked from `PUBLIC` and granted
  only to the roles you name, `p_limit` clamped to `maxRows`, filters and paging
  applied inside the function so the cap and the returned `total` stay honest.
  Options cover any RLS table with a `tsvector` column (`vectorColumn`,
  `partitionColumn`, `filterColumn`, `columns`, `language`, `parser`, `owner`, …),
  not just the search driver's table.
  
  **`@basaltkit/search-postgres`** — new `searchFunction` option on
  `PostgresSearchDriver` (`'fn'`, `'schema.fn'` or `{ name, schema }`). When set,
  **text** queries go through the generated function in one round trip instead of
  querying the table (a query with no `q` is plain equality, which *is* leakproof,
  so it keeps the direct path). The driver verifies every returned row against the
  query's `tenantId` and throws on a mismatch, so a connection left on another
  tenant or a function generated against a different `setting` than the policy is
  caught rather than served. No new dependency: the SQL generator is migration-time
  only.
  
  Both READMEs, the tenancy/RLS security guide and the search guide (EN + PT) now
  document the trap with before/after `EXPLAIN` output, give the recipe, and warn
  explicitly against the `ALTER FUNCTION ts_match_vq(…) LEAKPROOF` shortcut, which
  restores the index by weakening the leakproof rule database-wide. A plan guard
  rail in `apps/pg-integration` compares `EXPLAIN (FORMAT JSON)` as the owner and
  as the `NOBYPASSRLS` application role over a seeded 30 200-document corpus and
  fails if the fast path ever stops using the index.

## 2.2.0

### Minor Changes

- 6d446ef: Cross-tenant sweeps: a first-class, safe way for a reconciler to find stuck work in every tenant under RLS (BK-022).
  
  A reconciler has to answer a question no tenant-scoped query can answer — *which rows, anywhere, are still `PROCESSING`?* With Postgres RLS the application role only ever sees one tenant, and `tenancyExtension` refuses unscoped queries, so application teams were writing the `SECURITY DEFINER` escape hatch by hand. It is now supplied, hardened, and bounded.
  
  - **`crossTenantScanSql({ name, table, tenantColumn?, columns, where?, role, owner?, maxRows? })`** generates the migration, in the style of `rlsPolicySql`: a `SECURITY DEFINER` function that returns **identifier columns only** (`tenant_id` + `id`, plus up to two more you declare) across every tenant. It pins `SET search_path = pg_catalog, <schema>` inside the function (a `SECURITY DEFINER` function without one is a privilege-escalation hole), is `STABLE` / `PARALLEL SAFE`, validates and quotes every identifier (nothing is interpolated raw; a `where` containing a semicolon, a comment or a `$` is refused), drops and recreates idempotently, and ends with `REVOKE ALL ON FUNCTION … FROM PUBLIC` + `GRANT EXECUTE` to the role(s) you name. The generated SQL says in a comment what it is: a deliberate RLS bypass, safe only because it returns identifiers and never tenant data. Its `owner` must be a role the policies don't reach (`BYPASSRLS`/superuser) — `rlsPolicySql` sets `FORCE ROW LEVEL SECURITY`, so a function owned by the table owner would return nothing.
  - **`crossTenantScan(client, name, args?)`** calls it and returns typed `{ tenantId, id }[]`. It is a raw query and a deliberate bypass, so — unlike the internal `set_config` statement — it gets **no** exemption from the `PRISMA_RAW_IN_TENANT` guard: it refuses to run at all while a tenant is in scope (`PRISMA_CROSS_TENANT_IN_TENANT`), because a sweep is central code by definition.
  - **`crossTenantSweep({ client, scanFunction, handle, run?, limit?, maxItems?, onError? })`** pages through the scan and runs `handle` for every row **inside its own tenant's context** (grouping consecutive rows of a tenant into one `run`), so the scoped client and the RLS policies apply again and the item can be read and updated normally. `run` defaults to putting the tenant in the context; pass `(id, fn) => tenancy.run(id, fn)` for the real tenant record and the `tenancy:switched` hook. Failures are isolated per item.
  - **Guard rails.** The runtime refuses a deployed function whose returned columns are not a subset of the ones the caller declared (`PRISMA_CROSS_TENANT_SCAN_SHAPE`) — a function widened after the fact to also select tenant data never reaches application code — and refuses a NULL identifier. The scan is bounded three times over: `maxRows` is clamped inside the function, `(p_after_tenant, p_after_id)` is an ordered cursor, and the sweep adds `limit` (per page) and `maxItems` (per sweep, default 10 000, reported as `truncated`). `columns` is capped at four.
  - **Without RLS none of it is needed**: pass your own central query as `scan` and keep the paging, the grouping and the per-tenant execution. Documented as the simpler default.
  
  Verified against real PostgreSQL: in-process (pglite) in the package's own suite, and end to end in `apps/pg-integration` against a server with a non-superuser `basalt_rls_app` role — with RLS on the app role sees nothing unscoped, the function returns identifiers for every tenant, the grouped sweep processes each row under the right tenant scope and updates it, a non-granted role cannot execute the function, and the function cannot be used to read tenant data.

## 2.1.0

### Minor Changes

- b0cc59f: Row-level security applied automatically, and a boot check for the wrong database.
  
  - `tenancyExtension({ rls: true | { setting } })`: every model operation in tenant scope runs as `$transaction([set_config('app.tenant_id', <tenant>, true), operation])`, so the policies from `rlsPolicySql` filter rows in Postgres too (including an `include` that follows a cross-tenant foreign key). Operations already inside a transaction are not wrapped again.
  - `tenantTransaction(client, fn, options?)`: interactive transaction with the tenant set on its own connection first; `tx` stays tenant-scoped.
  - The raw-query guard now lets through exactly `$executeRawUnsafe(setTenantConfigSql(), ...tenantConfigParams(<current tenant>))` — the documented RLS wiring used to collide with `PRISMA_RAW_IN_TENANT`. Every other raw query inside a tenant context is still refused.
  - `prismaPlugin({ assertMigrated: true | { tables } })` (off by default) fails the boot with `DatabaseNotMigratedError` (`PRISMA_NOT_MIGRATED`) when the shared client's database has no `_prisma_migrations` (or a listed table), naming the database and host it reached — never the credentials. Also exported: `assertMigrated()`, `redactCredentials()`.

### Patch Changes

- Updated dependencies [b0cc59f]
  - @basaltkit/core@1.3.2

## 2.0.0

### Major Changes

- fb85c40: Security hardening of the Prisma tenancy integration (fail closed by default):
  
  - `tenancyExtension` now scopes `updateManyAndReturn`, refuses every client-level raw operation (`$queryRawTyped`, `$runCommandRaw`, …) and MongoDB `findRaw`/`aggregateRaw` inside a tenant context (`PRISMA_RAW_IN_TENANT`), and throws the new `UnscopedOperationError` (`PRISMA_UNSCOPED_OPERATION`) for any operation it cannot scope instead of running it unscoped.
  - `tenancyExtension` now scopes nested relation writes (nested creates are stamped; `connect`, `set`, `update`, `delete`, … are narrowed to the tenant) and refuses update data that changes the tenant field (new `CrossTenantWriteError`, `PRISMA_CROSS_TENANT_WRITE`).
  - `tenantSchema()` is now injective: canonical ids (`acme`, `acme_co`) keep their schema name; any other id gets a `__<hash>` suffix so distinct tenant ids can no longer share a schema. Tenants with non-canonical ids must rename their schema once (see the README upgrade note).
  - `TenantClientPool` deduplicates concurrent first use of a tenant (no duplicate, leaked clients) and closes evicted clients with `$disconnect()` by default.
  - Docs: `onMissingTenant` defaults to `'error'`; examples no longer configure `'bypass'` on the app's main client.

## 1.7.0

### Minor Changes

- 30abb78: `@basaltkit/files-prisma`: the file domain finally has a durable store.
  
  Debuts at **0.1.0**, not 1.0.0. The eleven sibling `-prisma` packages are at 1.x
  and covered by the ecosystem's semver commitment; this one has not been run
  against a real database by anyone yet, and saying so in the version number is
  cheaper than saying it in a changelog nobody reads.
  
  Of the framework's domains, eleven ship both `-prisma` and `-sqlite` backends
  without a single exception. `files` shipped neither. It was the only domain with
  a store contract and no durable implementation of it, and its default was
  `MemoryFileStore`.
  
  For a cache or a queue, an in-memory default is a fair trade — it loses work
  that can be redone. Here it loses something else. The bytes go to the disk under
  a key like `files/6f2c…`, and that key lives only in the file record. Lose the
  record and the bytes stay in the bucket forever: unreferenced, unlistable,
  unmatchable to the document they were. The application reports an empty file
  list, and nothing errors anywhere.
  
  ```ts
  import { prismaFilesStore } from '@basaltkit/files-prisma'
  
  filesPlugin({ disk, store: prismaFilesStore(prisma).store })
  ```
  
  `totalSize` sums in the database rather than listing rows and adding up in JS: a
  quota check runs on every upload, and a tenant with fifty thousand files should
  not move fifty thousand rows to learn one number.
  
  **Two changes to the `@basaltkit/files` contract**, both breaking:
  
  - **`scanned?: boolean` is now `scannedAt?: number`.** The date derives the
    boolean and the boolean does not derive the date, and "scanned" with no idea
    when stops being an answer the moment the scanner's rules change — which is
    the one thing antivirus rules reliably do. `markScanned()` stamps it; the
    `file:scanned` hook keeps its name, because the event is not the field.
  - **`metadata` is now `FileMetadata`** — a `Record<string, JsonValue>` rather
    than `Record<string, unknown>`. Every durable store would otherwise have had
    to cast its way past its driver's own JSON type, a cast each implementation
    repeats and has to get right. Saying what the column actually holds costs
    nothing at the call site: an object literal of strings, numbers and nested
    objects already satisfies it.
  
  `@basaltkit/prisma` adds `files` to the domains `prisma:sync` discovers, so the
  model is merged into your schema like every other one.

## 1.6.2

### Patch Changes

- 36ab1a1: `prisma:sync` can be told which schema each domain belongs to.
  
  The command had one schema path and one flat list of domains. That list mixes
  domains living in every tenant's schema (`auth`, `permissions`, `audit`,
  `activity`, `teams`, `notifications`) with domains living only in the central
  one (`tenancy`, `subscriptions`), and nothing told them apart.
  
  So `prisma:sync --yes` — the obvious invocation — wrote `Tenant`,
  `Subscription` and `Payment` into the schema of every tenant. Those tables must
  never hold a row; having them there is a place for one tenant's data to land
  unnoticed. It was caught by reading a diff, not by the tool.
  
  ```ts
  prismaSyncCommand({
    targets: {
      central: { schemaPath: 'prisma/schema.prisma', domains: ['tenancy', 'subscriptions'] },
      tenant: {
        schemaPath: 'prisma/tenants/schema.prisma',
        domains: ['auth', 'permissions', 'audit', 'activity', 'teams', 'notifications'],
      },
    },
  })
  ```
  
  `--only` narrows inside each target and never moves a domain across one.
  `--push`/`--migrate` run once per schema that actually changed, rather than
  producing an empty migration for one that did not. `--schema` is refused when
  targets are declared: it names a single file, and guessing which would write
  central models into it.
  
  Without `targets`, behaviour is unchanged.
- 36ab1a1: Add `tenantClient()` — the per-request client stand-in every schema-per-tenant
  app was writing by hand.
  
  The `-prisma` stores (`auth-prisma`, `permissions-prisma`, `audit-prisma`,
  `activity-prisma`, `teams-prisma`, `notifications-prisma`) take a client when
  they are constructed, at boot, and hold it for the life of the process. Under
  schema-per-tenant the right client is only known per request: it comes from
  `db()`, which reads the context and throws outside one.
  
  The framework already tolerated the workaround — `ensureModel` catches the "not
  yet resolvable" case, commented *"lazy/proxy client (e.g. database-per-tenant) —
  validated at first use"* — but never supplied it, so each application wrote the
  same proxy:
  
  ```ts
  // before
  const tenantDb = new Proxy({} as PrismaClient, {
    get: (_t, prop) => (db() as Record<string | symbol, unknown>)[prop],
  })
  
  // after
  const tenantDb = tenantClient<PrismaClient>()
  ```
  
  Writing that proxy wrong does not raise an error. It points every tenant at
  whatever client was passed instead — usually the central one — so tenant data
  lands in the `public` schema, silently. The version here also forwards through
  `Reflect`, keeping the receiver intact when a store calls a model method, and
  answers `has`/`ownKeys`, which is what the stores' model probes rely on.
  
  Not a replacement for `db()`: inside a request, call `db()`. This is for the
  places that must be constructed before a request exists.

## 1.6.1

### Patch Changes

- c9fa43b: Document combining `client` with `schemaPerTenant`/`forTenant` so one app can
  serve central and tenant routes from the same plugin registration.
  
  The option table already said `client` doubles as "the client for the tenant-less
  context", and one sentence noted the modes combine — but with no example, and
  without the trade-off that makes it worth stating: dropping `client` means a
  tenant route reached with no tenant throws `DB_UNAVAILABLE`, while setting it
  means that same route quietly reads the **central** database instead. The README
  now shows the pairing (`required: true` plus `meta: { tenant: false }` on the
  routes that are genuinely central) that keeps the failure loud.
  
  Docs only — no runtime change.

## 1.6.0

### Minor Changes

- 581fae3: **`migrateTenants` now catches a migration that succeeded without doing anything.**
  
  `prisma migrate deploy` exits 0 when it finds no migrations to apply. A missing
  or empty migrations directory therefore looks exactly like success: the tenant is
  provisioned, the migrator reports `ok: true`, and the schema comes up holding
  `_prisma_migrations` and not one table of its own. The tenant is marked ready and
  the damage surfaces much later, as a query against a table that was never created.
  
  After each tenant migrates, `migrateTenants` now counts the tables in that
  tenant's schema — ignoring `_prisma_migrations` — and reports `ok: false` when
  the count is zero, with `EmptyTenantSchemaError` (`PRISMA_TENANT_SCHEMA_EMPTY`).
  Like every other failure it is reported per tenant and never aborts the run.
  
  It runs in schema mode when `provision` can also read the database; a
  `PrismaClient` satisfies both, so `provision: admin` is enough. Costs one
  `information_schema` query per tenant. Opt out with `verifyTables: false` if a
  tenant legitimately starts with no tables.
  
  ### Why it counts tables and not migrations
  
  `prisma db push` creates tables straight from `schema.prisma`, with no migration
  history at all — a legitimate strategy for disposable tenants. Asking "were
  migrations applied?" would report a false failure there. "Does the tenant have
  tables?" is the right question under both strategies.
  
  New exports: `countTenantTables(client, schema)`, `canInspect(client)`,
  `EmptyTenantSchemaError` and the `SchemaInspector` type.

## 1.5.0

### Minor Changes

- 7b3d2fc: **`prismaMigrator` can now point at a `prisma.config.ts` (`configPath`).**
  
  Tenants usually keep their own schema file, and therefore their own migration
  history. `schemaPath` could not express that, because `migrations.path` is a
  property of the *config*, not of the schema: `--schema` moved the models while
  Prisma went on applying the central migration history.
  
  The failure was quiet and easy to misread — a freshly provisioned tenant came up
  holding `_prisma_migrations` and none of its own tables, which looks like a
  broken schema path rather than a migration history pointing somewhere else.
  
  ```ts
  prismaMigrator({ configPath: './prisma/tenants/prisma.config.ts' })
  ```
  
  Both options may be set; `--config` is passed first. Two Prisma behaviours are
  worth knowing, since neither is guessable and both bite here: paths inside a
  config file resolve against **that file's own directory**, not the project root;
  and a loaded config makes Prisma skip its usual `.env` loading, so the config
  must read its URL from the environment. `prismaMigrator` always sets
  `DATABASE_URL` to the tenant's scoped URL, so `env('DATABASE_URL')` resolves to
  the right tenant.
  
  Also exports `prismaMigrateArgs(options)`, the pure argv builder, so the flag
  wiring is unit-testable without a Prisma CLI or a live database.
- 72d6416: **Fail loud when schema-per-tenant is configured against a database that cannot
  do it.**
  
  Schema-per-tenant is a PostgreSQL feature: it relies on a schema being a
  namespace *inside* a database, selected by the connection's `search_path`. In
  MySQL a "schema" **is** a database; SQLite has no equivalent. Until now,
  configuring it against either surfaced as a raw `CREATE SCHEMA` syntax error
  from the driver — at tenant-creation time, far from the configuration that
  caused it.
  
  Now it is refused where the configuration is read:
  
  - **at boot**, when `prismaPlugin({ schemaPerTenant })` is given a non-PostgreSQL
    URL;
  - **before any migration runs**, in `migrateTenants({ target: { mode: 'schema' } })`.
  
  The message names the alternative — database-per-tenant, via `forTenant` or
  `{ mode: 'database', urlFor }` — which gives stronger isolation anyway.
  
  New exports: `providerOf(url)`, `assertSchemaPerTenantSupported(url)`,
  `SchemaPerTenantUnsupportedError` (`PRISMA_SCHEMA_PER_TENANT_UNSUPPORTED`) and
  the `DatabaseProvider` type.
  
  ### Deliberately not a capability layer
  
  This is a guard, not an abstraction. Translating `mode: 'schema'` into a separate
  database on MySQL would be doing database-per-tenant under a name that says
  otherwise — different backups, different connection limits, different migration
  cost — and that belongs in your config as a decision, not in the framework as a
  silent substitution.
  
  An **unknown** URL scheme is allowed through: `prisma://` and custom poolers
  cannot be classified, and refusing them on a guess would block valid setups.
  
  `migrateTenants` normally reports a failing tenant and carries on. This check is
  the one exception, and intentionally so: in schema mode every tenant shares the
  base URL, so an unsupported database is a configuration error for the whole run.
  Collecting N identical failures would bury the cause.

## 1.4.3

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/core@1.3.1

## 1.4.2

### Patch Changes

- 92947e5: Drop the `@basaltkit/cli` runtime dependency.
  
  `tenantMigrateCommand` and `prismaSyncCommand` imported `defineCommand` (an identity function) and the `CommandDefinition` type from the CLI, dragging the whole CLI module graph (runner, dev, upgrade, builtins) into every production app using Prisma repositories. The commands now use a structural mirror of the CLI's command contract (new exports: `CommandDefinition`, `CommandContext`, `CommandIo`) — the same pattern tenancy/queue/scheduler already use. Byte-identical runtime behavior; commands remain assignable to the CLI's `CommandDefinition` (proven by a compile-time + end-to-end `runCli` test), so `commandsPlugin([...generatorCommands(), prismaSyncCommand()])` keeps working unchanged. `@basaltkit/cli` moves to devDependencies (contract-parity test only).

## 1.4.0

### Minor Changes

- c305a67: Security hardening from a deep adversarial audit of this release's new components.

  - **dashboard (CRITICAL):** `brandingStyleSheet`/`brandingCssVars` now strictly validate custom-property names and values and drop anything that could break out of the `<style>` element — closes a tenant-controlled stored-XSS/CSS-injection vector in the white-label shell. Analytics `subscriptionMrr` uses `Number.isFinite` so `NaN`/`Infinity` prices can't poison MRR.
  - **auth:** the WebAuthn registration challenge is now bound to its subject — `finishRegistration` throws `WEBAUTHN_SUBJECT_MISMATCH` unless the `userId` matches the one `startRegistration` was called with (prevents binding a passkey to another account), rejects a duplicate credential id (`PASSKEY_EXISTS`) instead of overwriting, namespaces registration vs authentication challenges, validates the credential id type, and the in-memory challenge store now purges expired entries + caps size. **`WebAuthnChallengeStore` now stores/returns `StoredChallenge` objects** (was a bare string).
  - **tenancy:** custom-domain `verify`/`instructions`/`remove` are now tenant-scoped (`DomainForbiddenError`); a shared `normalizeDomain` (lowercase/port/trailing-dot/IDNA) is used by registration, lookup AND the Host resolver; `MemoryDomainStore.add` rejects duplicates atomically; `verify(tenantId, domain, { force })` re-checks DNS and **revokes** on failure (dangling-domain defence); new `findByVerifiedDomain` helper wires only verified domains into `TenantSource.findByDomain`.
  - **prisma:** `readReplica` gains `extend` (apply the same extension to primary AND every replica — prevents an un-scoped replica leaking all tenants) and routes `$queryRaw`/`$queryRawUnsafe` to the **primary by default** (opt back in with `rawReadsOnReplica`). `ShardRouter` defensively copies its shards.
  - **http:** SSE `encodeSseEvent` strips CR/LF/NUL from `id`/`event` (event-stream injection) and splits `data` on all line terminators; `send()` now returns a boolean backpressure signal.
  - **core:** `renderDependencyGraph` escapes token descriptions so a label can't break out of / inject HTML into the Mermaid node.

### Patch Changes

- Updated dependencies [c305a67]
  - @basaltkit/core@1.1.1

## 1.3.0

### Minor Changes

- 26ab7d8: Read replicas: `readReplica({ primary, replicas })` wraps a Prisma client so
  model reads (`findMany`, `count`, `aggregate`, `$queryRaw`, …) round-robin
  across read replicas while writes, transactions and `$executeRaw` stay on the
  primary. It's a dependency-free `Proxy` — pass it straight to
  `prismaPlugin({ client })`. `db().$primary` forces the primary for
  read-your-writes right after a write. With no replicas it returns the primary
  unchanged, so the same wiring runs in every environment.
- 758ee6d: Horizontal sharding: `ShardRouter` maps a key (typically a tenant id) to one of
  a fixed set of database clients with a deterministic FNV-1a hash — a tenant's
  data always lives on the same shard. Wire it with `prismaPlugin({ shards })`,
  which routes each request/tenancy switch to its shard client (long-lived, shared
  by many tenants — no eviction) and disconnects every shard on shutdown. Also
  adds a low-level `resolveClient` escape hatch and `router.all()` for cross-shard
  migrations and fan-out reads.

### Patch Changes

- Updated dependencies [fd5b55c]
  - @basaltkit/core@1.1.0

## 1.2.0

### Minor Changes

- Refuse raw queries (`$queryRaw`/`$executeRaw`) inside a tenant context (`PRISMA_RAW_IN_TENANT`), and add Postgres RLS helpers (`rlsPolicySql`/`setTenantConfigSql`/`tenantConfigParams`) for database-enforced tenant isolation.

## 1.1.0

### Minor Changes

- **SECURITY (behavior change): the tenancy extension now fails closed.**
  `tenancyExtension`'s `onMissingTenant` now defaults to **`'error'`** — a query
  that runs with no tenant in context throws `MissingTenantError` instead of
  silently running **unscoped** (which returned/mutated every tenant's rows). This
  closes a critical cross-tenant exposure (a forgotten job/worker context, or a
  route hit before the tenancy enricher, previously leaked all tenants' data).
  Central/admin code that intentionally runs unscoped must now opt in explicitly
  with `tenancyExtension({ onMissingTenant: 'bypass' })`.

## 1.0.5

### Patch Changes

- `basalt prisma:sync` now also discovers `@basaltkit/tenancy-prisma`,
  `@basaltkit/events-prisma` and `@basaltkit/webhooks-prisma` — their
  `Tenant`/`TenantDomain`, `OutboxEntry` and `WebhookEndpoint` models merge into
  your `schema.prisma` like every other `@basaltkit/*-prisma`.

## 1.0.4

### Patch Changes

- Add the `basalt prisma:sync` command — discovers installed @basaltkit/\*-prisma packages and merges their models into your prisma/schema.prisma (interactive by default; --yes/--all non-interactive, --only=, --push/--migrate, --schema=). Exports prismaSyncCommand + extractSchemaBlocks.

## 1.0.0

### Major Changes

- **First stable release.** The public API is now covered by semantic versioning: breaking changes only in a new major, features in a minor, fixes in a patch. No functional change from 0.32.0 — this release marks the stability commitment across the `@basaltkit/*` ecosystem.

## 0.24.0

### Patch Changes

- @basaltkit/cli@0.24.0
- @basaltkit/core@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/cli@0.23.0
- @basaltkit/core@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/cli@0.22.0
- @basaltkit/core@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/cli@0.21.0
- @basaltkit/core@0.21.0

## 0.20.0

### Patch Changes

- @basaltkit/cli@0.20.0
- @basaltkit/core@0.20.0

## 0.19.0

### Patch Changes

- @basaltkit/cli@0.19.0
- @basaltkit/core@0.19.0

## 0.18.0

### Patch Changes

- @basaltkit/cli@0.18.0
- @basaltkit/core@0.18.0

## 0.17.0

### Patch Changes

- @basaltkit/cli@0.17.0
- @basaltkit/core@0.17.0

## 0.16.0

### Patch Changes

- @basaltkit/cli@0.16.0
- @basaltkit/core@0.16.0

## 0.15.0

### Patch Changes

- @basaltkit/cli@0.15.0
- @basaltkit/core@0.15.0

## 0.14.0

### Patch Changes

- @basaltkit/cli@0.14.0
- @basaltkit/core@0.14.0

## 0.13.0

### Patch Changes

- @basaltkit/cli@0.13.0
- @basaltkit/core@0.13.0

## 0.12.0

### Patch Changes

- @basaltkit/cli@0.12.0
- @basaltkit/core@0.12.0

## 0.11.0

### Patch Changes

- @basaltkit/cli@0.11.0
- @basaltkit/core@0.11.0

## 0.10.0

### Patch Changes

- @basaltkit/cli@0.10.0
- @basaltkit/core@0.10.0

## 0.9.0

### Patch Changes

- @basaltkit/cli@0.9.0
- @basaltkit/core@0.9.0

## 0.8.1

### Patch Changes

- @basaltkit/cli@0.8.1
- @basaltkit/core@0.8.1

## 0.8.0

### Patch Changes

- @basaltkit/cli@0.8.0
- @basaltkit/core@0.8.0

## 0.7.0

### Patch Changes

- @basaltkit/cli@0.7.0
- @basaltkit/core@0.7.0

## 0.6.0

### Patch Changes

- @basaltkit/cli@0.6.0
- @basaltkit/core@0.6.0

## 0.5.1

### Patch Changes

- @basaltkit/cli@0.5.1
- @basaltkit/core@0.5.1

## 0.5.0

### Patch Changes

- @basaltkit/cli@0.5.0
- @basaltkit/core@0.5.0

## 0.4.0

### Patch Changes

- @basaltkit/cli@0.4.0
- @basaltkit/core@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [8a0ccbc]
- Updated dependencies [7b92e25]
  - @basaltkit/core@0.3.0
  - @basaltkit/cli@0.3.0

## 0.1.0

### Minor Changes

- Initial public release of the Basalt ecosystem — a batteries-included,
  self-hosted toolkit for building SaaS applications on Node.js with Fastify,
  Prisma, Zod and TypeScript.

  Included in 0.1.0:

  - **Foundation**: core (DI container, plugin lifecycle, AsyncLocalStorage
    context, hooks), config, env, events, logger.
  - **Infrastructure**: fastify adapter (typed routes, enrichers, guards),
    prisma (tenant-scoping extension, per-tenant client pool), cache, queue,
    scheduler, storage, mailer, cli.
  - **SaaS domain**: tenancy (resolvers, per-request context, hooks), auth
    (password hashing, JWT with refresh rotation + reuse detection, sessions),
    permissions (roles, wildcards, policies, tenant scoping), subscriptions
    (plans, trials, feature limits, gateway drivers, idempotent webhooks),
    audit, activity, notifications.
  - **Developer experience**: testing (createTestApp, mail/queue fakes, time
    travel), create-basalt, sdk (typed client from Zod endpoints),
    generator (basalt make).
  - **Admin/product**: admin and dashboard (headless engines), admin-react
    (React binding).

  This is an early, pre-1.0 release: APIs may change before 1.0, and several
  stores ship in-memory (see KNOWN_LIMITATIONS.md).

### Patch Changes

- Updated dependencies
  - @basaltkit/core@0.1.0
