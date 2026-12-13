# Troubleshooting

## Method (do this before changing code)

1. **Read the error code**, not just the message. Basalt errors carry a
   stable `code` (`res.json().error.code`, `error.code`). Look it up below.
2. **Find the implementation**: `grep -rn "'<CODE>'" node_modules/@basaltkit/*/dist`
   (in the monorepo: `packages/*/src`). Read the throw site and its
   condition.
3. **Read the tests** for that package/behaviour (monorepo
   `packages/<pkg>/tests`, or the README's failure-modes table) — they show
   the intended contract.
4. **Look for the native fix**: an option, a plugin you forgot to register, a
   hook, a store, the generator's pattern, `ai:doctor`'s suggestion.
5. **Apply the smallest change consistent with the framework.** Re-run the
   failing test first, then the suite.
6. **Classify**: app bug, misconfiguration, or framework limitation (below).

`pnpm basalt ai:doctor`, `pnpm basalt routes` (declared guards per route) and
`BASALT_DEBUG=1` (stack traces from `bin/basalt.ts`) are the first tools.

## Error code → cause → fix

| Code / symptom | Cause | Fix |
| --- | --- | --- |
| `HTTP_UNGUARDED_ROUTE_META` (boot) | route declares `auth`/`can`/`teamRole`/`scopes`/`subscribed`/`feature` but the enforcing plugin isn't registered | register `authPlugin`/`permissionsPlugin`/`teamsPlugin`/… (in tests: the plugin or a test guard that claims the key) |
| `HTTP_INVALID_ROUTE_META` (boot) | malformed `meta.can` resource requirement, or no policy decides its `resource:action`; invalid `responseHeaders` | register the policy in `permissionsPlugin({ policies })`, fix spelling |
| `DI_UNKNOWN_TOKEN` | `container.get` of an unbound token; plugin missing; edge plugin without an adapter; two copies of a package (different token symbols) | register the plugin; check `pnpm why @basaltkit/<pkg>` for duplicates |
| `DI_CAPTIVE_DEPENDENCY` (boot) | singleton factory resolved a scoped token | resolve at use time via `ctx().container` |
| `PLUGIN_DEPENDENCY` | `dependsOn` names a plugin not registered; duplicate plugin name (fake + real) | register it / remove the duplicate; check exact names |
| `CONFIG_INVALID` (`ConfigValidationError`) | plugin `configSchema` rejected `createApp({ config })` | fix the config slice it names |
| `ENV_INVALID` (import of env.ts) | missing/invalid env var | set it in `.env` (dev) / the environment; `secret()` needs a real value outside dev/test |
| `CONTEXT_UNAVAILABLE` (`ContextUnavailableError`) | `ctx()` outside request/job context (module scope, timers, scripts) | `tryCtx()`, or wrap in `runWithContext`/`tenancy.run`; move module-scope calls into functions |
| `DbUnavailableError` (`db()`) | no `ctx().db`: outside a request, job without `tenancy.run`, prismaPlugin not registered | `tenancy.run(id, …)`; register prismaPlugin; single-tenant: import the client |
| `PRISMA_TENANT_MISSING` | tenant-scoped query with no tenant (job/script; un-awaited query escaping `runWithContext`) | enter the tenant; `await` inside an `async` callback. Not `onMissingTenant: 'bypass'` |
| `PRISMA_RAW_IN_TENANT` | `$queryRaw`/`$executeRaw` inside a tenant context | model queries; or central code with a hand-written tenant predicate |
| `PRISMA_NOT_MIGRATED` / `DatabaseNotMigratedError` (boot) | `assertMigrated` found no/old migrations, wrong DB URL | `pnpm db:migrate` (dev) / `db:deploy` (prod); check which `*_DATABASE_URL` won |
| Prisma "no `xyz` model" from a `-prisma` store | framework models not in schema | `pnpm basalt prisma:sync --yes`, migrate, generate |
| `TENANT_REQUIRED` (400) | `requireTenantId()`/`tenantScoped()` with no tenant | send `x-tenant-id`/use the tenant host; tests `asTenant`; jobs `tenancy.run` |
| `TENANCY_NOT_RESOLVED` (404) | `required: true` / `meta.tenant: true` and no tenant resolved | resolver config, tenant exists and is serving, or mark the route `tenant: false` if central |
| `TEAM_NOT_A_MEMBER` (403) | `tenantMembershipPlugin`: user not a member of the resolved tenant | add the membership (`TEAMS.addMember`/invitations) |
| `AUTH_REQUIRED` (401) | anonymous on `meta.auth`/`meta.can` | send a token / `actingAs` in tests |
| `AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED` | bad/expired bearer | refresh; check the `APP_SECRET` matches the issuer |
| `PERMISSION_DENIED` (403) | no grant in current scope or global; policy returned non-true | check the **scope** (tenant vs `GLOBAL_SCOPE`), role assignment, policy logic; a state precondition inside a policy also yields 403 — move it to the service (409) |
| `PERMISSION_SCOPE_REQUIRED` | grant write outside a tenant with tenancy active | pass the scope explicitly |
| `PERMISSION_META_INVALID` (500) | `meta.can` shape unenforceable (`true`, number, `[]`) | use a string, array or `{ permission, resource }` |
| `PERMISSION_POLICY_MISSING` | `can(user, perm, resource)` with no policy for `resource:action` | register/fix the policy name; or stop passing the resource |
| `RESOURCE_NOT_FOUND` (404) | `meta.can` loader returned null | expected for unknown ids |
| `HTTP_VALIDATION` (400) | body/query/params failed Zod | client error; check `part` + `issues`; coerce query strings |
| `EVENT_INVALID` | emitted payload fails the event schema | fix the payload/schema |
| `JOB_INVALID` / `QUEUE_JOB_NOT_REGISTERED` / `QUEUE_UNKNOWN_JOB` | payload invalid / job not in `jobs` / producer-worker job lists differ | validate payload; register the same job instance everywhere |
| `QUEUE_INVALID_CONTEXT` / `QUEUE_BAD_SIGNATURE` | malformed tenant/user in envelope / signing key mismatch | same `validateTenantId` as tenancy; same `signingKey` everywhere |
| `STORAGE_TENANT_REQUIRED` | tenant-scoped disk with no tenant | enter the tenant; central disks declare `scope: null` |
| `MissingCacheScopeError` | cache used outside a tenant in a multi-tenant app | enter the tenant, or use an explicitly global cache scope |
| `Audit.trail() requires a tenant in context…` | unscoped audit read with tenancy active | pass `tenantId`, run inside the tenant, or (operators only) `systemTrail` |
| `AuditChainConflictError` (409) | concurrent writer on the same chain | retry the transaction |
| `TypeError` from `record({ tx })` / `enqueue({ tx })` | store without `inTransaction` (memory) | use the prisma/sqlite store |
| Listener/job "works alone, fails in suite" | process-global `time` not restored; shared DB rows | `afterEach(time.restore)`; fresh ids |
| request errors only on the console (`[basalt:http] request failed` for 5xx, `request rejected` for every 4xx), not in your log pipeline | adapters ≤ 3.1 (or no `loggerPlugin`): the default reporter writes to the console | upgrade (≥ 3.2 + logger ≥ 1.4 reports to `LOGGER` with `requestId`) or pass `onError` → your `LOGGER` (http.md) |
| Typecheck green after a bump, then hundreds of errors | stale `tsconfig.tsbuildinfo`; two Zod copies | delete tsbuildinfo; `pnpm why zod`, pin with `overrides` |

## Framework limitation or application bug?

It is an **application bug / misconfiguration** when the framework behaves as
its code, tests and docs say and the app used it wrong (missing plugin, wrong
scope, unscoped query, module-scope `ctx()`).

It is a **framework limitation** when:
- the documented contract and the code disagree (a doc example that does not
  compile against the installed `.d.ts`);
- a fail-closed check cannot be satisfied by any supported configuration;
- the only way forward is an internal API, a deep import, patching
  `node_modules`, or disabling a security default;
- the same workaround would be needed by every app (generic, belongs in the
  framework).

Then: do **not** patch the framework from the app. Implement the smallest
app-side workaround that keeps every safety property (and comment it with the
gap), and report the gap to the user with: package + version, reproduction,
expected vs actual, the code location (`dist/…` or `packages/<pkg>/src/…`),
and why it belongs in the framework. Known limitations at the validated
versions:

- Job and schedule handlers get no DI container in their context and `db()`
  only after `tenancy.run` — use handler factories resolving
  `app.container` lazily (events-outbox-queues.md).
- `ctx().container` is typed optional — cast at the call site.
- `meta.can` resource loaders are not type-inferred from the route schemas —
  annotate `CanResourceInput`.
- `ai:doctor` `prisma-lazy-boot` false positive on `assertMigrated: true`
  apps; its fix names a non-existent `PRISMA` token. `fastify-logger-off`
  claims 500s stay silent, but the default reporter already prints them
  (≤ 3.1, console) or logs them through `LOGGER` with `requestId` (http 3.2 +
  logger 1.4, ai 1.8 still warns). There is no per-rule suppression.
- `auditPlugin`'s default `events: ['**']` double-records business facts
  that are also recorded transactionally — set `events: []` (audit.md).
- Several guides use shorthand that does not exist (`app.use`,
  `container.resolve`, `ctx().logger`, free `on()`) — see
  verify-installed-api.md.
