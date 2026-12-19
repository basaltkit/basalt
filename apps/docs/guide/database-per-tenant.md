# Database-per-tenant

The strongest tenant isolation is **physical**: each tenant's data lives in its
own database (or its own PostgreSQL schema), so one tenant can never read
another's rows — the boundary is the connection, not a `WHERE tenant_id = ?` you
have to remember on every query. `@basaltkit/prisma` gives you a per-tenant client
pool, and the durable [`*-prisma` stores](/guide/persistence) drop on top of it,
so **every** stateful domain — auth, permissions, comments, audit, the lot —
becomes tenant-isolated for free.

[[toc]]

## Three isolation models

| Model | How | Isolation | When |
| --- | --- | --- | --- |
| Shared DB, row scoping | one client, `tenancyExtension()` adds `tenant_id` filters | logical | most apps; cheapest to run |
| **Schema-per-tenant** | one database, one PostgreSQL schema per tenant | strong | isolation without N databases — **PostgreSQL only**, see [compatibility](#which-strategy-works-on-which-database) |
| **Database-per-tenant** | a separate database per tenant | strongest | compliance, noisy-neighbor, per-tenant backups |

`prismaPlugin` supports all three. This guide covers the latter two — where the
per-tenant *client* is the isolation boundary — and how the durable stores ride
on it.

## Which strategy works on which database

Basalt is database-agnostic where the strategy allows it, and honest where it
does not. Two of the three isolation models work on any Prisma connector; the
third is a PostgreSQL feature and is not abstracted away.

| Strategy | PostgreSQL | MySQL / MariaDB | SQLite | Use instead |
| --- | :---: | :---: | :---: | --- |
| **Shared DB + `tenant_id`** | ✅ | ✅ | ✅ | — the default, and fully portable |
| **Database-per-tenant** | ✅ | ✅ | ✅ (one file per tenant) | — you supply `urlFor()`, so any connector works |
| **Schema-per-tenant** | ✅ | ❌ | ❌ | **`mode: 'database'`** |
| **Row-Level Security** (defence in depth) | ✅ | ❌ | ❌ | the `tenant_id` scoping alone, which is already fail-closed |

### Why schema-per-tenant is PostgreSQL-only

It rests on two things PostgreSQL has and the others do not: a **schema** as a
namespace *inside* a database, and a connection whose `search_path` selects it.
Basalt uses Prisma's `?schema=` parameter for the second (with Prisma 7, your
client factory hands it to the driver adapter) and `CREATE SCHEMA IF NOT EXISTS`
for the first.

In MySQL a "schema" **is** a database — the words are synonyms — so there is
nothing to namespace *within* a database. SQLite has no equivalent at all.

We deliberately do **not** paper over this. An abstraction that quietly turned
`mode: 'schema'` into a separate database on MySQL would be doing
database-per-tenant under a name that says otherwise: different backup story,
different connection limits, different migration cost. Choosing that should be
your decision, written in your config, not a translation you never saw.

**On MySQL, pick `mode: 'database'`.** It gives you stronger isolation than
schema-per-tenant anyway, and it is fully supported.

### Why RLS is PostgreSQL-only

`CREATE POLICY`, `ALTER TABLE … ENABLE ROW LEVEL SECURITY` and
`current_setting()` have no MySQL or SQLite equivalent. RLS is defence in depth
*under* the `tenant_id` scoping, never a replacement for it — so an app without
it is not unprotected, it simply has one layer instead of two.

## The per-tenant client pool

Give `prismaPlugin` a factory and it maintains a bounded pool of clients, one
per tenant, building them on demand:

```ts
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { prismaPlugin } from '@basaltkit/prisma'

// database-per-tenant: a client per tenant connection string
prismaPlugin({
  forTenant: (tenantId) => new PrismaClient({ adapter: new PrismaPg({ connectionString: urlFor(tenantId) }) }),
  destroy: (client) => client.$disconnect(),
  max: 20, // at most 20 tenant clients open at once — never exceeded
  idleMs: 1_000, // grace period: an idle tenant keeps its slot this long (default)
  acquireTimeoutMs: 10_000, // how long a new tenant waits for a free slot
})
```

