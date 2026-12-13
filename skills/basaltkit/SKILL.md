---
name: basaltkit
description: Build, change, debug, test and review applications built on the BasaltKit (Basalt) Node.js framework — @basaltkit/* packages, create-basalt apps, `basalt` CLI. Use when a project depends on @basaltkit/*, when the user mentions Basalt/BasaltKit, or when working on plugins, DI tokens, ctx(), route() with Zod, meta.auth/meta.can guards, tenancy, prismaPlugin/db(), audit, outbox, queues or createTestApp.
license: MIT
compatibility: opencode, claude-code (Agent Skills format). Requires Node >= 22 and an app that depends on @basaltkit/* packages.
metadata:
  validated-against: "@basaltkit/core 1.7, http/fastify 3.2, logger 1.4, generator 1.9, auth 5.3, permissions 5.2, tenancy 4.5, prisma 4.4, events 1.4, audit 3.3, queue 3.0, testing 3.0, create-basalt 1.18 (2026-12-13)"
---

# BasaltKit

Basalt is a modular TypeScript backend framework: a plugin lifecycle, a
decorator-free DI container, an AsyncLocalStorage request context, and opt-in
packages (auth, permissions, tenancy, prisma, audit, events/outbox, queues,
storage, notifications…). Routes are defined once with `route()` and run on
Fastify, Express or Hono.

**You are expected to work like a maintainer of this framework, not like
someone who skimmed its docs.** That means: verify every API against the
installed code before using it, prefer the framework's own mechanism over a
hand-rolled one, and never weaken a fail-closed default to make something pass.

## Step 0 — always, before writing code

1. **Find the installed versions** — `pnpm basalt info` (or
   `pnpm list @basaltkit/<pkg> --depth=0`). Never assume
   the latest release; the app may be several majors behind.
2. **Read the real exports** of each package you touch:
   `node_modules/@basaltkit/<pkg>/dist/index.d.ts` (and the `.d.ts` it
   re-exports). The package README in `node_modules/@basaltkit/<pkg>/README.md`
   matches that version. If an API in these references is not in the `.d.ts`,
   it does not exist in this app — stop and adapt.
3. **Read the app's composition root** — `src/app.ts` (plugin list),
   `src/env.ts`, `src/db.ts`, `bin/basalt.ts`, an existing `src/modules/*`
   module and its test. Copy the app's established patterns.
4. **Decide the architecture questions** in
   [references/architecture.md](references/architecture.md) *before* adding
   tenancy, queues, outbox or extra packages. Do not add complexity the app
   does not need.

Full procedure and the known doc↔code divergences:
[references/verify-installed-api.md](references/verify-installed-api.md).

## Hard rules

1. Consult existing APIs first; use the native mechanism (plugin, token,
   guard, store, generator) before writing your own.
2. Never invent methods, options, meta keys, decorators or tokens. Confirm
   imports/exports in the installed `.d.ts`.
3. Plugins go in `createApp({ plugins: [...] })`. There is **no** `app.use()`;
   the container has `get()`, **not** `resolve()`; `ctx().logger` does **not**
   exist (use `container.get(LOGGER)`). Docs sometimes use these as shorthand.
4. `register` = bindings and metadata only (no I/O, no resolving other
   plugins' services). `boot` = connect/subscribe. `shutdown` = close.
5. Never resolve a `scoped` token from a `singleton` factory
   (`DI_CAPTIVE_DEPENDENCY`). Resolve per use via `ctx().container`.
6. Never call `ctx()`, `tryCtx()` or `db()` at module scope.
7. Security is declared on the route (`meta.auth`, `meta.can`, `meta.tenant`…)
   and enforced by plugins. Never bypass a guard, never set
   `allowUnguardedMeta`, `onMissingTenant: 'bypass'`, `onRawInTenant: 'allow'`,
   `onMissingPolicy: 'rbac'` or `scope: null` just to make something work.
8. Tenant data: every read/write is scoped (`requireTenantId()` /
   `tenantScoped()` / the tenancy-extended `db`). Never
   `where: { tenantId: ctx().tenant?.id }` (undefined silently drops the filter).
9. Respect module boundaries: a module talks to another through its service
   token, events or the outbox — not by importing its repository or tables.
10. No new dependency without a reason the existing `@basaltkit/*` packages
    cannot cover. Keep packages on the app's major lines.
11. Every feature ships with tests (see [references/testing.md](references/testing.md)).
    Finish with `pnpm typecheck`, `pnpm test`, `pnpm build` (and
    `pnpm basalt ai:doctor` when `@basaltkit/ai` is installed) — all green.
12. When something fails, decide explicitly: **app bug** or **framework
    limitation** ([references/troubleshooting.md](references/troubleshooting.md)).
    Never patch `node_modules`/the framework to unblock an app; report the gap.

## Workflow for a feature

1. Step 0 above.
2. Scaffold with the generator when it fits: `pnpm basalt make:resource <Name>`
   (`--prisma`, `--sqlite`, `--public`, `--tenant=column|schema|database`) —
   it writes schema → repository → service → plugin → routes → test and wires
   `src/app.ts`. Then adapt. See [references/cli-generator.md](references/cli-generator.md).
3. Implement following the reference for the domain (table below).
4. Add/adjust tests; run typecheck, tests, build, `ai:doctor`.
5. Report what changed, what was verified, and any framework gap found.

## References — open only what the task needs

| Task | Read |
| --- | --- |
| Versions, verifying exports, doc↔code divergences, upgrades | [verify-installed-api.md](references/verify-installed-api.md) |
| Monolith vs services, single vs multi-tenant, module boundaries, app layout | [architecture.md](references/architecture.md) |
| `createApp`, plugins, DI tokens/lifetimes, `ctx()`, hooks, metadata, errors | [core.md](references/core.md) |
| `route()`, Zod validation, meta keys, errors, guards/enrichers, security/health/openapi | [http.md](references/http.md) |
| Authentication, `ctx().user`, permissions/Gate/policies, teams, API keys | [auth-permissions.md](references/auth-permissions.md) |
| Tenancy, resolvers, `meta.tenant`, `requireTenantId`, `tenancy.run`, isolation modes | [tenancy.md](references/tenancy.md) |
| `prismaPlugin`, `db()`, transactions, RLS, migrations, `-prisma` stores | [data-prisma.md](references/data-prisma.md) |
| Domain events, hooks vs events, outbox, queues/jobs, scheduler | [events-outbox-queues.md](references/events-outbox-queues.md) |
| Audit trail, transactional audit, integrity | [audit.md](references/audit.md) |
| Storage/S3, files, mailer, notifications | [storage-files-notifications.md](references/storage-files-notifications.md) |
| env, config, logger, metrics/health/tracing, deploy | [config-observability-deploy.md](references/config-observability-deploy.md) |
| `basalt` CLI, `make:*`, `prisma:sync`, `tenant:*`, `ai:doctor`, create-basalt commands | [cli-generator.md](references/cli-generator.md) |
| Tests: `createTestApp`, impersonation, fakes, real-DB integration | [testing.md](references/testing.md) |
| Error code → cause → fix; diagnosis method; framework vs app | [troubleshooting.md](references/troubleshooting.md) |
| Reviewing a Basalt change | [review-checklist.md](references/review-checklist.md) |

Validated, runnable examples (a complete business module with transaction +
audit + outbox + events + job + policy, a custom guard plugin, unit and
integration tests): [examples/README.md](examples/README.md).
They are **multi-tenant**. For a single-organisation app (no tenancy) follow
the single-tenant checklist in [architecture.md](references/architecture.md)
and the validated reference app
[tests/acceptance/university-academic/](tests/acceptance/university-academic/EVALUATION.md)
(modular monolith, RBAC roles, transactional deactivate with audit + outbox,
Postgres integration and concurrency tests).
