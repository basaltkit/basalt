# AGENT-NOTES — acceptance test of the `basaltkit` agent skill

Built by a coding agent that had only the skill
(`skills/basaltkit/`: SKILL.md, references/, examples/) plus what is installed
in this app (`node_modules/@basaltkit/*/dist/*.d.ts`, `*.js`, README). The
agent did not read framework source, the docs site or the web.

Scaffold: `pnpm dlx create-basalt@latest university-academic --prisma --no-tenancy --install --git --pm=pnpm -y`.
The flags follow references/architecture.md: "No tenants (… a university …):
… scaffold with `create-basalt --no-tenancy`", and `--prisma` follows
data-prisma.md.

Final state: `pnpm typecheck` passes, `pnpm test` passes 36/36 (3 files), and
`pnpm build` passes. A real `pnpm start` boot followed by a curl smoke test
also passed: register, `academic:assign-role`, login, then
create/update/deactivate with 201/200/403/409 as expected, and the outbox entry
was dispatched by the relay.

---

## (a) BasaltKit APIs and options used, with installed version and where they were verified

| API / option | Package@version | Verified in |
| --- | --- | --- |
| `createApp({ plugins })`, `definePlugin({ name, dependsOn, register, boot })`, `createToken`, `ctx()`, `Container`, `runWithContext` (unit tests) | @basaltkit/core 1.6.0 | `core/dist/index.d.ts`, `core/dist/context.d.ts` |
| `BasaltError(code, message, { details })` subclassed with `readonly status = 404/409` | core 1.6.0 / http 3.1.0 | `core/dist/errors.d.ts` (the constructor has no status). The status mapping was confirmed in http `dist/pipeline.js` `toErrorResponse` (`error instanceof BasaltError` → `error.status`) |
| `route({ method, url, params, query, body, response, meta, handler })`, `fastifyPlugin({ routes, onError })`, `FASTIFY`, `securityPlugin` (scaffold) | @basaltkit/fastify 3.1.0 (re-exports @basaltkit/http 3.1.0) | `fastify/dist/index.d.ts`, `fastify/dist/adapter.d.ts` (`onError?: HttpErrorReporter`), http `dist/error-report.d.ts` (`HttpErrorReport` fields) |
| `meta.auth: true` → 401 `AUTH_REQUIRED`; `meta.can: 'courses:…'` → 403 `PERMISSION_DENIED` | auth 5.3.0, permissions 5.2.0 | observed via `pnpm basalt routes` and in integration tests |
| `authPlugin`, `authRoutes()`, `mfaRoutes()` (scaffold), `AUTH` token, `Auth.users.findByEmail` | @basaltkit/auth 5.3.0 | `auth/dist/plugin.d.ts` (`AUTH`), `auth/dist/stores.d.ts` (`UserSource.findByEmail`), `auth/dist/routes.d.ts` (`DEFAULT_AUTH_RATE_LIMIT` 10/min) |
| `prismaAuthStores(prisma)` (scaffold) | @basaltkit/auth-prisma 3.0.0 | scaffold |
| `permissionsPlugin({ store, roleCatalog })`, `GATE`, `GLOBAL_SCOPE`, `Gate` (constructed directly in a unit test), `gate.assignRole/removeRole/can`, `MemoryAccessStore` (unit test) | @basaltkit/permissions 5.2.0 | `permissions/dist/index.d.ts`: `GateOptions.roleCatalog` ("valid in every scope"), `PermissionsPluginOptions`, `Gate` methods |
| `prismaAccessStore(prisma).store` | @basaltkit/permissions-prisma 3.2.0 | `permissions-prisma/dist/index.d.ts` |
| `auditPlugin({ store, events: [] })`, `AUDIT`, `Audit.record(event, payload, { tx })`, `Audit.trail({ event, limit })`, `AuditEntry.source` | @basaltkit/audit 3.3.0 | `audit/dist/index.d.ts` (`AuditPluginOptions.events`: "Default: everything. Pass [] to disable", `AuditRecordScope.tx`). The double-audit default was confirmed by a mutation test: removing `events: []` makes 2 tests fail with 2 entries |
| `prismaAuditStore(prisma).store` | @basaltkit/audit-prisma 2.2.0 | `audit-prisma/dist/index.d.ts` |
| `eventsPlugin()` (scaffold), `defineEvent(name, zodSchema)`, `EVENTS`, `EventBus.on/emit` | @basaltkit/events 1.4.0 | `events/dist/index.d.ts` |
| `outboxPlugin({ store, dispatch, intervalMs })`, `OUTBOX`, `Outbox.enqueue(event, payload, { tx })`, `Outbox.relay()`, `OutboxDispatch`, `OutboxEntry` | @basaltkit/events 1.4.0 | `events/dist/outbox.d.ts` |
| `prismaOutboxStore(prisma, { claim: true }).store` | @basaltkit/events-prisma 1.3.0 | `events-prisma/dist/index.d.ts` |
| `prismaPlugin({ client, assertMigrated: true })` (scaffold), `db<PrismaClient>()` | @basaltkit/prisma 4.4.0 | `prisma/dist/index.d.ts`. `db()` reads `tryCtx()?.db` (`dist/index.js`), which is what let the unit tests inject a fake client via `runWithContext({ db })` |
| `LOGGER` (pino `Logger`) | @basaltkit/logger 1.3.0 | `logger/dist/index.d.ts` |
| `CommandDefinition` (`name, description, usage, flags, handle({ container, io, args, flags })`), `commandsPlugin` via `buildApp({ commands })` in bin/basalt.ts | @basaltkit/cli 1.11.0 | `cli/dist/command.d.ts`, `cli/dist/plugin.js` |
| `basalt make:resource Course --prisma --no-tenant`, `basalt prisma:sync --yes`, `basalt routes`, `basalt db:status`, `basalt doctor`, `basalt info` | generator 1.8.0, prisma 4.4.0, create-basalt 1.17.1 | run in the app |
| Prisma: `Prisma.TransactionClient`, `Prisma.PrismaClientKnownRequestError` (`P2002`), interactive `$transaction` | prisma / @prisma/client 7.10.1 | `generated/prisma/index.d.ts` |