Every HTTP request and every `tenancy.run()` **leases** its tenant's client for
exactly its own duration — a streamed download or an event stream included —
and returns it when the response has ended (finished, failed, or abandoned by
the client) or the run's callback settles. The pool only ever closes an
**idle** client (least-recently-used first), so a client is never disconnected
under a running query, however long the request takes. The order you register
`tenancyPlugin`, `prismaPlugin` and your own enrichers in does not matter: the
lease is taken as soon as the tenant is known, so an enricher between tenancy
and prisma (auth, say) already sees `ctx().db`, and a request holds exactly one
lease, returned even when a later enricher or guard rejects it.

Request leases need `@basaltkit/http` ≥ 2.8 (any adapter of that release) —
the pipeline that tells the plugin when a response has ended. On an older
pipeline, and for a `tenancy:switched` without `via` (`@basaltkit/tenancy` <
3.2, or your own emit), the plugin does not lease what it could never give
back: it holds the client for 30 s, as before BK-077, and then returns it on
its own.

Sizing the pool:

- **`max`** is the number of distinct tenants **active within a few seconds**
  — requests or jobs in flight, plus the ones served inside the grace window
  — not the number of tenants you have. Each open client holds its own
  connections, so `max` × the client's connection limit must fit your
  database.
- **Over-subscribing churns.** When more distinct tenants than `max` keep
  arriving in turn, a request no longer waits for a 503: the pool closes the
  least-recently-used idle client and opens one for the new tenant — on every
  request, if the traffic cycles through more tenants than `max`. Responses
  stay 200, but each pays a connect (hundreds of ms with Prisma 7) and the
  database sees a stream of new connections. The cap on open clients still
  holds. Monitor client creations (count calls to your `forTenant` factory):
  a steady rate means `max` is too small.
- **`idleMs`** is only a grace period: how long a tenant keeps its client after
  its last request, so a burst of requests for the same tenant does not
  reconnect each time. The plugin's default is 1 s. Raising it trades slots for
  fewer reconnects; it never protects a request (the lease does).
- **`acquireTimeoutMs`**: when all `max` clients are leased, a request for a new
  tenant waits this long for one to be released, then fails with
  `TenantPoolExhaustedError` (503 `PRISMA_POOL_EXHAUSTED`). Its `details` say
  what held the slots — `leased` (genuinely busy: raise `max`) versus
  `recentlyUsed` (inside the grace window: lower `idleMs`) — and the message
  gives the matching advice.

::: info Before BK-077
The plugin used to hand clients out with `pool.get()`, which counts a client as
in use for `idleMs` after the call (30 s by default) instead of leasing it. The
11th distinct tenant within 30 s then waited 10 s and got a 503 although nothing
was running. A standalone `TenantClientPool` (and `DB_POOL.get()`) keeps that
time-based behaviour and its 30 s default; only the pool `prismaPlugin` builds
leases and defaults to 1 s.
:::

Your own work outside a request or `tenancy.run()` holds the client with a
lease too:

```ts
await app.container.get(DB_POOL).use(tenantId, async (client) => {
  // never evicted until this callback settles
})
```

::: warning Work that outlives the response
A request's lease ends with its response, and the client then stays reserved
only for the `idleMs` grace period (1 s). Anything still using `ctx().db` after
the reply was sent — a fire-and-forget promise, a `setTimeout`, a handler that
answers before awaiting its writes — runs on a client the pool may close for
another tenant: the query fails, or a client that reconnects on its own opens
connections outside `max`. Either `await` the work before replying, or move it
into a lease of its own: `tenancy.run(tenantId, …)` (it leases on entry) or
`DB_POOL.use(tenantId, …)`. Better still, hand it to a queue job.
:::

Schema-per-tenant is one database with a schema per tenant — pass the base URL
and a client factory, and Basalt sets `?schema=tenant_<id>` per tenant so Prisma
switches the `search_path` at connect time (reliable, unlike per-request
switching on a shared pool):

```ts
import { PrismaPg } from '@prisma/adapter-pg'
import { pgSchemaClient } from '@basaltkit/prisma'

prismaPlugin({
  schemaPerTenant: {
    url: process.env.DATABASE_URL!,
    // pgSchemaClient sets the tenant's schema on the connection (search_path):
    // a Prisma 7 driver adapter ignores the URL's ?schema= on its own.
    createClient: pgSchemaClient(({ connectionString, schema }) =>
      new PrismaClient({ adapter: new PrismaPg({ connectionString }, { schema }) })),
    prefix: 'tenant_', // schema name = tenant_<id>
  },
  destroy: (client) => client.$disconnect(),
})
```

