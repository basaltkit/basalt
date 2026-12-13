# Testing

Vitest. `@basaltkit/testing` exports `createTestApp`, `TestApp`,
`fakeMailer`, `fakeQueue`, `time`, `withTenant`.

## Strategy

| Level | What | How |
| --- | --- | --- |
| Unit | services/policies/pure rules | construct the class with fakes; no app |
| Module (HTTP, no DB) | routes + guards + validation + service with in-memory repo | `createTestApp({ plugins: [...] })` + `actingAs/asTenant` |
| Integration (real DB) | repositories, transactions, audit/outbox, migrations | the app's own `buildApp()` against a migrated Postgres; skip when no DB URL |
| End-to-end auth | real login, tokens, membership | `buildApp()` + `/auth/register` + `/auth/login` |

Always test the failure paths that matter: 401 anonymous, 403 without the
grant/policy, 400 invalid body, tenant B cannot see/update/delete tenant A's
rows (404/empty), rollback leaves no partial state.

## createTestApp

```ts
import { afterEach, describe, expect, it } from 'vitest'
import { fastifyPlugin } from '@basaltkit/fastify'
import { GLOBAL_SCOPE, MemoryAccessStore, permissionsPlugin } from '@basaltkit/permissions'
import { createTestApp, type TestApp } from '@basaltkit/testing'

let app: TestApp
afterEach(async () => { await app.shutdown() })          // always: closes drivers, runs plugin shutdown

it('refuses users without the grant', async () => {
  const store = new MemoryAccessStore()
  await store.grantToRole('editor', ['notes:*'], GLOBAL_SCOPE)
  await store.assignRole('u1', 'editor', GLOBAL_SCOPE)
  app = await createTestApp({ plugins: [permissionsPlugin({ store }), notesPlugin, fastifyPlugin({ routes: notesRoutes })] })

  app.actingAs({ id: 'u1' }).asTenant('acme')            // sticky defaults
  expect((await app.post('/notes', { text: 'hi' })).statusCode).toBe(201)
  expect((await app.get('/notes', { user: { id: 'u2' } })).statusCode).toBe(403)   // per-request override
  expect((await app.post('/notes', { text: '' })).json().error.code).toBe('HTTP_VALIDATION')
})
```

- `createTestApp` boots for you and prepends an impersonation enricher:
  `actingAs` sets `ctx().user`, `asTenant` sets `ctx().tenant`. It bypasses
  **authentication only** — guards still run, so register the enforcing
  plugins (`permissionsPlugin`, `teamsPlugin`…) and seed grants/memberships.
- A route with `meta.auth` needs an `auth` guard registered: either
  `authPlugin` (with `MemoryUserSource`) or — as the generator does — a tiny
  test plugin that claims `auth` and throws 401 when `context.user` is unset.
- Helpers: `get/post/put/patch/delete/request`, `res.statusCode`,
  `res.json<T>()` (sync), `res.headers`, `app.container` for seeding.
- `adapter: 'express' | 'hono'` + the matching adapter plugin runs the same
  suite on another adapter (adapter-agnostic features).
- Service calls on `app.container` run outside a request: wrap tenant work in
  `tenancy.run(id, …)` or the tenant is missing (`TENANT_REQUIRED`).

## Fakes and time

```ts
const mail = fakeMailer()     // register mail.plugin INSTEAD of mailerPlugin; mail.assertSent(WelcomeEmail, …)
const queue = fakeQueue({ jobs: [receiptJob] })  // queue.plugin instead of queuePlugin; queue.assertDispatched(receiptJob, …)
time.travel('2h')             // process-global: afterEach(() => time.restore())
await withTenant(tenancy, 'acme-test', async () => { … })  // provisions, runs inside, always cleans up
```

Read the exact fake APIs in `@basaltkit/testing`'s `.d.ts`. Registering a fake
next to the real plugin → `PLUGIN_DEPENDENCY` (duplicate name). The real
`queuePlugin` with no driver runs jobs inline (sync) — side effects happen but
nothing is captured.

## Integration against Postgres (validated pattern)

```ts
const hasDb = Boolean(process.env['MY_APP_DATABASE_URL'] ?? process.env['DATABASE_URL'])

describe.skipIf(!hasDb)('invoices (integration)', () => {
  let app: BasaltApp
  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js')   // dynamic: env.ts validates at import
    app = await buildApp({ logLevel: 'silent', dispatchOutbox: async (e) => { sent.push(e) } }).boot()
  })
  afterAll(async () => { await app?.shutdown() })
  // inject through the real stack: app.container.get(FASTIFY).inject({ method, url, headers, payload })
})
```

- Use fresh ids per run (`randomUUID()`) — rows persist between runs.
- Real auth: `POST /auth/register` (202) then `POST /auth/login` →
  `accessToken`; send `authorization: Bearer …` + `x-tenant-id`. Grant
  through `app.container.get(GATE)` with the tenant scope.
- Drain the outbox deterministically with `container.get(OUTBOX).relay()`.
- Vitest does not load `.env`: run with the variables exported
  (`set -a; . ./.env; set +a; pnpm test`) or configure it in CI.
- Full example: `examples/tests/invoice.integration.test.ts`.

### Integration-test hygiene

- Use a **separate test database** (e.g. `<APP>_TEST_DATABASE_URL`), migrated
  once in a vitest `globalSetup` with `prisma migrate deploy`; never point
  tests at the dev database.
- The public auth routes are rate-limited **10 requests/min per IP per route**
  (`authRoutes({ rateLimit })`, enforced by `securityPlugin`). Signing in a
  fresh user per test fails after ten: create users once (`beforeAll`), reuse
  their tokens, or pass `authRoutes({ rateLimit: false })` only in the test
  app build.
- Concurrency: fire the same request N times with `Promise.all` and assert
  exactly one winner (1×201/200 + (N−1)×409), one row, one audit entry, one
  outbox entry — this catches check-then-act races.

### Proving a rollback

Make a write inside the transaction fail and assert nothing committed.
Services hold the singletons they were built with, so a spy on the container's
instance reaches them:

```ts
const audit = app.container.get(AUDIT)
const spy = vi.spyOn(audit, 'record').mockRejectedValueOnce(new Error('audit down'))
const res = await server().inject({ method: 'POST', url: `/invoices/${id}/void`, headers, payload: { reason: 'dup' } })
expect(res.statusCode).toBe(500)
expect(spy).toHaveBeenCalledWith('invoice.voided', expect.anything(), expect.objectContaining({ tx: expect.anything() }))
// re-read with the unscoped client: status unchanged, no outbox row, no event emitted
spy.mockRestore()
```

Or record inside `db.$transaction(async (tx) => { …; throw new Error() })`
within `tenancy.run` and assert the trail has no entry (example test
"rolls the audit entry back").

## Finish line

`pnpm typecheck && pnpm test && pnpm build` (+ `pnpm basalt ai:doctor`).
Delete `tsconfig.tsbuildinfo` first if dependencies changed.