`@basaltkit/ai` is not installed by this scaffold, so `ai:doctor` was not run.
SKILL.md rule 11 makes it conditional ("when `@basaltkit/ai` is installed"),
so that is consistent.

---

## (b) Where the skill was wrong, ambiguous, missing or misleading

1. **`prisma:sync` needs a migrated database, and the skill does not say so.**
   data-prisma.md and cli-generator.md describe it as `pnpm basalt prisma:sync --yes`
   ("merges the models of every installed `@basaltkit/*-prisma` package").
   - *What happened:* on a fresh database it fails with "The app cannot start
     — the database is not migrated". `prisma:sync` is not one of
     `bin/basalt.ts`'s pre-boot commands, so it boots the app, and
     `assertMigrated` refuses to boot.
   - *Fix used:* run `pnpm db:migrate --name init` on the scaffold schema
     first, then `prisma:sync`, then migrate again.
   - *Impact:* one failed attempt. The skill should state this order for a
     new app.

2. **No single-tenant example; everything in `examples/` is multi-tenant.**
   examples/README.md says the files run on "a fresh `create-basalt --prisma`
   app".
   - *What happened:* `examples/src/app.ts` registers `tenancyPlugin`,
     `teamsPlugin`, `tenantMembershipPlugin` and a demo membership seed. The
     repository uses `requireTenantId()`, the outbox call passes `tenantId`,
     the job uses `tenancy.run`, and the integration test sends `x-tenant-id`
     and grants in scope `'demo'`. For the scenario this skill most
     explicitly names (architecture.md: "No tenants (… a university …)"),
     every example had to be translated by hand.
   - *What the skill does provide:* only scattered one-liners — "Single-tenant
     apps: `export const db = prisma`" and "Generic packages … work unscoped".
     It never says which scope grants live in without tenancy
     (`GLOBAL_SCOPE`; I inferred it from `GateOptions.scope` "falling back to
     GLOBAL_SCOPE" and `allowGlobalWrites` "Single-tenant apps … unaffected").
   - *Impact:* no bug, but it is the largest share of the adaptation work, and
     the place an agent is most likely to leak `tenantId`/`requireTenantId`
     into a non-tenant app.

3. **`make:resource --dir=<path>` is listed but its meaning isn't explained.**
   cli-generator.md lists `# common: --dir=<path> --force --no-register --soft-delete`.
   - *What happened:* `--dir` is the project root, not the module directory.
     `--dir=src/modules/academic` wrote `src/modules/academic/src/modules/course/*`
     and `src/modules/academic/tests/course.test.ts`, put the model in a
     separate `course.prisma` instead of appending it, and printed "Could not
     auto-wire src/app.ts (src/app.ts not found)".
   - *Fix used:* deleted the output, regenerated without `--dir`, and moved the
     files by hand.
   - *Related:* the skill also says `--prisma` gives a "model appended to
     schema.prisma". That holds only without `--dir`.
   - *Missing:* there is no way to name a module (`academic`) different from
     the resource (`Course`), and the skill doesn't say so.

4. **How to give a domain error an HTTP status is unclear.**
   - core.md says: "Every framework error extends `BasaltError` (`code`,
     `message`, optional `status`, `{ details }`) … Your own domain errors:
     `class X extends BasaltError` with a stable `UPPER_SNAKE` code, or throw
     `HttpError` at the boundary."
   - *Reality:* `BasaltError`'s constructor is
     `(code, message, { details, cause })`, with no status. You have to declare
     `readonly status = 409` on the subclass. I confirmed that the http
     pipeline reads `error.status` (`toErrorResponse` in `@basaltkit/http`
     `dist/pipeline.js`).
   - *Impact:* I had to read compiled JS to be sure 409 would not become a
     500. A one-line example in the skill would remove the doubt.