::: warning Prisma 7: wrap the factory in `pgSchemaClient`
A Prisma 7 driver adapter **ignores** `?schema=`, so a `createClient` that only
forwards the URL puts every tenant in `public`. `pgSchemaClient` hands the
factory the tenant's schema, for the adapter's `schema` option (Prisma's model
queries use it), and a connection whose `search_path` is that schema (raw SQL
resolves against it). It fails closed: a URL without a schema throws instead of
connecting to `public`.

**Prisma 8 is different.** Its queries name the schema in the SQL itself
(`"public"."Project"`), so the `search_path` does not choose it, and its client
has no `schema` option. `pgSchemaClient` does not carry schema-per-tenant over
to Prisma 8. Basalt tests the Prisma 8 release candidate in
`apps/prisma8-integration` and will ship a supported path when Prisma 8 is
stable.
:::

In both cases the plugin attaches the right client to the request context — on
HTTP requests (from the resolved tenant) and inside `tenancy.run()` (workers,
jobs). A `tenancy.run()` into a tenant the plugin has no client for clears the
`db` it inherited from the outer tenant, so `db()` fails instead of writing into
the wrong database. You read it with `db()`:

```ts
import { db } from '@basaltkit/prisma'
import type { PrismaClient } from '@prisma/client'

route({ method: 'GET', url: '/projects', handler: () =>
  db<PrismaClient>().project.findMany(), // this tenant's database, automatically
})
```

`db()` throws `DB_UNAVAILABLE` outside a tenant context, so an unscoped operation
fails loudly instead of silently touching the wrong data.

## Provisioning a new tenant

