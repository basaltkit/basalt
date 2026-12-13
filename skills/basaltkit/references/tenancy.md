# Tenancy — only when the product is multi-tenant

Package `@basaltkit/tenancy` (exports `tenancyPlugin`, `TENANCY`, `Tenancy`,
`MemoryTenantSource`, `headerResolver`, `subdomainResolver`,
`domainResolver`, `routeResolver`, `requireTenant`, `requireTenantId`,
`tenantScoped`, `TenantRequiredError`, …). Durable sources:
`@basaltkit/tenancy-prisma` (`prismaTenantSource(prisma)`),
`@basaltkit/tenancy-sqlite`.

First decide if tenancy belongs in the app at all (architecture.md).

## Wiring

```ts
tenancyPlugin({
  source: prismaTenantSource(prisma),
  resolvers: [subdomainResolver({ base: 'example.com' }), headerResolver()], // header = x-tenant-id
  required: true,                 // deny by default; opt routes out with meta.tenant
  // onProvision / onDeprovision / onMigrate / onSeed: per-tenant lifecycle hooks
})
tenantMembershipPlugin()          // from @basaltkit/teams — resolution is NOT authorization
```

Resolver order: authoritative (subdomain, domain, route) first, then
fallbacks (header). `ctx().tenant` is the stored record (custom fields
round-trip). Hooks: `tenancy:switched`, `tenancy:exited`, `tenancy:created`.

## Route-level declaration

```ts
route({ method: 'GET', url: '/pricing', meta: { tenant: false }, handler })      // central; may still resolve
route({ method: 'GET', url: '/invoices', meta: { tenant: true }, handler })      // requires a tenant (404 otherwise)
route({ method: 'POST', url: '/platform/plans', meta: { tenant: 'never', can: 'platform:plans' }, handler }) // operator console
```

`tenant: false` + `can: 'platform:…'` is a bug (still runs on tenant hosts) —
use `'never'` (`ai:doctor` rule `platform-route-accepts-tenant`).

## Fail-closed data scoping

```ts
import { requireTenant, requireTenantId, tenantScoped } from '@basaltkit/tenancy'

db.invoice.findMany({ where: tenantScoped({ status: 'open' }) })   // context tenant merged LAST
db.invoice.create({ data: { ...input, tenantId: requireTenantId() } })
requireTenant().plan                                               // the whole record
requireTenantId(job.tenantId)                                       // explicit id only when NO context tenant
```

All throw `TenantRequiredError` (400 `TENANT_REQUIRED`) instead of returning
undefined. Never `where: { tenantId: ctx().tenant?.id }`.

With Prisma and a shared database, `db = prisma.$extends(tenancyExtension())`
already filters reads, stamps writes and refuses raw SQL inside a tenant —
generated repositories *also* pass `tenantId` explicitly (belt and braces).
Framework stores (auth, teams, tenancy, audit, outbox, permissions) take the
**unscoped** base `prisma` client: they run before a tenant is known.

## Outside a request

```ts
const tenancy = app.container.get(TENANCY)
await tenancy.run('acme', async () => {          // sets ctx().tenant, emits tenancy:switched (db, cache, storage re-attach)
  await app.container.get(INVOICE_SERVICE).list()
})
await tenancy.forEach(async (tenant) => tenancy.run(tenant, work), { concurrency: 5 })
```

`run()` refuses tenants that are not serving (suspended/deleting) unless the
options say otherwise; read `TenantRunOptions` in the installed `.d.ts`.
Queue workers restore `ctx().tenant` from the job envelope, but only
`tenancy.run` attaches the tenant's db client and storage — wrap tenant work in
jobs/schedules with it.

## CLI

`basalt tenant:list | tenant:create | tenant:provision | tenant:destroy |
tenant:migrate | tenant:seed | tenant:run <id> <command> [args]`. Commands run in
the central plane unless wrapped in `tenant:run`.

## Isolation modes

Column (default), column + RLS (`tenancyExtension({ rls: true })`,
`rlsPolicySql`, `tenantTransaction`), schema-per-tenant
(`prismaPlugin({ schemaPerTenant: { url, createClient: pgSchemaClient(...) } })`
— a Prisma 7 driver adapter ignores `?schema=`, `pgSchemaClient` fixes it),
database-per-tenant (`prismaPlugin({ forTenant })`). See data-prisma.md and
the docs' tenancy, database-per-tenant and multi-tenant-pattern guides before
choosing anything but the default.

## Testing

`app.asTenant('acme')` (impersonation) or the `x-tenant-id` header with a
real resolver; `withTenant(tenancy, id, fn)` provisions a fresh tenant per
test and always cleans up. Prove isolation: create as tenant A, read/update/
delete as tenant B → empty list / 404.