5. **"Memory stores throw" with `{ tx }` is only half true.**
   data-prisma.md says: "Only stores implementing `inTransaction` accept
   `{ tx }` (…). Memory stores throw."
   - *Reality:* `Audit.record` does throw a `TypeError` (`audit/dist/index.js`).
     `MemoryOutboxStore` instead accepts `tx` and silently ignores it
     (`events/dist/outbox.d.ts`: "a store without transactions (the in-memory
     one) ignores it"; `outbox.js`: "`options.tx` is accepted and ignored").
   - *Impact:* none here, since I used the Prisma store. But an agent that
     trusts the skill would expect a loud failure from a misconfigured outbox
     and get a silently non-transactional one.

6. **The default `onError` also prints 4xx, not just 500s.**
   http.md and troubleshooting.md say: "the adapters' default `onError` prints
   them [500s] to the console".
   - *Reality:* on a real boot every 401, 403 and 409 was printed as
     `[basalt:http] request rejected { … }` on stdout, unstructured and
     outside pino.
   - *Fix used:* the skill's advice (wire `onError` to your logger) is right,
     so I did that.
   - *Also missing:* the skill doesn't mention that `httpErrorReporter(sink)`
     exists in `@basaltkit/http` but is not re-exported by
     `@basaltkit/fastify`. I wrote a 5-line reporter instead of adding a
     dependency.

7. **Unique-constraint mapping (409 for a duplicate key) is not covered.**
   - *Gap:* neither data-prisma.md nor troubleshooting.md says how to turn
     Postgres/Prisma unique violations into a 409, although "duplicate → 409"
     is a standard requirement and races are only safe if the DB constraint
     is the arbiter.
   - *Fix used:* `Prisma.PrismaClientKnownRequestError` with code `P2002`,
     which works with Prisma 7 and `@prisma/adapter-pg`.
   - *What the skill does cover well:* the conditional-`updateMany` pattern
     for state transitions.

