# @basaltkit/generator

## 1.9.0

### Minor Changes

- 725a47d: `make:* --module=<name>` groups resources in one module: `make:resource Course --module=academic` writes `src/modules/academic/course.*.ts` (and `make:resource Enrollment --module=academic` the next one beside it); the `src/app.ts` wiring and the generated test follow the folder. The name is normalised (`studentRecords` → `student-records`) and a path is refused. New `moduleName()` and `GeneratorOptions.module`. Usage now names `--dir` for what it is: the project root.

## 1.8.0

### Minor Changes

- 54da745: Composite foreign keys for tenant-scoped models (#582).
  
  - **`@basaltkit/ai`:** new `ai:doctor` rule `tenant-fk-not-composite` (warning). It reports a relation between two tenant-scoped models whose foreign key leaves `tenantId` out. With such a key, the database accepts a link to another tenant's row, and an `include` then reads that row back, because the tenancy extension does not check a foreign-key scalar written in `data`. The fix is a composite key, `(tenantId, <fk>) → (tenantId, id)`. The schema parser now reads `@relation(fields, references)`, and each column exposes it as `PrismaColumn.relation` (new exported type `PrismaRelation`). `ai:make` adds `@@unique([tenantId, id])` to a tenant-scoped model it injects fields into.
  - **`@basaltkit/generator`:** `make:resource --prisma` in `column` tenant mode adds `@@unique([tenantId, id])` to the model, which is the target a composite foreign key references.
  - **`create-basalt`:** the scaffold's `Project` model gets the same unique pair when tenancy is on.
  
  Security guide (EN+PT): new "Composite foreign keys" section.

## 1.7.0

### Minor Changes

- 8f68ebd: `make:resource` now works end to end in an app scaffolded with `create-basalt --prisma`. It used to generate a repository that did not compile (`PrismaClient` imported from `@prisma/client`, which Prisma 7 no longer fills), a model left in a side file to paste, and a test that answered 500 for want of `prismaPlugin`. The `make:*` commands now read the project:
  
  - `prisma/schema.prisma` exists → repositories are Prisma-backed by default (`--no-prisma` for in-memory);
  - `package.json` maps `"#db/*"` → the repository is typed against `PrismaClient` from `#db/client.js`;
  - the model is appended to `prisma/schema.prisma` (never twice), and the generator prints the `db:migrate` / `db:generate` line that creates the table; with no single schema file, or for a schema/database-per-tenant model, it is still written next to the module to paste;
  - `src/db.ts` exports `db` → the generated test registers `prismaPlugin({ client: db })`, runs against the app database under fresh tenants each run, and skips when no database URL is set.
  
  New: `appendPrismaModel()`, `PRISMA_SCHEMA` and the `testClient` option. Anything passed to `generatorCommands()` still wins over what is detected.
- 4dffd35: `make:resource --sqlite`: a repository over `node:sqlite` (no ORM), opened with `database()` from `src/db.ts`. The table's `CREATE TABLE` is appended to the `MIGRATIONS` there; the first time, `src/db.ts` is created, `DATABASE_PATH` declared in `src/env.ts` and `data/` added to `.gitignore`. Tenant-owned resources get an indexed `tenant_id` column and `requireTenantId()` in every statement (`--tenant=schema|database` needs `--prisma`). Once `src/db.ts` is that module, `--sqlite` is the default (`--no-sqlite` to opt out).

## 1.6.0

### Minor Changes

- e6a775c: `--tenant=column|schema|database` (BK-086): `GeneratorOptions.tenant` accepts `'column' | 'schema' | 'database'` besides a boolean (`true` stays `'column'`, output unchanged). For `schema`/`database` the Prisma model has no `tenantId` column and the repository queries the tenant's own `db()` client without a tenant filter, still fail-closed (`requireTenantId()` before every access); the in-memory repository stays partitioned per tenant and the generated test still asserts cross-tenant isolation. The security note states the isolation. The mode is never auto-detected: a detected `@basaltkit/tenancy` dependency still defaults to `column`; set a project default with `generatorCommands({ tenant: 'schema' })` (a bare `--tenant` keeps it). Unknown modes are rejected. New export: `TenantMode` type.

### Patch Changes

- Updated dependencies [0353877]
- Updated dependencies [f9c5886]
  - @basaltkit/cli@1.4.0

## 1.5.0

### Minor Changes

- 7363b76: `make:service` no longer generates a file that does not compile (BK-020).
  
  - Run on its own, `basalt make:service <Name>` emitted the CRUD service — importing `./<name>.repository.js` and `./<name>.schema.js`, neither of which it generates. The file failed the first `tsc` with two `TS2307`s, and every non-CRUD domain service (orchestration, rules, transactions) started by deleting those imports. The command now checks the target directory first: with both sibling files there (after `make:resource`, or written by hand) it emits the CRUD service exactly as before; with either missing it emits a **minimal service** — the class, its `createToken` injection token and a constructor with no dependencies, importing nothing but `@basaltkit/core` — plus a TODO pointing at `make:resource` for the CRUD vertical. A note after generation says which shape was written.
  - New flags `--crud` / `--no-crud` (`make:service` only) force either shape. `GeneratorOptions.crud?: boolean` is the programmatic equivalent; left undefined, `generate('service', …)` keeps the CRUD default, so existing callers are unaffected.
  - New export `serviceSiblingsExist(name, { baseDir })` — what the CLI consults.
  - `make:resource` is unchanged: the vertical always gets the CRUD service, stated explicitly (`crud: true`) rather than riding on the default, so `@basaltkit/ai`'s `ai:make`, which calls `generateResource`, keeps emitting the same files.
  
  Every other `make:<kind>` had the same failure mode — the plugin imports the repository and the service, the routes the service and the schema, the test the plugin and the routes, the repository the schema — and is now checked the same way:
  
  - Before writing, `make:<kind>` computes which of the files the artifact imports are neither generated in this run nor already on disk, and prints them with the command that creates them: `Warning: src/modules/invoice/invoice.plugin.ts imports 2 file(s) that do not exist yet: …` / `Generate the whole vertical with 'basalt make:resource Invoice', or write them yourself — until then this file does not compile.` The file is still written (the sibling may be about to be written by hand) and the exit code is unchanged. `make:schema` never warns (it imports nothing of the module), `make:resource` never warns (it writes them all), and `make:service` keeps its minimal-shape note instead.
  - New exports: `expectedSiblings(kind, name, options?)` (pure, the per-kind table; empty for a minimal service), `missingSiblings(kind, name, options?, write?)` (that minus what is on disk) and `missingSiblingsWarning(name, generatedPath, missing)` (the exact lines the CLI prints), so the dev-only AI/MCP paths and editor tooling can surface the same information. `moduleFile(names, artifact)` is now the single place the `src/modules/<name>/<name>.<artifact>.ts` layout is spelled out; it replaces the `serviceSiblingPaths` helper added earlier in this changeset.

## 1.4.0

### Minor Changes

- fb85c40: Security: `basalt make:resource` (and `make:routes`/`make:repository`/`make:test`) now generates secure-by-default code. Previously the generated CRUD was anonymous and shared across tenants, and `make:resource` auto-wired it into `src/app.ts`.
  
  - Every generated route requires an authenticated user (`meta.auth`, applied to the whole exported routes array). `--public` (alias `--no-auth`) is the explicit opt-out for a deliberately public resource; a single route can opt out with `meta: { auth: false }`.
  - When the project depends on `@basaltkit/tenancy` (or with `--tenant`), the resource is tenant-owned: the repository scopes every read and write with `requireTenantId()` (no tenant → `TENANT_REQUIRED`, 400), Prisma by-id writes use `updateMany`/`deleteMany` so another tenant's row is "not found", and the Prisma model gets an indexed `tenantId` column. `--no-tenant` turns it off.
  - The generated test authenticates (`actingAs`), asserts anonymous callers get 401 and, when tenant-owned, asserts cross-tenant isolation.
  - A security note is printed after generation.
  - `@basaltkit/ai`: `basalt ai make` / `basalt_make` inherit authenticated routes, and tenant-scoped entities with an in-memory repository now get the tenant-owned repository.

### Patch Changes

- Updated dependencies [fb85c40]
  - @basaltkit/cli@1.2.5

## 1.3.0

### Minor Changes

- 36ab1a1: The generated repository can be typed against any Prisma client, and
  `generatorCommands()` takes project defaults.
  
  The template hardcoded `import type { PrismaClient } from '@prisma/client'` and
  `db<PrismaClient>()`. An application with a second client — schema-per-tenant,
  database-per-tenant, a read replica — needs the other one, and against that
  client the hardcoded type either fails to compile or, worse, compiles and points
  at the wrong models. One application hand-edited fourteen generated repositories
  for exactly this, which contradicts the point of generating them.
  
  It is a fact about the project, not about one invocation, so it belongs where
  the commands are registered rather than in a flag typed every time:
  
  ```ts
  generatorCommands({
    prisma: true, // every repository in this project is Prisma-backed
    prismaClient: { import: '../../tenant-db.js', type: 'TenantDb' },
  })
  ```
  
  `import` is written into the generated file as-is; a relative path resolves from
  `src/modules/<name>/`, where the file lands.
  
  The same argument covers `prisma` and `softDelete`, so `generatorCommands` takes
  the whole `GeneratorOptions` as defaults. **A flag still wins in both
  directions**: `--no-prisma` generates the in-memory repository even where
  `prisma: true` is configured. A default that a flag can only agree with is a
  trap, and the CLI's argv parser already gives the negated form its own value.
  
  Nothing changes for a project that configures neither: the default remains
  `PrismaClient` from `@prisma/client`.

## 1.2.2

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/cli@1.2.3

## 1.2.1

### Patch Changes

- 59cf29c: Read `--no-register` / `--no-migrate` through the CLI's new flag negation.
  
  `@basaltkit/cli`'s `parseArgv` now parses a bare `--no-<name>` as `<name>: false`. These commands checked the literal `flags['no-register']` / `flags['no-migrate']` key, which that change would have made permanently absent — silently re-enabling the very behavior the flag suppresses. Both now check the negated form, and still accept the legacy literal key for programmatic callers.
- Updated dependencies [59cf29c]
  - @basaltkit/cli@1.2.2

## 1.2.0

### Minor Changes

- 552cbe8: AI MCP bridge — M3 (safe make), RFC 0001 §E / §D.1(3).
  
  - **`@basaltkit/ai`** adds a safe-preview to `runMake`: a dry-run now stats every target and returns `MakeResult.preview.perFile[]` (`{ path, action: 'create' | 'overwrite', diff }`) with unified diffs, plus `preview.clashes`. The preview writes nothing; `prisma db push`/`migrate` stays strictly opt-in. New `FilePreview`/`MakePreview` types and a dependency-free unified-diff generator. `runMake` (and its make types) are now reachable from the framework-free `@basaltkit/ai/workflows` subpath.
  - **`@basaltkit/generator`** adds a framework-free **`@basaltkit/generator/resource`** subpath exposing `generateResource`/`writeGenerated`/`registerResourceInApp`/`names`/`FileExistsError` (+ types) **without** `generatorCommands` — which imports `@basaltkit/cli` (→ `@basaltkit/core`). `@basaltkit/ai`'s make engine now imports this subpath, so `runMake` no longer pulls the framework runtime, and dev-only consumers stay boundary-clean.
  - **`@basaltkit/ai-mcp`** (debuts at 0.1.0) gains the `basalt_make` tool with a safety layer (`src/safety.ts`): **preview is the default and writes nothing**; `mode:'apply'` is explicit and refuses to overwrite a clash unless `force:true`; `prisma db push` runs only when `migrate:true` (double-gated); all writes are **confined to the launch workspace** (rejects `../` traversal, absolute paths, and symlink escapes before any write); an `apply` is confirmed via MCP elicitation when the client supports it, with the explicit preview→apply two-call flow as the floor. Plan↔make correlation is stateless — the client carries the full `ArchitecturePlan`. Progress via `ctx.progress`, cancellation via `ctx.signal`.

## 1.1.1

### Patch Changes

- `registerResourceInApp` now wires routes even when `fastifyPlugin` has options
  before `routes:` — e.g. `fastifyPlugin({ fastify: { logger: … }, routes: […] })`.
  The anchor previously required `routes:` to be the first key and silently fell
  back to "not auto-wired", forcing a manual edit.

## 1.1.0

### Minor Changes

- **`make:resource` now generates `createdAt` + `updatedAt` by default** (schema,
  Prisma model with `@updatedAt`, and both repositories).
- **New `--soft-delete` flag**: adds a `deletedAt` column, makes `delete` a soft
  delete, hides soft-deleted rows from `list`/`find`, and generates a `restore()`
  method plus a `POST /…/:id/restore` route.
- **Fix:** the Prisma repository now maps the row's `Date` timestamps to the API
  type's ISO strings (via a `to<Name>` mapper). Before, the generated
  `PrismaRepository` returned raw `Date` columns and failed to typecheck against
  the schema's string timestamps.

## 1.0.5

### Patch Changes

- Lockstep 1.0.5 release. No code changes in this package; it moves with the
  ecosystem-wide durable/Redis backend expansion (tenancy, events outbox,
  webhooks, rate-limiting, idempotency). Internal `@basaltkit/*` dependencies now
  use caret ranges (`workspace:^`).

## 1.0.0

### Major Changes

- **First stable release.** The public API is now covered by semantic versioning: breaking changes only in a new major, features in a minor, fixes in a patch. No functional change from 0.32.0 — this release marks the stability commitment across the `@basaltkit/*` ecosystem.

## 0.24.0

### Patch Changes

- @basaltkit/cli@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/cli@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/cli@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/cli@0.21.0

## 0.20.0

### Patch Changes

- @basaltkit/cli@0.20.0

## 0.19.0

### Patch Changes

- @basaltkit/cli@0.19.0

## 0.18.0

### Patch Changes

- @basaltkit/cli@0.18.0

## 0.17.0

### Patch Changes

- @basaltkit/cli@0.17.0

## 0.16.0

### Patch Changes

- @basaltkit/cli@0.16.0

## 0.15.0

### Patch Changes

- @basaltkit/cli@0.15.0

## 0.14.0

### Patch Changes

- @basaltkit/cli@0.14.0

## 0.13.0

### Patch Changes

- @basaltkit/cli@0.13.0

## 0.12.0

### Patch Changes

- @basaltkit/cli@0.12.0

## 0.11.0

### Patch Changes

- @basaltkit/cli@0.11.0

## 0.10.0

### Patch Changes

- @basaltkit/cli@0.10.0

## 0.9.0

### Patch Changes

- @basaltkit/cli@0.9.0

## 0.8.1

### Patch Changes

- @basaltkit/cli@0.8.1

## 0.8.0

### Patch Changes

- @basaltkit/cli@0.8.0

## 0.7.0

### Patch Changes

- @basaltkit/cli@0.7.0

## 0.6.0

### Patch Changes

- @basaltkit/cli@0.6.0

## 0.5.1

### Patch Changes

- @basaltkit/cli@0.5.1

## 0.5.0

### Patch Changes

- @basaltkit/cli@0.5.0

## 0.4.0

### Patch Changes

- @basaltkit/cli@0.4.0

## 0.3.0

### Minor Changes

- 4846bc1: `basalt make:resource --prisma` (and per-artifact `make:repository --prisma`)
  generates a Prisma-backed repository using `db<PrismaClient>()` plus a
  `.prisma` model block to paste into schema.prisma, and wires the Prisma
  repository in the generated plugin — closing the loop to real persistence
  (incl. database-per-tenant). The default stays in-memory.

### Patch Changes

- @basaltkit/cli@0.3.0

## 0.2.0

### Minor Changes

- `basalt make:resource` now auto-wires the generated resource into `src/app.ts`: it adds the plugin + routes imports, registers the plugin in the `plugins` array, and spreads the routes into `fastifyPlugin({ routes: [...] })`. The wiring is idempotent (re-running never duplicates) and best-effort — if `app.ts` is missing or does not match the expected shape, nothing is changed and manual instructions are printed. Pass `--no-register` to opt out. New exported `registerResourceInApp()` / `AppRegistration`.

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
  - @basaltkit/cli@0.1.0