Before a tenant's first request, its storage has to exist. Declare it once as
`onProvision` on `tenancyPlugin` and every creation path runs it — see
[At sign-up](/guide/tenancy#at-sign-up-—-provision-a-tenant-on-demand):

```ts
import { PrismaPg } from '@prisma/adapter-pg'

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })

tenancyPlugin({
  source, resolvers,
  async onProvision(tenant) {
    const admin = new PrismaClient({ adapter })
    await provisionTenantSchema(admin, tenantSchema(tenant.id))
    await migrateTenants({
      tenants: [tenant.id],
      target: { mode: 'schema', url: process.env.DATABASE_URL!, provision: admin },
    })
  },
})

await tenancy.create({ id, name })   // persists → provisions → emits tenancy:created
```

The same steps written by hand, when you want them outside the plugin — for
**schema-per-tenant** that's `provisionTenantSchema` + a migration; for
**database-per-tenant** you create the database out of band (your
infra/provider), then migrate it the same way:

```ts
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { provisionTenantSchema, tenantSchema, migrateTenants } from '@basaltkit/prisma'

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })

export async function provisionTenant(id: string, name: string) {
  await tenants.save({ id, name })                 // 1. register in the TenantSource

  // 2. schema-per-tenant: create the schema on an admin connection
  const admin = new PrismaClient({ adapter })
  await provisionTenantSchema(admin, tenantSchema(id)) // CREATE SCHEMA IF NOT EXISTS "tenant_<id>"

  // 3. bring its structure up to date (single-tenant slice of the migrator)
  await migrateTenants({
    tenants: [id],
    target: { mode: 'schema', url: process.env.DATABASE_URL!, provision: admin },
  })
}
```

Once the record exists, `subdomainResolver` / `domainResolver` route the new
tenant's traffic **immediately**, and the pool builds its client on first use.
That is precisely why provisioning should not be a step you remember to call:
between `save()` and the migration there is a window in which the tenant is
reachable and broken. `tenancy.create()` closes it by doing both.

## Durable stores, one per tenant

Here's the payoff. The [`*-prisma` stores](/guide/persistence) take a
`PrismaClient` **once, at boot** — long before a request exists. Under
database-per-tenant the right client is only known per request, so what they
must hold is not a client but a way to reach one. That is `tenantClient()`:

```ts
import { tenantClient } from '@basaltkit/prisma'
import type { PrismaClient } from '@prisma/client'
import { prismaAuthStores } from '@basaltkit/auth-prisma'
import { prismaAccessStore } from '@basaltkit/permissions-prisma'
import { prismaCommentsStore } from '@basaltkit/comments-prisma'

// Every access resolves to the ACTIVE tenant's client. Build once.
const tenantDb = tenantClient<PrismaClient>()

const auth = prismaAuthStores(tenantDb)
const access = prismaAccessStore(tenantDb)
const comments = prismaCommentsStore(tenantDb)
```

::: warning Don't hand-roll this proxy
A two-line `new Proxy({}, { get: (_t, p) => db()[p] })` looks equivalent, and
for `client.user.findMany()` it is. It is still the wrong tool, for two reasons.

A `get` trap alone is only half a client. `'user' in client` answers `false`,
`Object.keys(client)` answers `[]` and `Object.getOwnPropertyDescriptor` finds
nothing — not errors, wrong answers, given to any store that probes the client
before using it. `tenantClient()` implements `has`, `ownKeys` and
`getOwnPropertyDescriptor` against the live client, and forwards `get` with
`Reflect` so accessor properties see the same receiver they would on the client.

And the usual mistake with a hand-rolled proxy is not the proxy at all: it is
passing the central client to the store "for now", because a client is what the
signature asks for. That raises no error. Every tenant reads and writes the
central schema, silently. A primitive that takes no client leaves nothing to get
wrong.
:::

Now wire them into their plugins as usual. `tenancyPlugin` resolves the tenant;
`prismaPlugin({ forTenant })` pools a client per tenant and puts it in context —
so the stores above land in the right database on every request:

```ts
import { PrismaPg } from '@prisma/adapter-pg'

createApp({
  plugins: [
    tenancyPlugin({
      source: tenants, // your durable TenantSource (sqlite/prisma) — see Multi-tenancy
      resolvers: [subdomainResolver({ base: 'myapp.com' })],
    }),
    prismaPlugin({
      forTenant: (id) => new PrismaClient({ adapter: new PrismaPg({ connectionString: urlFor(id) }) }),
      destroy: (client) => client.$disconnect(),
      max: 20,
    }),
    authPlugin({ secret, users: auth.users, sessions: auth.sessions,
                 refreshTokens: auth.refreshTokens, tokens: auth.tokens, mfa: auth.mfa }),
    apiKeysPlugin({ store: auth.apiKeys, users: auth.users }),
    permissionsPlugin({ store: access.store }),
    commentsPlugin({ store: comments.store }),
  ],
})
```

A login on `acme.myapp.com` reads and writes users in **acme's** database; the
same code on `globex.myapp.com` hits globex's. No store carries a `tenant_id`
column, no query needs a tenant filter — the isolation is the connection. Because
`db()` throws outside a tenant context, an operation that isn't scoped to a
tenant fails loudly instead of silently touching the wrong data.

::: tip Shared-database mode is simpler — with one rule
If you don't need physical isolation, one database with a `tenantId` column on
every model and `prisma.$extends(tenancyExtension())` as the app client keeps
tenants apart by row, no proxy needed. The rule: the framework stores get the
**plain** client, not the extended one. `auth_users`, `perm_*` and `tenants`
carry no `tenantId` — a login has no tenant yet — and the extension scopes every
model, so an extended client makes the stores throw `PRISMA_TENANT_MISSING` on
the first request. This is how `create-basalt` scaffolds it: `prisma` to the
stores, `db` (extended) to your code. Identity is then global: one account
across tenants, access by membership. Reach for database/schema-per-tenant when
the isolation has to be physical — or when staff and customers must be
different populations, see [the multi-tenant pattern](/guide/multi-tenant-pattern).
:::

## Generating tenant resources

`basalt make:resource` defaults to a shared database: a tenant-owned resource
gets an indexed `tenantId` column and a filter on every query. Under
schema- or database-per-tenant that column is dead weight — the isolation is the
schema or the database itself — so say which model you use:

```bash
pnpm basalt make:resource PurchaseOrder --prisma --tenant=schema    # or --tenant=database
```

The model comes out **without** `tenantId` (add it to the tenant
`schema.prisma`, then [migrate every tenant](#migrating-every-tenant)), and the
repository queries without a tenant filter on `db()` — the tenant's own client,
resolved by `prismaPlugin`. It stays fail-closed: every access starts with
`requireTenantId()`, so with no tenant resolved the call is `TENANT_REQUIRED`
(400) instead of a query on whatever client is in context. The generated test
still runs as a tenant and checks that another tenant sees nothing.

The generator never guesses the isolation model from your dependencies — a wrong
guess would silently drop tenant scoping. Set it once for the project instead of
on every call with `generatorCommands({ tenant: 'schema', prisma: true,
prismaClient: { import: '../../tenant-db.js', type: 'TenantDb' } })`; a bare
`--tenant` then keeps that mode, and `--tenant=column` / `--no-tenant` still win.

## Serving central and tenant routes from one app

Most apps are not purely multi-tenant. There is a landing page, a sign-up form,
an admin area and a health check that belong to **nobody** — plus the tenant
routes that belong to exactly one. Both live in the same process.

`prismaPlugin` covers this in a single registration: `client` is used when the
context has no tenant, and the per-tenant mode when it does.

```ts
import { PrismaPg } from '@prisma/adapter-pg'
import { pgSchemaClient } from '@basaltkit/prisma'

prismaPlugin({
  // No tenant resolved → this client (the central database / `public` schema).
  client: prisma,
  // Tenant resolved → a client connected with `?schema=tenant_<id>`.
  schemaPerTenant: {
    url: process.env.DATABASE_URL!,
    // pgSchemaClient sets the tenant's schema on the connection (search_path):
    // a Prisma 7 driver adapter ignores the URL's ?schema= on its own.
    createClient: pgSchemaClient(({ connectionString, schema }) =>
      new PrismaClient({ adapter: new PrismaPg({ connectionString }, { schema }) })),
  },
  destroy: (client) => client.$disconnect(),
})
```

`db()` now returns the right client on both kinds of request, so one handler
serves both without branching:

```ts
route({ method: 'GET', url: '/users', meta: { tenant: false }, handler: async () =>
  db<PrismaClient>().authUser.findMany(),  // central on the apex, tenant on a subdomain
})
```

On `app.example.com` that lists the central users; on `acme.example.com`, Acme's.
Same route, same query, no `if`.

### Routes you did not write

Packages mount their own routes — `authRoutes()`, `mfaRoutes()`, `billingRoutes()`
— so you cannot put `meta` on them by hand. Pass it to the factory, or wrap the
list with `withRouteMeta` from `@basaltkit/http`:

```ts
import { withRouteMeta } from '@basaltkit/http'

fastifyPlugin({
  routes: [
    ...authRoutes({ meta: { tenant: false } }),
    ...mfaRoutes({ meta: { tenant: false } }),
    ...withRouteMeta(billingRoutes({ … }), { tenant: false }),
  ],
})
```

Either way the meta is a **default**: a key the package declares on a route is
kept (pass `{ override: true }` to `withRouteMeta` to replace it). Spreading
`meta` by hand over the array strips such a declaration silently the day the
package adds a route that needs a tenant.

`tenant: false` lifts the *requirement*, not the resolution — a request to
`acme.example.com/auth/login` still resolves Acme, so the auth stores read Acme's
schema. The result is one set of auth routes serving two populations:

| Request | Authenticates against |
| --- | --- |
| `app.example.com/auth/login` | central users |
| `acme.example.com/auth/login` | Acme's users |

A central user cannot log in on a tenant subdomain, and a tenant user cannot log
in on the apex — not because a handler checks, but because the two look in
different schemas.

### The central plane is not a second identity system

This is the point people miss, and it is expensive to miss. The staff who
**operate** the SaaS — owner, support, finance, ops — are a different population
from the people inside each customer company. Same e-mail in both places is not
the same person, and a central account must never open a tenant.

That separation is real and it matters. What it does **not** need is a second
authentication stack. Because `db()` follows the plane of the request, the
central population gets `authPlugin`, `authRoutes()`, `mfaRoutes()`, password
recovery, sessions, API keys and `permissionsPlugin` — all of it — from the
registration you already made:

```ts
// prisma/schema.prisma          → the CENTRAL plane (public schema)
model AuthUser  { id String @id  email String @unique  passwordHash String  … }
model AuthSession { … }
model PermUserRole { scope String  userId String  role String  @@id([scope, userId, role]) }
model Tenant  { … }   // the customer register, plans, subscriptions, payments

// prisma/tenants/schema.prisma  → what every customer company owns
generator client { provider = "prisma-client-js", output = "../../generated/tenant" }
model AuthUser  { id String @id  email String @unique  passwordHash String  … }
model Invoice   { id String @id  … }   // no tenantId: the schema IS the tenant
```

Two schemas, **two generators**, two clients. The second `output` is not
cosmetic: with one client both plane's models must be declared in one schema, so
the central database grows tables that are supposed to stay empty forever — and
an empty table in the wrong plane is exactly where a stray write lands.

Authorising the central area is then the ordinary permissions system with a
scope of its own:

```ts
import { GLOBAL_SCOPE } from '@basaltkit/permissions'

export const PLATFORM_ADMIN = 'platform_admin'

// Bound to the CENTRAL client explicitly — this seeds and grants outside any
// request, where db() has no plane to follow and therefore throws.
const centralAccess = prismaAccessStore(prisma).store
await centralAccess.grantToRole(PLATFORM_ADMIN, ['tenant:approve', 'platform:read'], GLOBAL_SCOPE)

route({ method: 'POST', url: '/central/admin/tenants/:id/approve',
        meta: { tenant: 'never', auth: true, can: 'tenant:approve' }, handler })
```

The scope is `GLOBAL_SCOPE`, not a string of your own. A request with no
tenant is evaluated in `GLOBAL_SCOPE` (`'@global'`) and the Gate reads nothing
else there: a grant written under `'global'` — the pre-1.5 value — is never
consulted, so the route above would deny the very administrator you just
created, and nothing tells you why. See
[the global scope can't be a tenant](/guide/authorization#the-global-scope-can-t-be-a-tenant).

`meta: { tenant: 'never', auth: true, can: '…' }` — the same three keys every
tenant route uses. `'never'`, not `false`: a platform route reached on a tenant
host answers 404 before any guard runs, instead of running inside that tenant
(see [central-only routes](/guide/tenancy#central-only-routes-tenant-never)). Name the first administrator from the CLI, not from a route:
the first one has nobody to appoint them, and an unprotected "create the first
admin" endpoint is the door that stays open because nobody remembers to close
it. Whoever can run a command on the server can already reach the database.

::: danger The anti-pattern: a bespoke operator identity
The tempting shortcut is a `PlatformOperator` model with its own password
hashing, its own session table, its own cookie, its own CSRF token and its own
`if (role === 'OWNER')`. It is quick to write and it looks like good isolation.

It is not. It is a second security-critical codebase that starts with none of
what the framework already gives you, and you will re-implement each piece badly
and late: password recovery, TOTP and its replay window, invitation links,
lockout, session revocation, a permission catalogue, an audit trail. Meanwhile
the people running the service are protected *worse* than the customers they
sell to — which is backwards.

If you catch yourself writing `requireOperator()`, stop: the separation you want
is the one `db()` already gives you, and `can:` already expresses the rest.
:::

::: warning This trades a loud failure for a quiet one
Without `client`, a tenant route reached with no tenant throws `DB_UNAVAILABLE`.
With `client` set, that same route would quietly query the **central** database
instead — the mistake still happens, but silently, and against the wrong data.

What keeps that safe is refusing the request before the handler runs: set
`required: true` on `tenancyPlugin`, and mark only the routes that genuinely
belong in the central context. See
[separating central routes from tenant routes](/guide/tenancy#separating-central-routes-from-tenant-routes).

So `meta: { tenant: false }` is a claim you are making about the route: *this
one is meaningful without a tenant.* Marking a tenant-only route that way is how
you build the silent-wrong-data bug this option is otherwise protecting you from.
:::

## Migrating every tenant

N databases means a schema change has to reach all of them. `migrateTenants`
runs a migration across every tenant with bounded concurrency, reporting each
result without letting one failure abort the rest. Pick the target that matches
your mode:

```ts
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { migrateTenants } from '@basaltkit/prisma'

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })

const ids = (await tenants.list()).map((t) => t.id)

// Database-per-tenant: derive each tenant's connection URL.
const results = await migrateTenants({
  tenants: ids,
  target: { mode: 'database', urlFor: (id) => urlFor(id) },
  concurrency: 5,
  onResult: (r) => console.log(r.tenantId, r.ok ? 'ok' : r.error),
})

// Schema-per-tenant instead: one base URL, and an admin client that can
// CREATE SCHEMA IF NOT EXISTS before migrating.
const admin = new PrismaClient({ adapter })
await migrateTenants({
  tenants: ids,
  target: { mode: 'schema', url: process.env.DATABASE_URL!, provision: admin },
})
```

The default migrator shells out to `prisma migrate deploy` with each tenant's
scoped URL as `DATABASE_URL`; pass your own `migrate` fn to override it.

### Where the tenant migrations live

Tenants usually have their own schema file, and therefore their own migration
history — separate from the central one. Pointing at the tenant *models* is not
enough to pick up the tenant *migrations*:

```ts
// Wrong: --schema moves the models, but `migrations.path` belongs to your
// prisma.config.ts, so Prisma still applies the CENTRAL migration history.
prismaMigrator({ schemaPath: './prisma/tenants/schema.prisma' })
```

The symptom is unmistakable once you know it: a freshly provisioned tenant
comes up holding `_prisma_migrations` and not one table of its own. Prisma
applied a history that has nothing to do with these models.

Give the tenants a config that pins both, and pass `configPath`:

```ts
// prisma/tenants/prisma.config.ts
import { defineConfig, env } from 'prisma/config'

export default defineConfig({
  // Relative to THIS file's directory — not the project root. The config at
  // your project root uses root-relative paths, which makes this easy to miss.
  schema: 'schema.prisma',
  migrations: { path: 'migrations' },
  datasource: { url: env('DATABASE_URL') },
})
```

```ts
prismaMigrator({ configPath: './prisma/tenants/prisma.config.ts' })
```

Generate that first migration from the tenant schema with
`prisma migrate diff --from-empty --to-schema-datamodel prisma/tenants/schema.prisma --script`.

::: tip Prisma skips `.env` when a config is loaded
So the config must read its URL from the environment, as above. `prismaMigrator`
always sets `DATABASE_URL` to the tenant's scoped URL, so `env('DATABASE_URL')`
resolves to the right tenant on every run.

A config that reads another name — `env('MY_APP_DATABASE_URL')`, under an env
prefix — would still get the central URL the process inherited. Name it with
`envKey`, and the migrator sets the tenant's URL there too:

```ts
prismaMigrator({ configPath: './prisma/tenants/prisma.config.ts', envKey: 'MY_APP_DATABASE_URL' })
```
:::

### Writing a tenant migration {#tenant-migration-new}

`prisma migrate dev` writes migrations by migrating one database, and the tenant
plane is one schema per tenant. `tenantMigrationNewCommand()` writes them
instead: it replays the tenant history into a throw-away schema, diffs it
against the tenant schema file, writes the SQL as the next migration and drops
the scratch schema — whatever happens. No tenant's schema is touched.

```ts
import { tenantMigrationNewCommand } from '@basaltkit/prisma'

commandsPlugin([tenantMigrationNewCommand()]) // prisma/tenants/{prisma.config.ts,schema.prisma,migrations}
```

```bash
pnpm basalt tenant:migration:new add_credits
# Wrote prisma/tenants/migrations/20261212093000_add_credits/migration.sql — review it, then `basalt tenant:migrate`.
```

It needs a PostgreSQL URL to create the scratch schema in (`DATABASE_URL`, or
the `envKey` / `url` option) and a client to run `CREATE SCHEMA` with — the
command context's central client, which `prismaPlugin` provides, or `admin`.
`configPath`, `schemaPath` and `migrationsDir` override the paths. A schema that
already matches the history writes nothing.

**Hand-written indexes.** An index you wrote in a migration's SQL because
`schema.prisma` cannot express it (a unique over `COALESCE(...)`, a partial
index) is not in the schema file, so the diff drops it, as `prisma migrate dev`
would. List those in `keepIndexes` and their `DROP INDEX` is left out of the new
migration; any other index the migration drops is printed as a warning, so a
hand-written one is never removed silently:

```ts
tenantMigrationNewCommand({ keepIndexes: ['plots_owner_name_coalesce_key'] })
```

**The scratch schema's name** is `_basalt_authoring_` plus 12 hex characters.
A tenant `prisma.config.ts` that only accepts URLs with `schema=tenant_…` must
also accept it: `AUTHORING_SCHEMA_PATTERN` (and `AUTHORING_SCHEMA_PREFIX`) are
exported for that check.

### A clean exit is not proof anything happened

`prisma migrate deploy` exits 0 when it finds **no** migrations to apply. If the
migrations directory is missing or empty — a fresh clone, a `.gitignore` that
caught it, a config pointing at the wrong one — the tenant is provisioned, the
migrator reports success, and the schema comes up holding `_prisma_migrations`
and nothing else. The tenant is then marked ready, and the damage surfaces much
later as a query against a table that was never created.

`migrateTenants` checks for this. After each tenant migrates it counts the
tables in that tenant's schema, ignoring `_prisma_migrations`, and reports
`ok: false` when the count is zero:

```
PRISMA_TENANT_SCHEMA_EMPTY: The migration reported success but tenant schema
"tenant_acme" has no tables.
```

It runs in schema mode when `provision` can also read the database — a
`PrismaClient` can, so `provision: admin` is enough. It is one `information_schema`
query per tenant, and like every other failure it is reported per tenant without
aborting the rest of the run. Pass `verifyTables: false` if a tenant legitimately
starts empty.

### Tenants migrate in parallel: one lock per schema {#schema-lock}

`prisma migrate deploy` takes ONE advisory lock for the whole database and gives
up after about 10 seconds (`P1002`). In schema mode every tenant has its own
`_prisma_migrations`, so that lock protects nothing between tenants: it only
makes them queue, and tenants provisioned or migrated at the same time (the
default concurrency of 5, two replicas booting, a `create()` during a
`tenant:migrate`) time out.

So when `provision` is a `PrismaClient`, `migrateTenants` locks each tenant's
**schema** instead: the migration runs while a transaction on `provision` holds
`pg_advisory_xact_lock` for that schema, and Prisma's database-wide lock is
turned off for the run (`PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=1`). Two runs on the
same schema still wait for each other; different schemas go in parallel. The
lock goes with the transaction, even if the process dies. Nothing to configure;
`schemaLock: { timeoutMs }` bounds one tenant's migration (default 10 minutes),
and `schemaLock: false` brings back Prisma's lock.

::: tip This is why the check counts tables, not migrations
`prisma db push` creates the tables straight from `schema.prisma`, with no
migration history at all. Asking "were migrations applied?" would report a false
failure for that strategy; asking "does the tenant have tables?" is the right
question for both.
:::

Wire it as a CLI command with `tenantMigrateCommand(...)` so `deploy` can run
`basalt tenant:migrate` after shipping new store models (the `Auth*`, `Perm*`,
`Comment` … models from each `*-prisma` package's reference schema). It prints a
per-tenant `ok`/`FAIL` report and exits non-zero if any tenant failed — ideal
for CI/CD. With `tenancyPlugin` in the app, its own `tenant:migrate` takes the
name — migrate from `onMigrate` instead (see
[Migrations per tenant](./tenancy#migrations-per-tenant)):

```ts
import { tenantMigrateCommand } from '@basaltkit/prisma'
import { commandsPlugin } from '@basaltkit/cli'

commandsPlugin([
  tenantMigrateCommand({
    tenants: () => tenants.list().then((all) => all.map((t) => t.id)),
    target: { mode: 'database', urlFor: (id) => urlFor(id) },
  }),
])
```

To check where every tenant stands without changing anything — pending,
failed or drifted migrations, with the fix for each — register
`dbStatusCommand(...)` next to it and run `basalt db:status` (it exits 1 when a
plane is behind, so it can gate a deploy). See
[Database operations](./database-operations).

## Seeding & background work

Outside an HTTP request there's no tenant in context, so `db()` would throw.
Enter one explicitly with `tenancy.run()` — it emits `tenancy:switched`, which
attaches that tenant's client — or sweep them all with `tenancy.forEach()`:

```ts
// seed one tenant
await tenancy.run('acme', async () => {
  await access.store.grantToRole('admin', ['*'], 'acme')
})

// a nightly job across every tenant
await tenancy.forEach(async (tenant) => {
  const stale = await auth.sessions /* … your maintenance … */
}, { concurrency: 5 })
```

The same store instances (`auth`, `access`, …) work in every context — the proxy
routes each call to the tenant that `run`/`forEach` put in scope.

Webhook dispatches scoped by `tenantId` off the request path — the
`webhookOutboxPlugin` relay included — enter the tenant for you, for the endpoint
lookup only (see [Webhooks → Schema-per-tenant](/guide/webhooks#schema-per-tenant)).

## Putting it together

The full shape of a database-per-tenant app on Basalt:

1. **`tenancyPlugin`** resolves the tenant (subdomain, header, route, …).
2. **`prismaPlugin({ forTenant })`** builds/pools a client per tenant and puts it
   in context.
3. A **`tenantDb` proxy** turns `db()` into a stable `PrismaClient` you can build
   stores over once.
4. The **`*-prisma` stores** over that proxy give every domain — auth, teams,
   subscriptions, permissions, comments, audit, activity, notifications — its own
   isolated, durable home per tenant.
5. **`migrateTenants` / `tenantMigrateCommand`** keep every tenant's schema in
   step on deploy.

You write ordinary handlers; the tenant boundary is enforced by the connection,
not by discipline. See [Persistence](/guide/persistence) for the store catalog
and [Multi-tenancy](/guide/tenancy) for tenant resolution.
