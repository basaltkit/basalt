# Architecture decisions

Basalt supports several shapes. Pick the one the problem needs and say why;
do not add a capability just because a package exists.

## Responsibilities: framework vs application

| Framework owns | Application owns |
| --- | --- |
| Plugin lifecycle, DI, `ctx()` propagation | Its modules, services, repositories, domain rules |
| Route pipeline: context → enrichers → guards → validation → handler | Route definitions, schemas, which `meta` each route declares |
| Enforcement of declared security (`meta.auth`, `meta.can`, `meta.tenant`…) | Choosing the declarations; seeding roles/grants; row-level rules (policies) |
| Tenant resolution and propagation; fail-closed helpers | Scoping its own tables (`tenantId` column, schema-/db-per-tenant choice) |
| Stores for its own domains (`*-prisma`, `*-sqlite`) | Its Prisma schema/migrations (framework models merged with `basalt prisma:sync`) |
| Outbox relay, queue drivers, audit chain | What is enqueued/dispatched/audited and idempotent handlers |

If a fix seems to require changing framework behaviour, it is a framework gap:
document it (see troubleshooting.md) — do not monkey-patch.

## Modular monolith (default) vs microservices

- **Default: modular monolith** — one deployable, one `createApp`, modules in
  `src/modules/<name>/` each with `*.schema.ts`, `*.repository.ts`,
  `*.service.ts`, `*.plugin.ts`, `*.routes.ts` (+ `*.events.ts`,
  `*.jobs.ts`, `*.policy.ts` when needed) and `tests/<name>.test.ts`.
- **Boundaries inside the monolith**: another module is reached through its
  service token (`container.get(OTHER_SERVICE)`), domain events, or outbox
  entries. Never import another module's repository, Prisma model access or
  internal files. Shared kernel (types, ids) goes in `src/shared/`.
- **Separate processes of the same app** (API + worker): same `buildApp()`,
  different entrypoints — the worker registers the queue workers, the API only
  produces. Both register the same `jobs` list.
- **Microservices**: separate Basalt apps communicating over HTTP (`@basaltkit/sdk`
  clients), a broker (queue drivers: BullMQ, RabbitMQ, SQS, Kafka) or webhooks
  fed by the outbox. Only when the user asks for independent deployability —
  it multiplies auth, tenancy and data consistency work.

App layout (create-basalt): API at the repo root (`src/`, `tests/`,
`prisma/`, `bin/basalt.ts`), optional frontend in `web/`. `src/app.ts`
exports `buildApp(options)` (composition root, returns an unbooted app),
`src/server.ts` boots + listens, `src/dev.ts` loads `.env` for `pnpm dev`,
`src/env.ts` validates env, `src/db.ts` builds Prisma clients.

## Single-tenant vs multi-tenant

- **No tenants** (internal tool, one organisation, a university, an API):
  don't register `tenancyPlugin`, `teamsPlugin`, `tenantMembershipPlugin`. No
  `tenantId` columns. Generic packages (cache, storage, audit, files, search…)
  then work unscoped — that is by design ("a generic package never requires
  tenancy"). Generate with `make:resource X --no-tenant` (or scaffold with
  `create-basalt --no-tenancy`).
- **Multi-tenant**: `tenancyPlugin` + `tenantMembershipPlugin` (resolution is
  identification, never authorization). Everything tenant-aware (cache keys,
  storage paths, queue context, logs, audit chains) follows `ctx().tenant`.

Do not impose multi-tenancy because the scaffold defaulted to it — check what
the product needs.

### Single-tenant checklist

`examples/` is multi-tenant. For a single-organisation app translate it like
this (reference implementation, validated:
`tests/acceptance/university-academic/` — one university, modular monolith):

- Scaffold `create-basalt <name> --prisma --no-tenancy`; `src/db.ts` exports
  `db = prisma` (no `tenancyExtension`); `prismaPlugin({ client: db, assertMigrated: true })`.
- No `requireTenant*`, no `tenancy.run`, no `x-tenant-id`, no `meta.tenant`,
  no `tenantId` on your models. Jobs/schedules still get no `db` in context:
  use the client from `src/db.ts` (or pass it in) instead of `db()`.
- Permissions: every grant and role assignment lives in `GLOBAL_SCOPE` (the
  Gate's scope falls back to it without a tenant). Code-defined roles via
  `permissionsPlugin({ roleCatalog })`; assign with `gate.assignRole(userId, role)`.
- Outbox/audit calls omit `tenantId`; framework tables (`audit_entries`,
  `outbox`, `auth_api_keys`…) keep a nullable `tenantId` that stays NULL —
  by design (one schema per package for both modes; adopting tenancy later
  needs no framework migration). Leave it.
- The organisation itself (university, company) is a domain entity, never a
  tenant.

## Isolation modes (multi-tenant)

| Mode | How | Choose when |
| --- | --- | --- |
| Shared DB, `tenantId` column (default) | `prisma.$extends(tenancyExtension())` + `prismaPlugin({ client: db })` | Most SaaS; simplest ops |
| + Postgres RLS | `tenancyExtension({ rls: true })` + `rlsPolicySql` migration + `tenantTransaction` | Defence in depth / compliance |
| Schema per tenant | `prismaPlugin({ client: central, schemaPerTenant: { url, createClient: pgSchemaClient(...) } })` | Per-tenant restore/export, strong separation, one Postgres |
| Database per tenant | `prismaPlugin({ forTenant: (id) => client })` | Regulatory separation, very large tenants |

Generator: `--tenant=column|schema|database`. Schema-/database-per-tenant have
**no** `tenantId` column; the per-tenant client is the isolation.

## Two contexts: central plane vs tenant plane

A request runs in exactly one plane.

- **Central** (no tenant): the SaaS operator — tenant register, plans,
  billing, staff accounts. Routes `meta: { tenant: false }` (may still resolve
  one) or `meta: { tenant: 'never' }` (refuse on tenant hosts — use for
  `platform:*` operator consoles).
- **Tenant**: the customer's users and data. `meta: { tenant: true }` or
  `tenancyPlugin({ required: true })` with explicit central exceptions.
- Identities: central staff and tenant users are different populations; never
  one global user table holding both roles. Grants are scoped (`GLOBAL_SCOPE`
  vs the tenant id).
- Outside requests (jobs, CLI, scripts) there is no resolver: enter a tenant
  explicitly with `tenancy.run(id, fn)`.

## When to reach for which mechanism

| Need | Use | Not |
| --- | --- | --- |
| Share a service | DI token + plugin `register` | module-level singletons imported across modules |
| React to a framework moment (user registered, tenant created) | `hooks.on('auth:registered', …)` in a plugin | polling, wrapping framework services |
| Decouple modules in-process | domain events (`EventBus`) | direct calls across module internals |
| Must-not-lose side effect after a commit | outbox `enqueue(…, { tx })` + relay | `emit` after commit alone |
| Slow/retryable work | queue job (idempotent handler) | `setTimeout`, fire-and-forget promises |
| Periodic work | `@basaltkit/scheduler` | `setInterval` in `server.ts` |
| Who-did-what record | `@basaltkit/audit` (`record`, hooks capture) | ad-hoc log lines |
| Human-readable feed | `@basaltkit/activity` | the audit trail |