8. **The auth rate limit can bite integration tests, and the skill is silent.**
   - *Gap:* testing.md's real-auth recipe (register + login per user) never
     mentions that `authRoutes()` puts `meta.rateLimit` 10/min per IP on
     register and login (`DEFAULT_AUTH_RATE_LIMIT`), and all
     `inject()` calls share one IP.
   - *Impact here:* none, because I sign in 3 users once in `beforeAll`. A
     suite that calls `signIn()` per test, as `examples/tests/invoice.integration.test.ts`
     does, will get 429s after 10 users per file. The 120/min global limit
     from `securityPlugin` is also close for bigger suites.

9. **No guidance on pointing tests at a separate database.**
   - *Gap:* testing.md says to use fresh ids "because rows persist between
     runs" and to run against "a migrated Postgres". It doesn't suggest a
     dedicated test database or how to migrate one. The scaffold's
     `tests/app.test.ts` runs against the dev database.
   - *Fix used:* `vitest.config.ts` (`test.env`) plus `globalSetup` running
     `prisma migrate deploy`. That is my own pattern, not the skill's.

10. **Minor and accurate notes, recorded for completeness:**
    - `ctx().container as Container` matches the generated code.
    - The `HTTP_UNGUARDED_ROUTE_META` description is correct.
    - The note that guards run before validation was verified: a
      no-permission user with a garbage body gets 403. It is covered by a test.

**What helped most.** These skill guidance points were verified as correct and
were decisive:

- `auditPlugin({ events: [] })` when recording with `{ tx }`. Without it the
  "no duplicate audit" requirement fails; proven by mutation.
- "emit after commit"; a throwing listener turns a committed write into a 500.
- The conditional `updateMany` state transition. Mutating it to
  `where: { id }` fails the concurrency and 409 tests.
- "policies decide who; state preconditions are service 409s".
- Wiring `roleCatalog` from code.
- The rule that the Gate, not the store, writes role grants.
- The `vi.spyOn(container singleton)` rollback recipe.
- The skill's `outboxPlugin`/`prismaOutboxStore`/`OUTBOX.relay()` snippets.
- `--no-tenancy` / `--no-tenant` flags.
- `assertMigrated` / never `db push`.
- The Vitest `.env` note.

Every import the skill names for this scope existed in the installed `.d.ts`.

---

## (c) Real framework limitations (not skill problems)

1. **`prisma:sync` cannot run before the first migration.** It boots the app
   and `assertMigrated` refuses. Merging schema models needs no database, so
   it could join `make:*`/`db:status` in bin/basalt.ts's pre-boot list.
2. **The scaffold README contradicts `--no-tenancy`.** With `--no-tenancy` the
   generated README.md still advertises "logging with request/tenant context"
   and "tenant-scoped client". (I replaced the README.)
3. **The default HTTP error reporter writes 4xx rejections to the console, not
   to the app's `LOGGER`.** Every app has to wire `onError` itself, and the
   adapter does not re-export the helper `httpErrorReporter` from
   `@basaltkit/http`. Even when `onError` is wired to `LOGGER`, its log lines
   carry no `requestId`/`userId`. The reporter evidently runs outside the
   request's ALS context, unlike `LOGGER` calls made from handlers. That was
   observed on a real boot.
4. **`BasaltError` has no `status` constructor option.** Domain errors need a
   subclass field, and the type of `status` is not part of `BasaltError`'s
   public type (it is read untyped by the pipeline).
5. **Framework reference models carry `tenantId` columns in a single-tenant
   app.** `audit_entries`, `outbox` and `auth_api_keys` get nullable
   `tenantId` columns and indexes. That is harmless, but a "no tenant_id
   anywhere" audit of the schema flags them. These tables are framework-owned
   and the columns stay NULL.
6. **`make:resource` cannot place a resource inside a differently named
   module** (see b.3).

---

