# @basaltkit/ai

## 1.9.3

### Patch Changes

- e1faa44: Project context reads `schema.prisma` through `@basaltkit/generator`'s `parsePrismaSchema()` instead of its own parser.
- Updated dependencies [e1faa44]
  - @basaltkit/generator@1.11.0

## 1.9.2

### Patch Changes

- 596da41: `ai:plan` knows `@basaltkit/scim` and `@basaltkit/signatures`, and that `@basaltkit/exports` now imports CSV/XLSX with column mapping, a dry run and an idempotent apply.

## 1.9.1

### Patch Changes

- 2d9f690: `ai:doctor` knows the new `PushSubscription` model of `@basaltkit/notifications-prisma` (keyed by recipient, untenanted by design) and does not flag it as a model missing `tenantId`.

## 1.9.0

### Minor Changes

- be3f484: `ai:doctor` drops two false positives found by the BasaltKit skill acceptance test.
  
  - `prisma-lazy-boot` no longer fires when `src/app.ts` registers `prismaPlugin({ assertMigrated })` (`true` or an options object): the plugin queries the database during `boot()`, so an unreachable or unmigrated database already fails the start. Its fix now names that option instead of `container.get(PRISMA)`, a token that does not exist. New `AppFileInfo.dbCheckedAtBoot`.
  - `fastify-logger-off` is retired, with its `ai:fix` entry: since `@basaltkit/fastify` 1.9 the adapter reports failed requests even with Fastify's logger off (console), and from 3.2 with logger 1.4 they go to the app's `LOGGER` with `requestId`. Its premise ("500s stay silent") no longer holds on any supported version. `insecure-app-secret` is now the only auto-fixable rule.

## 1.8.0

### Minor Changes

