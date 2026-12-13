# Acceptance test — university `academic` module

**Date:** 2026-12-13 · **Skill revision:** `main` @ 780e1c11 (PR #633), before the fixes
listed in §7 · **Framework:** create-basalt 1.17.1, core 1.6.0, fastify 3.1.0,
auth 5.3.0, permissions 5.2.0, prisma 4.4.0, events 1.4.0, audit 3.3.0, Prisma 7.10.

## Method

A coding agent with no prior context received the scenario (one university,
one installation, one PostgreSQL database and schema, modular monolith, **no
multi-tenancy**) and the `academic` course module spec. It was allowed to read
only `skills/basaltkit/` and the app's own files / installed
`node_modules/@basaltkit/*` (`.d.ts`, `.js`, README) — no framework source, no
docs site, no web. It scaffolded the app with `create-basalt@latest`, built
the module, and recorded every place the skill misled it in
[`AGENT-NOTES.md`](AGENT-NOTES.md) **before** working around it.

The evaluator then re-ran everything independently (clean `tsbuildinfo`,
fresh shell), reviewed the transactional and concurrency code, grepped for
tenancy, and checked each reported skill problem against the framework
source. Only then were skill fixes made (§7).

## 1. Overall result

**Approved with reservations.** The module meets every acceptance criterion;
the reservations are about the skill, not the result: the skill had no
single-tenant example and contained six inaccurate or missing statements
that cost the agent time (none produced wrong code, because the skill's rule
"confirm in the `.d.ts`" caught them). All were fixed after this run.

| Criterion | Result |
| --- | --- |
| Typecheck | ✅ `tsc --noEmit` clean (tsbuildinfo deleted first) |
| Tests | ✅ 3 files, **36/36** (integration suite on real Postgres, not skipped) |
| Build | ✅ `tsc -p tsconfig.build.json` |
| App runs the operations | ✅ compiled server booted; curl: anon 401, staff create 403 / update 200 / deactivate 403, admin deactivate 200 then 409, unknown id 404, bad body 400, outbox relayed |
| PostgreSQL integration | ✅ separate test DB migrated by `tests/global-setup.ts` |
| Audit + outbox atomicity | ✅ rollback test (audit write fails → no state change, no outbox row, no event) |
| No tenancy introduced | ✅ no `tenancyPlugin`, no `requireTenant*`, no `x-tenant-id`, no `tenantId` on `Course`; only the framework-owned tables keep their nullable `tenantId` (always NULL) |
| APIs verified | ✅ every `@basaltkit/*` import exists in the installed `.d.ts` (§2) |
| No invented deps/mechanisms | ✅ only `@basaltkit/*` packages + Prisma/Zod already in the scaffold |

Mutation checks done by the agent and confirmed meaningful by review:
removing `events: []` from `auditPlugin` fails 2 tests (two audit rows per
action); making the deactivate `UPDATE` unconditional fails the 409 and the
concurrency tests.

## 2. BasaltKit APIs used and verified

| Package (installed) | APIs (every import grepped from `src/` and `tests/`) |
| --- | --- |
| core 1.6.0 | `createApp`, `definePlugin`, `createToken`, `ctx`, `runWithContext`, `BasaltError` (subclass with `readonly status`), `Container` (type) |
| fastify 3.1.0 | `fastifyPlugin({ routes, onError })`, `securityPlugin`, `route`, `FASTIFY` |
| auth 5.3.0 / auth-prisma 3.0.0 | `authPlugin`, `authRoutes`, `mfaRoutes`, `AUTH`, `prismaAuthStores` |
| permissions 5.2.0 / -prisma 3.2.0 | `permissionsPlugin({ store, roleCatalog })`, `GATE`/`Gate` (`assignRole`, `removeRole`, `can`), `GLOBAL_SCOPE`, `MemoryAccessStore` (unit tests), `prismaAccessStore` |
| prisma 4.4.0 | `prismaPlugin({ client, assertMigrated: true })`, `db()` |
| events 1.4.0 / events-prisma 1.3.0 | `eventsPlugin`, `defineEvent`, `EVENTS`/`EventBus` (`on`, `emit`), `outboxPlugin`, `OUTBOX`/`Outbox` (`enqueue(…, { tx })`, `relay`), `OutboxDispatch`, `OutboxEntry`, `prismaOutboxStore(prisma, { claim: true })` |
| audit 3.3.0 / audit-prisma 2.2.0 | `auditPlugin({ store, events: [] })`, `AUDIT` (`record(…, { tx })`, `trail`), `prismaAuditStore` |
| logger 1.3.0, env 3.1.1, config 1.1.2, cli 1.11.0 | `loggerPlugin`, `LOGGER`, `LOG_LEVELS`, `defineEnv`, `secret`, `configPlugin`, `commandsPlugin`, `CommandDefinition` |

## 3. Problems found in the skill

Each was confirmed in the framework source before being accepted.

| # | Skill text (before) | Reality | Impact |
| --- | --- | --- | --- |
| S1 | `examples/` described as running on "a fresh `create-basalt --prisma` app"; architecture.md names "a university" as the no-tenant case | every example is multi-tenant (`tenancyPlugin`, `requireTenantId`, `tenancy.run`, `x-tenant-id`, grants in scope `'demo'`); no statement of which scope holds grants without tenancy (`GLOBAL_SCOPE`) | biggest adaptation cost; highest risk of leaking `tenantId` into a non-tenant app |
| S2 | `pnpm basalt prisma:sync --yes` with no ordering | on a fresh DB it boots the app and `assertMigrated` refuses → migrate `init` first, then `prisma:sync`, then migrate again | one failed attempt (`scripts/validate.sh` already knew the order — the references did not) |
| S3 | `# common: --dir=<path>` | `--dir` is the **project root** (`baseDir`), not a module folder; the module folder is always named after the resource | nested `src/modules/academic/src/…`, separate `.prisma`, no wiring |
| S4 | core.md: "`BasaltError` (`code`, `message`, optional `status`, …)" | constructor is `(code, message, { details, cause })`; status is a `readonly status` field on a subclass, read by the HTTP pipeline | agent read compiled JS to be sure 409 would not become 500 |
| S5 | data-prisma.md: "Memory stores throw" (with `{ tx }`) | `Audit.record` throws, but `MemoryOutboxStore` **accepts and ignores** `tx` | an agent would expect a loud failure and get a silently non-transactional outbox |
| S6 | default `onError` "prints 500s" | it also prints every 4xx as `[basalt:http] request rejected` (warn); `httpErrorReporter` is exported by `@basaltkit/http`, not re-exported by `@basaltkit/fastify` | noisy console, unclear how to route to the logger |
| S7 | (missing) | unique violations (Prisma `P2002`) → 409 has no guidance; public auth routes are rate-limited 10/min per IP **per route** (`authRoutes({ rateLimit })`) — signing in a user per test breaks after 10; no guidance on a separate test database | rediscovered by trial |

What the skill got right and was decisive (confirmed by the agent's
mutations): `auditPlugin({ events: [] })` against double audit; events after
commit; conditional `updateMany` for state transitions; 409 (never 403) for
state conflicts; `roleCatalog` for code-defined roles; the rollback recipe
(spy on the container singleton); outbox `relay()`; `--no-tenancy` for the
scaffold.

## 4. Problems found in the framework

Reported here, not fixed (framework changes need an explicit order).

- **F1 `prisma:sync` cannot run before the first migration** — it boots the
  app, and `assertMigrated` refuses. It could be a pre-boot command, like
  `db:*`.
- **F2 scaffold README under `--no-tenancy`** still describes a
  "tenant-scoped client".
- **F3 HTTP rejections bypass the app logger by default**, and even when
  wired through `onError` the record carries no `requestId`.
- **F4 `BasaltError` has no typed `status`** — the HTTP mapping relies on an
  untyped property convention.
- **F5 framework tables keep a nullable `tenantId`** (`audit_entries`,
  `outbox`, `auth_api_keys`) in single-tenant apps; harmless (always NULL) but
  noise in the schema.
- **F6 `make:resource` cannot place a resource in a differently named
  module** (e.g. `Course` inside `academic`).

### Follow-up (2026-12-13, branch `fix/acceptance-framework-gaps`)

| # | Status | Fix (unreleased until the next version PR) |
| --- | --- | --- |
| F1 | fixed | create-basalt 1.18: `bin/basalt.ts` runs `prisma:sync` without booting the app; `update` patches an untouched 1.17 bin |
| F2 | fixed | create-basalt 1.18: the README says "application client" without tenancy |
| F3 | fixed | http/fastify/express/hono 3.2 + logger 1.4: reports go to the app `LOGGER` (`HTTP_LOG_SINK`) and carry `requestId`; `onError` still wins |
| F4 | fixed | core 1.7: `new BasaltError(code, msg, { status })`, `error.status?: number` |
| F5 | by design, documented | one schema per package serves both modes; NULL `tenantId`; adopting tenancy later needs no framework migration |
| F6 | fixed | generator 1.9: `make:* --module=<name>` |

This app is pinned to the versions it was built with and was not changed.

## 5. Problems found in the implementation

None blocking. Debatable choices, all documented by the agent:

- Pure RBAC (no resource policy) — correct for this matrix: no rule depends
  on the course itself.
- `code` immutable after creation; updating an inactive course → 409.
- Users without a role get 403 on reads (documented policy).
- The generated migration was split by hand into framework tables and the
  course table, and CHECK constraints were added by hand (Prisma cannot
  express them) — acceptable, but they must be preserved on future
  `db:migrate` runs.
- The default outbox `dispatch` only logs (no broker in scope).

## 6. Tests executed

`pnpm test` with env loaded → **3 files, 36 tests passed** (unit + Postgres
integration + scaffold smoke). Coverage of the 13 required scenarios:

| # | Scenario | Where |
| --- | --- | --- |
| 1 | valid create | integration: admin creates → 201, row + 1 audit |
| 2 | duplicate code | integration: 409 `COURSE_CODE_TAKEN` (P2002 mapped) |
| 3 | invalid data | unit (schemas) + integration 400 `HTTP_VALIDATION`; DB CHECKs |
| 4 | list / get | integration (+ 404 unknown id) |
| 5 | update | integration: staff and admin 200 |
| 6 | deactivate | integration: 200, then 409 `COURSE_ALREADY_INACTIVE` |
| 7 | unauthenticated | integration: 401 on every route |
| 8 | no permission | integration: no-role user 403 on every route |
| 9 | authorized per profile | integration: full admin/staff matrix |
| 10 | rollback | integration: audit `record` fails → state, outbox, event untouched |
| 11 | atomicity | integration: state + audit + outbox committed together |
| 12 | no duplicate audit | integration: exactly one entry per action |
| 13 | concurrency | integration: 8 concurrent creates same code → 1×201 + 7×409, 1 row; 8 concurrent deactivations → 1×200 + 7×409, 1 audit, 1 outbox, 1 event; update vs deactivate never half-applied |

## 7. Skill improvements (applied after documenting the above)

- **architecture.md** — "Single-tenant apps" checklist (no `tenancyPlugin`,
  `db = prisma`, grants in `GLOBAL_SCOPE`, no `tenantId`/`requireTenantId`,
  outbox without `tenantId`, framework tables keep a NULL `tenantId`) and a
  pointer to this project as the single-tenant reference implementation.
  SKILL.md links it. (S1)
- **data-prisma.md / cli-generator.md** — new-app order: migrate `init` →
  `prisma:sync --yes` → migrate; `P2002` → 409 recipe; memory outbox ignores
  `tx`. (S2, S5, S7)
- **cli-generator.md** — `--dir` is the project root; module folder = resource
  name. (S3)
- **core.md** — domain error with HTTP status example (`readonly status`). (S4)
- **http.md / troubleshooting.md** — default reporter prints 4xx too;
  `httpErrorReporter` lives in `@basaltkit/http`. (S6)
- **testing.md** — auth rate limit in integration tests, separate test DB. (S7)

## Re-running

See [README.md](README.md). Needs PostgreSQL; set
`UNIVERSITY_ACADEMIC_DATABASE_URL` and `UNIVERSITY_ACADEMIC_TEST_DATABASE_URL`
in `.env` (copy `.env.example`), then `pnpm install`,
`pnpm db:migrate`, `set -a; . ./.env; set +a; pnpm test`.