## (d) Non-idiomatic or doubtful parts of my implementation

- **No resource policy.** Authorization is pure RBAC (`meta.can: 'courses:x'`).
  The matrix has no row-level rule, so a policy would add nothing. If
  ownership rules appear (for example "staff may update only courses of their
  faculty"), add `definePolicy` and the array form `['courses:update', { permission, resource }]`.
- **The domain errors live in the service layer** (`BasaltError` + `status`),
  not `HttpError`. That is deliberate, to stay HTTP-agnostic, but it relies on
  the pipeline reading an untyped `status` field (c.4).
- **Updating an inactive course returns 409 `COURSE_INACTIVE`.** That is a
  product decision ("inactive courses are read-only, no reactivation yet").
  It could reasonably be allowed instead.
- **`code` is immutable after creation** (strict schema → 400). Another product
  decision, taken because other modules reference courses by code.
- **Create and update are audited too** (`academic.course.created/updated`,
  in-transaction), but only deactivation writes an outbox entry. That is
  enough for the scenario; other modules may later want
  `course.created` in the outbox as well.
- **The default outbox `dispatch` only logs.** There is no real consumer yet;
  `dispatchOutbox` is the injection point.
- **The `academic:assign-role` command is registered from `bin/basalt.ts`**
  (as the skill says), not contributed by the module plugin. That keeps the
  dev CLI surface out of the runtime app, but the composition root has to
  remember to add `...academicCommands()`.
- **Concurrency rests on Postgres row locking under READ COMMITTED**, with a
  conditional `UPDATE` plus a unique index. There is no explicit isolation
  level or retry. That is correct for these two invariants. The concurrent
  update-vs-deactivate race is accepted as "either order".
- **The migration was split by hand.** `prisma migrate dev --create-only`
  produced one migration with framework and academic tables. I split it into
  two directories and hand-added CHECK constraints. `prisma migrate status`
  shows it up to date and the shadow-DB check passed, but hand-editing
  generated SQL is a deliberate deviation.
- **Unit tests build `CourseService` with a fake Prisma client** through
  `runWithContext({ db })`. That depends on `db()` reading `ctx().db`, which
  is documented in the skill and the `.d.ts` but is still an implementation
  coupling.
- **The test database is selected through `vitest.config.ts`.** `test.env`
  overrides `UNIVERSITY_ACADEMIC_DATABASE_URL`, and `globalSetup` shells out
  to `pnpm exec prisma migrate deploy`.

---

## (e) Skill files used

- `SKILL.md`, the entry point, Step 0, hard rules and workflow; all of it was
  used.
- `references/architecture.md`, for single- vs multi-tenant and module
  boundaries; decisive.
- `references/verify-installed-api.md`, for version checks and known
  divergences.
- `references/cli-generator.md`: `make:resource`, `prisma:sync`, `routes`,
  CLI commands.
- `references/core.md`: plugins, DI, context, errors.
- `references/http.md`: `route()`, meta keys, errors, `onError`.
- `references/auth-permissions.md`: `authPlugin`, Gate, `roleCatalog`,
  `meta.can`.
- `references/data-prisma.md`: `db()`, transactions, migrations, stores.
- `references/audit.md`: `record(…, { tx })` and `events: []`.
- `references/events-outbox-queues.md`: events after commit, outbox.
- `references/testing.md`: real-auth integration pattern, rollback recipe.
- `references/troubleshooting.md`, `references/review-checklist.md`: used for
  a final self-review.
- `examples/README.md`, `examples/src/app.ts`, `examples/src/modules/invoice/*.ts`,
  `examples/prisma/invoice.prisma`, `examples/tests/invoice.integration.test.ts`.
- Not used, because they were not needed: `references/tenancy.md`,
  `references/storage-files-notifications.md`,
  `references/config-observability-deploy.md`,
  `examples/src/plugins/read-only-mode.plugin.ts`,
  `examples/tests/read-only-mode.test.ts`, `scripts/validate.sh`.