- b0ad646: Never `prisma db push` (BK-U04): an app that boots with `assertMigrated` refuses a database without migration history. `basalt prisma:sync` now suggests `prisma migrate dev` (with each plane's `--config` when it has one), `--migrate` uses that config too, and `--push` is refused. `basalt ai:make --migrate` / `--yes` and the MCP `basalt_make { migrate: true }` run `prisma migrate dev --name add_<models>` + `prisma generate` instead of `db push`. New export `runPrismaMigrate(baseDir, name)`; `runPrismaPush` is deprecated and now does the same.

### Patch Changes

- Updated dependencies [12e1a6b]
  - @basaltkit/cli@1.11.0

## 1.7.0

### Minor Changes

- 54da745: Composite foreign keys for tenant-scoped models (#582).
  
  - **`@basaltkit/ai`:** new `ai:doctor` rule `tenant-fk-not-composite` (warning). It reports a relation between two tenant-scoped models whose foreign key leaves `tenantId` out. With such a key, the database accepts a link to another tenant's row, and an `include` then reads that row back, because the tenancy extension does not check a foreign-key scalar written in `data`. The fix is a composite key, `(tenantId, <fk>) → (tenantId, id)`. The schema parser now reads `@relation(fields, references)`, and each column exposes it as `PrismaColumn.relation` (new exported type `PrismaRelation`). `ai:make` adds `@@unique([tenantId, id])` to a tenant-scoped model it injects fields into.
  - **`@basaltkit/generator`:** `make:resource --prisma` in `column` tenant mode adds `@@unique([tenantId, id])` to the model, which is the target a composite foreign key references.
  - **`create-basalt`:** the scaffold's `Project` model gets the same unique pair when tenancy is on.
  
  Security guide (EN+PT): new "Composite foreign keys" section.

### Patch Changes

- 827184c: `tenant-fk-not-composite` is now an **error**, not a warning (#582): a foreign key between tenant-scoped models without `tenantId` is a cross-tenant read path, and the composite-key fix costs nothing at run time. `ai:doctor` fails until it is fixed.
- Updated dependencies [54da745]
  - @basaltkit/generator@1.8.0

## 1.6.4

### Patch Changes

- 08f1af8: `basalt help <command>` (or `basalt <command> --help`) prints a command's usage line, description and flags without running it. `CommandDefinition` gains optional `usage` (what follows the name: `'<id> [--force] [--yes]'`) and `flags` (`{ '--yes': 'Skip the confirmation' }`). The framework's commands — `routes`, `dev`, `upgrade`, `publish`, `tenant:*`, `queue:*`, `db:status`, `prisma:sync`, `ai:fix|plan|make`, `audit:verify`, `generate:docs`, `schedule:run`, `mail:preview` — move their usage out of the description into these fields, so `basalt list` shows one short line per command. New export: `renderCommandHelp`.
- Updated dependencies [cd77392]
- Updated dependencies [08f1af8]
  - @basaltkit/cli@1.10.0

## 1.6.3

### Patch Changes

- 00466e5: The repository `ai:make` generates for a tenant-scoped model no longer tells the client to "send the x-tenant-id header" when no tenant is resolved: an app that resolves tenants by subdomain (or domain, or route) ignores that header. The message now points at however `tenancyPlugin` resolves tenants in that app.

## 1.6.2

### Patch Changes

- fd32912: `ai:make` builds every resource a `make:resource` step names, even when the model left it out of `entities` — the common case when the Prisma models already exist, where ai:make used to stop with "Nothing to scaffold". The missing entity takes its fields from the existing model (scalars and enums; relations stay in the schema). The planner prompt now also requires each generator step's entity to be listed. `PrismaModel` gains `columns` (name, type, optional, list).

## 1.6.1

### Patch Changes

- 6fc85c3: The `ai:plan` package catalog now carries each package's wiring as its README shows it — plugin options, the Prisma store variant and the DI token — so plans name the real API instead of guessing it (e.g. `mailerPlugin({ driver, from })` and `container.get(MAILER)`, not `app.register(mailerPlugin, { provider: 'smtp' })`). A test fails if an example calls a function the monorepo does not export.
- 8b66351: `ai:make` no longer asks for confirmation and then fails with "the plan has no entity to generate" when the plan has nothing to scaffold (e.g. wiring an installed package): it stops before the prompt with "Nothing to scaffold" (exit 0), and `ai:plan` no longer suggests `ai:make` for such a plan.

## 1.6.0

### Minor Changes

- d11e91c: `ai:plan` / `ai:make` plan with the ecosystem first: the Architect prompt carries a catalog of the official packages and the project's installed ones, so a capability a package covers (comments, files, notifications, teams, billing…) becomes a new `package` step instead of a generated model. `ai:make` lists package steps first in its follow-ups and stops cleanly when a plan only reuses packages. Also fixes the stale "arrives in the next phase" messages.

## 1.5.0

### Minor Changes

- 5e09842: `ai:doctor` gains six rules:
  
  - `schema-not-migrated` (error): a model no migration creates — a table that exists only through `db push` is missing after `prisma migrate deploy`.
  - `framework-schema-drift` (warning): a framework model lacks columns of the installed `-prisma` package's reference schema (MySQL apps are compared with `schema.mysql.prisma`); fix with `basalt prisma:sync`.
  - `plugin-default-memory-store` (warning): the app has a database but `commentsPlugin`, `activityPlugin`, `auditPlugin`, `filesPlugin`, `notificationsPlugin`, `teamsPlugin`, `webhooksPlugin` or `outboxPlugin` is called without its store, so it keeps the data in memory.
  - `context-at-module-scope` (error): a top-level `const` in `src/` calls `ctx()`, `tryCtx()` or `db()` (aliases followed) — it runs at import time, outside any request.
  - `detached-hook-bus` (warning): `new HookBus()` in `src/`, a bus the app's events never reach.
  - `zod-v3-import` (warning): imports from `zod/v3`, whose schemas the route pipeline's Zod 4 OpenAPI/MCP conversion cannot read.
  
  `ProjectContext` carries what they read: `migrations`, `frameworkSchemas`, `sourceHints` and `app.defaultMemoryStores`. `memoryReader().exists()` now answers true for a folder that holds files, as the disk reader does.

### Patch Changes

- e4f1666: `ai:doctor`: `tenant-scoping-missing` no longer flags the framework's own models. The `-prisma` packages ship `AuthUser`, `AuthSession`, the other `Auth*` tables, `Perm*`, the notifications and subscriptions tables without a `tenantId` by design (identity is central; membership is checked by `tenantMembershipPlugin`), and the rule told apps to add one — a column the stores never read or write. They are matched by model name and `@@map` table, so an app's own `Payment` or `Subscription` is still checked. The schema parser also skips `//` comments, so a `}` inside one no longer ends the model early and hides the fields after it.

## 1.4.1

### Patch Changes

- 9f2feaa: The Prisma CLI is always the project's own: `npx --no -- prisma …`, never a download.
  
  `migrateTenants`/`prismaMigrator`, `db:status`, `prisma:sync --migrate|--push` and `ai:make --migrate` ran `npx prisma …`. In a project (or a CI image) without a local `prisma`, npx installed whatever npm calls `latest`, and since October 2026 that is the Prisma 8 release candidate, whose CLI has no `migrate deploy`, `migrate status` or `db push`. npx now refuses instead ("npx canceled due to missing packages"), so a missing CLI is a clear error rather than a different Prisma. `--` keeps Prisma's flags away from npx's own option parser. Nothing changes for a project that has `prisma` installed.

## 1.4.0

### Minor Changes

- e462501: `basalt ai doctor` gains the `platform-route-accepts-tenant` rule (BK-043): it scans `src/**` for route `meta` literals that pair `tenant: false` with a `can: 'platform:…'` permission and warns, naming file and line, that the route still runs on tenant hosts — declare `tenant: 'never'` instead. `ProjectReader` gets an optional `list(dir)` method (implemented by `nodeReader` and `memoryReader`); readers without it skip the scan.

### Patch Changes

- Updated dependencies [0353877]
- Updated dependencies [f9c5886]
- Updated dependencies [e6a775c]
  - @basaltkit/cli@1.4.0
  - @basaltkit/generator@1.6.0

## 1.3.0

### Minor Changes

- fb85c40: Security (scaffold & dev tooling hardening):
  
  - `create-basalt`: with tenancy + auth (the default), new apps now depend on `@basaltkit/teams` and register `teamsPlugin()` + `tenantMembershipPlugin()`, so an authenticated user can no longer act on a tenant they do not belong to by changing `x-tenant-id`/`Host` (a dev-only seed adds registrants to the `demo` tenant). The `securityPlugin` global per-IP rate limit is now enabled, not commented out. `pnpm dev` runs a new `src/dev.ts` that opts into `NODE_ENV=development`; `pnpm start` does not, and the app's `NODE_ENV` now defaults to `production`. `@basaltkit/*` dependency ranges are generated from each package's current release line instead of a frozen `^1.0.0`. A `.dockerignore` is scaffolded.
  - `@basaltkit/env`: `secret()` applies `devDefault`, and accepts placeholder-looking values, only when `NODE_ENV` is explicitly `development` or `test`. An unset `NODE_ENV` (or any other value) now counts as production, so a deploy that forgets `NODE_ENV` can no longer boot on the public dev default. Set `NODE_ENV=development` locally (the scaffold's `pnpm dev` does this).
  - `@basaltkit/ai`: the `missing-tenant-membership` doctor rule now fires for tenancy + auth even when `@basaltkit/teams` is not installed (recommending installing it). Plans are validated before code generation: field and relation names must be plain identifiers, entity and audit-event names are restricted, and enum values are emitted as escaped string literals, so a crafted plan cannot inject code into generated sources (`assertSafePlan` / `UnsafePlanError`).
  - `@basaltkit/ai-mcp`: `basalt_make` validates the client-supplied plan against `ArchitecturePlanSchema` instead of casting it, and rejects invalid plans.
  - `@basaltkit/cli`: `basalt publish dockerfile` also writes a `.dockerignore`, so `COPY . .` can no longer bake `.env` or private keys into image layers.

### Patch Changes

- fb85c40: Security: `basalt make:resource` (and `make:routes`/`make:repository`/`make:test`) now generates secure-by-default code. Previously the generated CRUD was anonymous and shared across tenants, and `make:resource` auto-wired it into `src/app.ts`.
  
  - Every generated route requires an authenticated user (`meta.auth`, applied to the whole exported routes array). `--public` (alias `--no-auth`) is the explicit opt-out for a deliberately public resource; a single route can opt out with `meta: { auth: false }`.
  - When the project depends on `@basaltkit/tenancy` (or with `--tenant`), the resource is tenant-owned: the repository scopes every read and write with `requireTenantId()` (no tenant → `TENANT_REQUIRED`, 400), Prisma by-id writes use `updateMany`/`deleteMany` so another tenant's row is "not found", and the Prisma model gets an indexed `tenantId` column. `--no-tenant` turns it off.
  - The generated test authenticates (`actingAs`), asserts anonymous callers get 401 and, when tenant-owned, asserts cross-tenant isolation.
  - A security note is printed after generation.
  - `@basaltkit/ai`: `basalt ai make` / `basalt_make` inherit authenticated routes, and tenant-scoped entities with an in-memory repository now get the tenant-owned repository.
- Updated dependencies [fb85c40]
- Updated dependencies [fb85c40]
  - @basaltkit/cli@1.2.5
  - @basaltkit/generator@1.4.0

## 1.2.0

### Minor Changes

- d5ca076: **Zod 3 is no longer supported.** These packages now require zod 4.
  
  The peer range was `^3.24.0 || ^4.0.0`. It is now `^4.0.0`, which is a breaking
  change for any application still on zod 3: the install will refuse the peer
  rather than fail somewhere subtle at runtime, which is the point of declaring it.
  
  The move itself was overdue — the repository has been testing against zod 4 only
  for some time, through a workspace override, so the second half of that range was
  a claim nobody was checking. Supporting a major version you never run is worse
  than not supporting it: it holds back the API surface (a schema written against
  zod 4's `z.iso.datetime()` cannot be expressed in 3) while promising a
  compatibility that would break on first contact.
  
  **Upgrading.** Most applications need only `pnpm add zod@^4`. Zod's own 3-to-4
  migration guide covers the API changes; the ones that touch Basalt users most are
  `z.string().datetime()` becoming `z.iso.datetime()`, and error customisation
  moving from `message`/`invalid_type_error` to a single `error` parameter.
  
  The peer asks for `^4.0.0` and not the version this repo happens to test —
  requiring the newest 4.x would force every consumer to move in step with us for
  no reason. `@basaltkit/ai` takes zod as a direct dependency rather than a peer,
  so its range narrowing is not breaking for anyone.
  
  **The zod 3 code goes with it.** `@basaltkit/http` carried a hand-rolled
  `switch` over `_def.typeName` — 75 lines reimplementing what zod 4's
  `z.toJSONSchema` does natively — reachable only when the native converter was
  absent, which now never happens. `@basaltkit/mcp` normalised two shapes of
  `_def` for every introspection. Both are gone, along with the coverage test
  that existed solely to drive the dead path by mocking zod's converter away.
  
  `create-app` also scaffolded UI applications pinned to `zod@^3.24.0`. A project
  generated after this change would have failed its own install against the new
  peer; it now scaffolds `^4.0.0`.

### Patch Changes

- Updated dependencies [36ab1a1]
  - @basaltkit/generator@1.3.0

## 1.1.3

### Patch Changes

- 4586ff4: Detect the per-backend queue plugins (`bullmqQueuePlugin`,
  `rabbitmqQueuePlugin`, `sqsQueuePlugin`, `kafkaQueuePlugin`) as evidence of the
  `queue` capability.
  
  Stack detection prefers the plugins actually wired in `app.ts`, and matched only
  the core `queuePlugin` — so from now on it would have reported "no queue" for
  every app that picked a real backend.

## 1.1.2

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/cli@1.2.3
  - @basaltkit/generator@1.2.2

## 1.1.1

### Patch Changes

- 59cf29c: Read `--no-register` / `--no-migrate` through the CLI's new flag negation.
  
  `@basaltkit/cli`'s `parseArgv` now parses a bare `--no-<name>` as `<name>: false`. These commands checked the literal `flags['no-register']` / `flags['no-migrate']` key, which that change would have made permanently absent — silently re-enabling the very behavior the flag suppresses. Both now check the negated form, and still accept the legacy literal key for programmatic callers.
- Updated dependencies [59cf29c]
- Updated dependencies [59cf29c]
  - @basaltkit/cli@1.2.2
  - @basaltkit/generator@1.2.1

## 1.1.0

### Minor Changes

- 552cbe8: AI MCP bridge — M2 (provider workflows), RFC 0001 §E / §D.1(2).
  
  - **`@basaltkit/ai`** threads streaming, progress and cancellation through the workflow engine:
    - `GenerateOptions` gains `signal?: AbortSignal`, forwarded into each provider's fetch (Anthropic/Ollama/OpenAI-compatible) and honoured by `fetchWithRetry` (a cancelled request fails immediately, never retried).
    - `createPlan` and `reviewImplementation` (and `runMake`, for consistency) accept `{ signal?, onProgress? }`. With `onProgress`, generation streams via `provider.stream` and emits each fragment; without it, the one-shot `generate` path is unchanged. Cancellation is raced at the workflow layer so it's prompt even if a provider ignores the signal. New exports: `runGeneration`, `generateText`, `withAbort`, `throwIfAborted`, `abortError`, `isAbortError`, and the `WorkflowProgress` / `OnProgress` / `WorkflowRunOptions` types.
    - New `providerEnvFrom(env)` (the env-record form of `providerEnvFromProcess`).
    - New framework-free **`@basaltkit/ai/workflows`** subpath exposing `createProvider`, `providerEnvFrom(FromProcess)`, `createPlan`, `reviewImplementation` (+ types) **without** the `basalt ai` CLI wiring — so dev-only, out-of-process consumers use them without pulling `@basaltkit/core`/`http` into their graph.
  - **`@basaltkit/ai-mcp`** (debuts at 0.1.0) gains the two provider-backed tools: `basalt_plan` (natural language → `ArchitecturePlan`) and `basalt_review` (LLM critique → verdict). Both stream MCP `notifications/progress` and honour `notifications/cancelled` via the tool context's `signal`. Provider config is read from the client-supplied `env` and used only in-memory — never logged or persisted. Still boundary-clean: only `@basaltkit/ai` + `@basaltkit/mcp-core`.
- 552cbe8: AI MCP bridge — M1 (read-only), RFC 0001 §E.
  
  - **New `@basaltkit/ai-mcp`** (dev-only, debuts at 0.1.0): a Model Context Protocol server that exposes Basalt's AI developer workflows to MCP clients (Claude Desktop/Code) over stdio, via the `basalt-ai-mcp` bin. M1 is read-only — no AI provider, no file writes:
    - Tools: `basalt_analyze` (stack, data model, diagnostics) and `basalt_doctor` (diagnostics + in-memory auto-fix previews).
    - Resources: `basalt://project/{context,analysis,diagnostics}` and `basalt://knowledge/architecture`.
    - Depends only on `@basaltkit/ai` + `@basaltkit/mcp-core`; it never pulls the framework runtime (`@basaltkit/core`/`http`) or the runtime `@basaltkit/mcp` into its graph (enforced by a boundary test).
  - **`@basaltkit/ai`** gains a framework-free `@basaltkit/ai/analysis` subpath that re-exports the read-only surface (`detectProject`, `analyze`, `runDoctor`, `planFix`, `BASALT_KNOWLEDGE`, …) **without** the `basalt ai` CLI wiring. The main barrel re-exports `aiCommands`, which imports `@basaltkit/cli` → `@basaltkit/core`; the new subpath lets dev-only, out-of-process consumers use analyze/doctor without dragging the framework runtime into their dependency graph.
- 552cbe8: AI MCP bridge — M3 (safe make), RFC 0001 §E / §D.1(3).
  
  - **`@basaltkit/ai`** adds a safe-preview to `runMake`: a dry-run now stats every target and returns `MakeResult.preview.perFile[]` (`{ path, action: 'create' | 'overwrite', diff }`) with unified diffs, plus `preview.clashes`. The preview writes nothing; `prisma db push`/`migrate` stays strictly opt-in. New `FilePreview`/`MakePreview` types and a dependency-free unified-diff generator. `runMake` (and its make types) are now reachable from the framework-free `@basaltkit/ai/workflows` subpath.
  - **`@basaltkit/generator`** adds a framework-free **`@basaltkit/generator/resource`** subpath exposing `generateResource`/`writeGenerated`/`registerResourceInApp`/`names`/`FileExistsError` (+ types) **without** `generatorCommands` — which imports `@basaltkit/cli` (→ `@basaltkit/core`). `@basaltkit/ai`'s make engine now imports this subpath, so `runMake` no longer pulls the framework runtime, and dev-only consumers stay boundary-clean.
  - **`@basaltkit/ai-mcp`** (debuts at 0.1.0) gains the `basalt_make` tool with a safety layer (`src/safety.ts`): **preview is the default and writes nothing**; `mode:'apply'` is explicit and refuses to overwrite a clash unless `force:true`; `prisma db push` runs only when `migrate:true` (double-gated); all writes are **confined to the launch workspace** (rejects `../` traversal, absolute paths, and symlink escapes before any write); an `apply` is confirmed via MCP elicitation when the client supports it, with the explicit preview→apply two-call flow as the floor. Plan↔make correlation is stateless — the client carries the full `ArchitecturePlan`. Progress via `ctx.progress`, cancellation via `ctx.signal`.
- 552cbe8: MCP foundations (RFC 0001 M0): extract a zero-dependency `@basaltkit/mcp-core` and grow the AI data contracts.
  
  - **New `@basaltkit/mcp-core`** (zero runtime dependencies): the JSON-RPC 2.0 + MCP wire protocol, a transport-neutral `McpServer` that dispatches over function-shaped tools/resources/prompts (with `AbortSignal` cancellation and progress plumbing), and a stdio transport. This is the shared wire that lets the runtime MCP surface and the forthcoming dev-only AI bridge reuse one protocol implementation without dragging the framework runtime into a developer's toolchain.
  - **`@basaltkit/mcp`** now builds its route-tools on top of `@basaltkit/mcp-core`. Public API and behaviour are unchanged (patch); the wire dispatch is delegated to the shared core.
  - **`@basaltkit/ai`** exports runtime `zod` schemas and a `toJsonSchema()` for its public data contracts (`ArchitecturePlan`, `MakeResult`, `AnalysisReport`, `ProjectContext`, `AgentReview`) — also available at the `@basaltkit/ai/schema` subpath. `parsePlan`/`parseReview` now validate their coerced output against these schemas, and `ArchitecturePlan`/`MakeResult` carry a `schemaVersion` for cross-process round-trips. Adds `zod` as a dependency of this dev-only package.

### Patch Changes

- Updated dependencies [552cbe8]
  - @basaltkit/generator@1.2.0

## 0.11.0

### Minor Changes

- 9f606fa: Security P2 — institutionalize:

  - **`@basaltkit/tenancy` (fix):** `normalizeDomain` now strips _all_ trailing dots,
    not just one — `example.com..` normalized to `example.com.` (non-idempotent),
    which could sidestep the custom-domain dedup/lookup. Found by a new property/fuzz
    test. Now idempotent and canonical for every input.
  - **`@basaltkit/ai`:** new `ai:doctor` security rule **`in-memory-security-store`** —
    warns when WebAuthn passkeys/challenges, roles & permissions, or verified custom
    domains are kept in an in-memory store (lost on restart, not shared across
    instances → lockouts or authorization drift in production).

  Also adds parser property/fuzz tests (SSE encoder injection-resistance, domain
  normalization totality/idempotence, TOTP roundtrip) that run in CI on every change.

## 0.10.0

### Minor Changes

- Add two `ai:doctor` security rules — `missing-tenant-membership` (error) and `missing-security-plugin` (warning) — as a continuous custodian for the tenant-isolation invariants.

## 0.9.2

### Patch Changes

- **A tenant-scoped repository now returns a clear 400 when there is no tenant in context**, instead of a generic 500. The generated `currentTenantId()` throws `HttpError(400, TENANT_REQUIRED, "send the x-tenant-id header …")` — a missing/unresolved tenant is a client error, and the old silent 500 hid the real cause.

## 0.9.1

### Patch Changes

- **ai:make now offers to run `prisma db push` right after generating.** The most-forgotten step: without it the Prisma client has no delegate for the new model, so every route 500s (list + create). ai:make now prompts to run db push immediately (skip with `--no-migrate`, auto-run with `--migrate` or `--yes`). After it runs, restart the dev server to load the regenerated client.

## 0.9.0

### Minor Changes

- **Enum field support (Fase 12).** A plan field can now carry `enum: string[]` — it becomes a validated `z.enum([...])` in the Zod schema (entity + create), a `String` column in Prisma (no native enum block / migration churn), and the repository mapper narrows the row value to the union. The Architect prompt recognises a fixed set of values (e.g. "estado (pago/pendente)") and emits the enum instead of a free `z.string()`. Found via a live Review-agent suggestion.

## 0.8.1

### Patch Changes

- **Review agent scope fix.** The `--review` agent could raise a _blocking_ `fit`
  error when the request asked for something outside `ai:make`'s scope (e.g. "web
  interfaces"), even though the generated backend was correct — found in a live
  run. The rubric now states `ai:make` produces a backend resource vertical only;
  out-of-scope requests (web UI, frontend, jobs) are a `warning` at most, never an
  `error`. The `fit` dimension judges the backend against the request's data model.

## 0.8.0

### Minor Changes

- **OpenAPI enrichment (Fase 11, spec §14).** `ai:make` now adds a `summary` and
  `tags` to every generated route's `meta` (merging with the RBAC `can` guard) —
  `List clientes`, `Create a cliente`, `Get a cliente`, … tagged by the resource.
  Paired with `@basaltkit/http@1.1.0` (which renders summary/description/tags/
  operationId + human status descriptions), the generated OpenAPI is grouped by
  resource and readable instead of a flat, undescribed list. Requires
  `@basaltkit/http` ≥ 1.1.0 in the app for the metadata to surface.

## 0.7.0

### Minor Changes

- **Review agent (Fase 10, spec §19/§20).** `ai:make --review` runs an LLM pass
  over the _generated code_ (model, schema, routes, service, repository,
  permissions) plus the deterministic review, and returns a verdict with issues by
  dimension (tenancy, security, rbac, validation, audit, tests, fit). `approved` is
  **derived from the issues** — any error-severity issue blocks (and makes the
  command exit non-zero), warnings don't. Reuses the same provider as planning; a
  review error is reported but never fails the build. Read-only — it judges, it
  doesn't edit. `reviewImplementation` / `parseReview` are exported and
  provider-injectable for testing.

## 0.6.0

### Minor Changes

- **`ai:make` auto-merges models into `prisma/schema.prisma` (Fase 9).** The
  generator emits each model as a snippet and, until now, left "copy it into
  schema.prisma, run db push, restart" as a manual step — the biggest recurring
  friction. `ai:make` now appends the generated model block(s) to the schema
  (idempotent — skips models already present) and reports it. `--migrate` runs
  `npx prisma db push` afterward (creates the table(s) + regenerates the client);
  without it, the follow-up and review point at the command. The review's
  Migration item reflects the actual state (merged / pushed / failed).

## 0.5.0

### Minor Changes

- **`basalt ai:fix` (Fase 8) — closes the analyze → doctor → fix loop.** The doctor
  only printed advice; now `ai:fix <id>` (or `ai:fix` for every currently-firing
  auto-fixable rule) applies the change to the right file, with a line-level diff,
  a confirmation prompt, `--dry-run` and `--yes`. Auto-fixers ship for the safe,
  precise rules — `fastify-logger-off` (adds the Fastify logger option) and
  `insecure-app-secret` (drops the committed default, sets `min(32)`). Rules that
  need a judgement call (tenant scoping, durable stores) report "no auto-fix —
  apply manually".

## 0.4.0

### Minor Changes

- **Permission registration (Fase 7) — closes the RBAC loop.** F4 injected route
  `meta.can` guards but left granting the permissions as a manual to-do. `ai:make`
  now emits a `<kebab>.permissions.ts` per guarded resource: a
  `<NAME>_PERMISSIONS` constant (the exact `<plural>.<action>` strings the routes
  guard on) plus a `grant<Name>Permissions(store, role, scope?)` helper over
  `@basaltkit/permissions`. The review reflects it and the follow-up points at the
  helper, so registering RBAC is one call in the app's seed/setup.

## 0.3.0

### Minor Changes

- **Real Prisma relations (Fase 6).** A plan entity's `relations` are now
  generated as proper Prisma relations, not bare `String` FK columns. A belongs-to
  relation (`{ name, model }`) emits: the `<name>Id` FK column, a
  `<name> <Model> @relation(fields: [<name>Id], references: [id])` field, and — on
  the related model, when it's in the same plan — the inverse `<plural> <This>[]`
  field. The FK is also a validated field in the Zod schema and the repository
  mapper. Output verified with `prisma validate`.

  `PlanEntity.relations` is now `{ name, model }[]` (bare model-name strings are
  still accepted and normalized). Relations to a model outside the plan are
  surfaced as a follow-up to add the inverse field manually.

## 0.2.1

### Patch Changes

- **`DateTime` create/update fields now coerce to a `Date`** (`z.coerce.date()`)
  instead of a bare `z.string()`. A plain string let a non-ISO value like
  `"1990-05-01"` through to Prisma, which requires ISO-8601 and threw a 500. Now a
  date-only or ISO string is accepted (and coerced), while garbage is rejected
  with a 400 at the Zod layer. Output stays an ISO string (unchanged). Found while
  route-testing a generated module end to end.

## 0.2.0

### Minor Changes

- **`ai:make` generation quality — 5 fixes surfaced by validating real modules.**

  1. **Tenant-scoped repositories now scope `tenantId` explicitly** from the
     request context (`renderPrismaRepository`) instead of relying on a global
     `tenancyExtension`. Works on a raw Prisma client shared with non-tenant
     models (e.g. auth) — previously `create` threw _"Argument tenantId is
     missing"_ (a 500) on the first tenant-scoped model.
  2. **The repository mapper now maps every domain field** (with `DateTime →
ISO string`), not just id/name/timestamps — responses were dropping domain
     fields before.
  3. **Follow-up + review text says `npx prisma db push`** (or `prisma migrate
dev`), not `basalt prisma:sync` (which only merges `@basaltkit/*-prisma`
     package models and doesn't regenerate the client).
  4. **The generator's base `name` column is dropped** when the entity supplies
     its own fields and none is literally `name` (no more `name` + `nome`).
  5. **Permission guards use a per-entity namespace** (`names(entity).pluralKebab`)
     so each entity in a multi-entity plan is guarded by its own permission, not
     one shared prefix taken from `permissions[0]`.

  Relations are still generated as foreign-key `String` columns; a follow-up now
  says so and points at Prisma `@relation` for referential integrity.

## 0.1.0

### Minor Changes

- **Foundation release of the AI-native developer experience.**

  - **Provider abstraction** (`AIProvider`) — vendor-agnostic AI surface selected
    by `AI_PROVIDER`. Ships **Anthropic** (default) and **Ollama** (local, no key)
    providers over REST directly (no SDK), with an injectable `fetch` for testing.
    OpenAI/Google/OpenAI-compatible throw a clear "not yet implemented" error.
  - **Project context detection** (`detectProject`) — statically detects the wired
    stack (Fastify, Prisma, database, tenancy, auth, RBAC, subscriptions, payments,
    queue, search, audit, events, scheduler…), the Prisma data model with
    tenant-scoping, and key config signals. Reader is injectable for tests.
  - **`basalt ai:analyze`** — read-only analysis report (`✓ … detected`, data
    model, diagnostics summary).
  - **`basalt ai:doctor`** — read-only diagnostics engine with six built-in rules
    (insecure `APP_SECRET`, lazy Prisma boot, Fastify logger off, missing tenant
    scoping, in-memory sources, localhost Redis default). Exits non-zero on errors
    so CI can gate on it.
  - **`basalt ai:plan`** — natural language → structured `ArchitecturePlan`
    (read-only). The Architect prompt encodes Basalt's official APIs, so plans
    reuse `make:resource`, tenant scoping, RBAC permissions and audit events
    instead of inventing abstractions. Compact project context keeps prompts small
    and grounded.
  - **`basalt ai:make`** — execute a plan: scaffold each entity via the official
    `@basaltkit/generator`, inject the plan's domain fields into the Prisma model
    (+ `tenantId`/`@@index` when tenant-scoped) and the Zod schema, **auto-wire RBAC
    permission guards** (route `meta.can`) and **audit recording** (`AUDIT.record()`
    in the service, `AUDIT` injected via the plugin) when those plugins are enabled,
    write + wire into `src/app.ts`, then run a deterministic **review gate** (tenant
    isolation, validation/routes, tests, permissions, audit). Migration stays a
    manual follow-up (the generator emits a schema snippet). Safe by default:
    `--dry-run`, confirmation before writes, no destructive operations, optional
    `--verify` typecheck.
