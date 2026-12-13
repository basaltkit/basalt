# HTTP: routes, validation, guards, edge plugins

Packages: `@basaltkit/http` (neutral contract) + one adapter:
`@basaltkit/fastify` (`fastifyPlugin`, `FASTIFY`), `@basaltkit/express`
(`expressPlugin`), `@basaltkit/hono` (`honoPlugin`). Adapters re-export
`route`, `HttpError`, `RequestValidationError`, `RouteGuard`,
`RequestEnricher` and the edge plugins. Features must work on **every**
adapter: write against `@basaltkit/http` types, never against Fastify's
request/reply (`request.raw` is an escape hatch, not a pattern).

## Defining a route

```ts
import { ctx, type Container } from '@basaltkit/core'
import { HttpError, route } from '@basaltkit/fastify'
import { z } from 'zod'

const service = () => (ctx().container as Container).get(INVOICE_SERVICE)

export const invoiceRoutes = [
  route({
    method: 'POST',                       // GET | POST | PUT | PATCH | DELETE | HEAD | OPTIONS
    url: '/invoices/:id/lines',
    params: z.object({ id: z.string().min(1) }),
    query: z.object({ dryRun: z.coerce.boolean().default(false) }),  // query values are strings: coerce
    body: z.object({ description: z.string().min(1), amountCents: z.number().int().positive() }),
    response: { 201: LineSchema },        // OpenAPI/SDK metadata only — NOT validated at runtime
    meta: { auth: true, can: 'invoices:update' },
    async handler({ params, query, body, request, reply }) {   // all typed from the schemas
      const line = await service().addLine(params.id, body, query.dryRun)
      return reply.code(201).send(line)   // or just `return value` for 200
    },
  }),
]
```

Registration is explicit — no file discovery:
`fastifyPlugin({ routes: [...invoiceRoutes, ...authRoutes()] })`.

Pipeline per request: context (requestId, scoped container) → **enrichers**
(tenancy sets `ctx().tenant`, auth sets `ctx().user`, prisma sets `ctx().db`)
→ **guards** (read `route.meta`, throw to reject) → **validation**
(`safeParse` of params/query/body → `400 HTTP_VALIDATION` with
`{ error: { code, message, part, issues[] } }`) → handler → response.
Note guards run **before** validation: an unauthorized caller gets 401/403
even with an invalid body. Exception: a `meta.can` resource requirement
parses params/query/body itself before calling its loader, so on those routes
invalid input answers 400 after the RBAC part of the check.

Use Zod 4 (`import { z } from 'zod'`); never `zod/v3` — OpenAPI and MCP input
are generated from the schemas. Keep schema transforms pure (resource loaders
run them too).

## Security meta keys (each enforced by the plugin that claims it)

| `meta` | Enforced by | Failure |
| --- | --- | --- |
| `auth: true` | `authPlugin` | 401 `AUTH_REQUIRED` |
| `can: 'perm' \| ['a','b'] \| { permission, resource }` | `permissionsPlugin` | 403 `PERMISSION_DENIED` (401 if anonymous) |
| `teamRole: 'admin'` | `teamsPlugin` | 403 `TEAM_ROLE_REQUIRED` / `TEAM_NOT_A_MEMBER` |
| `scopes: ['x:read']` | `apiKeysPlugin` | 403 `SCOPE_REQUIRED` |
| `subscribed: 'pro'`, `feature: 'exports'` | `subscriptionsPlugin` | 402 |
| `tenant: true \| false \| 'never'` | `tenancyPlugin` (requirement, not a guard) | 404 — **ignored** (no boot error) when tenancyPlugin is not registered, e.g. in a `createTestApp` without it |
| `mfa: true`, `account: true` | `authPlugin` | 401/403 |
| `rateLimit: { limit, windowMs }` | `securityPlugin` rate limiter | 429 |
| `responseHeaders: { … }` | adapter | boot error if invalid |
| `mcp: true` | `@basaltkit/mcp` | (exposes the route as an MCP tool) |

Declaring a guarded key without registering its plugin refuses the **boot**
(`UnguardedRouteMetaError`, `HTTP_UNGUARDED_ROUTE_META`). Fix by registering
the plugin, never by `allowUnguardedMeta` (reserved for deployments that
authenticate at an outer edge, decided by the user). Unknown/misspelt keys
compile (open index signature) — double-check spelling against the table.

## Errors

```ts
throw new HttpError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.')
throw new HttpError(422, 'CHECKS_FAILED', 'Some checks failed.', {
  details: { failed: ['age'] },              // public, sanitised, ≤ 4 KiB, plain JSON
  internalDetails: { upstream: reply },      // only to the error reporter, never to clients
})
```

Body shape everywhere: `{ error: { code, message, details? } }`. Unknown
errors become 500 without leaking the message. Domain packages throw
`BasaltError` subclasses with a `status`; codes are stable API — assert on
`res.json().error.code` in tests.

## Writing a guard / enricher (your own cross-cutting rule)

Enrichers **build** context; guards **decide** and throw. Contribute both in
`register` through the metadata buckets — they then run on every adapter and
in MCP tool calls. Full validated example:
`examples/src/plugins/read-only-mode.plugin.ts`.

```ts
const guard: RouteGuard = ({ route, context, request, container }) => {
  if (route.meta?.['approved'] === true && !context.approved) {
    throw new HttpError(403, 'APPROVAL_REQUIRED', 'This action needs approval.')
  }
}
ensureMetadata(container).add('http:guards', guard)
ensureMetadata(container).add('http:guarded-meta', 'approved') // only if it enforces a SECURITY key
```

Guards must be cheap and fail closed. An enricher that acquires something
returns a disposer (`return () => lease.release()`); `ctx().onDispose` exists
only on HTTP request contexts — check before calling.

## Adapter options (fastifyPlugin; express/hono mirror them)

`routes`, `fastify` (native options, e.g. `{ logger: … }`), `trustProxy`,
`notFound`, `onError` (`({ error, status, code, method, url }) => …`),
`allowUnguardedMeta`. Default reporter, by version:

- **http/adapters ≥ 3.2 + logger ≥ 1.4:** `loggerPlugin` offers the app logger
  (`HTTP_LOG_SINK`), and the adapters report there — 4xx `warn`, 5xx `error`,
  with `requestId` — no wiring needed. `onError` still wins.
- **≤ 3.1:** the console (`httpErrorReporter()` from `@basaltkit/http`, not
  re-exported by the adapters): 5xx `request failed`, **every 4xx** `request
  rejected`, and no `requestId`. Route it to your logger:

```ts
fastifyPlugin({
  routes,
  onError: ({ error, status, code, method, url }) => {
    const logger = app.container.get(LOGGER)
    if (status >= 500) logger.error({ err: error, status, code, method, url }, 'request failed')
    else logger.warn({ status, code, method, url }, 'request rejected')
  },
})
```

## Edge plugins (framework-neutral, from `@basaltkit/http` or re-exported by the adapter)

- `securityPlugin({ rateLimit: { limit, windowMs }, cors: { origin: [...], credentials }, headers })`
  — secure headers on by default; with replicas pass a shared rate-limit
  `store` (`RedisRateLimitStore`).
- `healthPlugin({ checks: { db: async () => ({ ok: true }) }, livePath, readyPath })`
  — `/livez`, `/readyz` (503 + per-check booleans). Needs an adapter
  registered (resolves `HTTP_SERVER` at boot).
- `metricsPlugin({ path })` (`/metrics`, Prometheus), `tracingPlugin({ serviceName, exporter })`.
- `openapiPlugin({ info: { title, version }, path, tags })` — built from the
  route schemas.
- `idempotencyPlugin({ store })` — `Idempotency-Key` replay for unsafe methods.
- Uploads: `upload()` body + `@basaltkit/files`; streaming: `sse()`, `stream`;
  webhooks needing the raw bytes: `rawBody()`. Read the `.d.ts` before use.

Do not expose `/metrics` and `/readyz` publicly.
