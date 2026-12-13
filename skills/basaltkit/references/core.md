# Core: app, plugins, DI, context, hooks

Package: `@basaltkit/core`. Exports (1.6): `createApp`, `BasaltApp`,
`definePlugin`, `createToken`, `Container`, `ctx`, `tryCtx`,
`runWithContext`, `HookBus`, `ensureMetadata`, `MetadataRegistry`,
`BasaltError` + `ContextUnavailableError`, `UnknownTokenError`,
`CircularDependencyError`, `CaptiveDependencyError`, `PluginDependencyError`,
`ConfigValidationError`, `LifecycleError`, metrics (`MetricsRegistry`,
`Counter`, `Gauge`, `Histogram`), tracing (`Tracer`, `OtlpHttpExporter`, …),
`parseDuration`, `isProductionEnvironment`, `renderDependencyGraph`.

## Application

```ts
// src/app.ts — the composition root. Return the app UNBOOTED.
import { createApp } from '@basaltkit/core'

export function buildApp(options: BuildAppOptions = {}) {
  return createApp({
    plugins: [/* order is not significant: dependsOn sorts them */],
    // config: { 'app:invoice': { … } }  // raw config keyed by plugin name (validated by configSchema)
  })
}

// src/server.ts
const app = await buildApp({ logLevel: env.LOG_LEVEL }).boot()
await app.container.get(FASTIFY).listen({ port: env.PORT, host: env.HOST })
process.once('SIGTERM', async () => { await app.shutdown(); process.exit(0) })
```

`BasaltApp` has `container`, `hooks`, `phase`, `boot()` (once), `shutdown()`
(reverse order, aggregates failures). No `use()`, no `register()`.
`app.container` exists before `boot()` — closures may capture it and resolve
lazily after boot (the pattern for job/schedule handlers, see
events-outbox-queues.md).

## Plugins

```ts
import { definePlugin } from '@basaltkit/core'

export const invoicePlugin = (options: InvoicePluginOptions) =>
  definePlugin({
    name: 'app:invoice',                      // 'basalt:<pkg>' for framework, 'app:<name>' for yours; unique
    dependsOn: ['basalt:events', 'basalt:audit'], // plugin NAMES; boots after them; cycle = boot error
    // configSchema: z.object({...})          // validates createApp({ config: { 'app:invoice': … } })
    register({ container, hooks, config }) {   // bindings + metadata only. No I/O.
      container.singleton(INVOICE_SERVICE, (c) => new InvoiceService(c.get(INVOICE_REPOSITORY)))
    },
    boot({ container, hooks }) {               // connect, subscribe, start
      container.get(EVENTS).on(InvoicePaid, handler)
    },
    async shutdown({ container }) {}            // close what boot opened
  })
```

Rules:
- `register` runs for every plugin before any `boot`: metadata written there
  (guards, enrichers, commands) is visible to every consumer in `boot`.
  Factories are lazy, so `c.get(OTHER)` *inside a factory* is fine; calling
  `container.get(OTHER)` directly in `register` is not.
- Hook subscriptions may go in `register` (the scaffold's demo seed does) or
  `boot`; event-bus subscriptions need the bus, so `boot`.
- Plugin names in `dependsOn` must match exactly (`grep -o "name: 'basalt:[a-z-]*'" node_modules/@basaltkit/<pkg>/dist/*.js`).
- Duplicate plugin names → `PluginDependencyError` (`PLUGIN_DEPENDENCY`).
- A plugin factory (`(options) => definePlugin({...})`) is the norm when it
  needs options.

## Dependency injection

```ts
import { createToken, type Container } from '@basaltkit/core'

export const INVOICE_SERVICE = createToken<InvoiceService>('invoice.service') // typed, symbol-keyed
container.singleton(TOKEN, (c) => …)   // one per app
container.scoped(TOKEN, (c) => …)      // one per request scope (createScope(); the pipeline makes one per request)
container.transient(TOKEN, (c) => …)   // new each get()
container.get(TOKEN)                   // throws UnknownTokenError (DI_UNKNOWN_TOKEN) if unbound
container.has(TOKEN)
container.describe()                   // bindings snapshot; enableGraph()/dependencyGraph() for devtools
```

- Constructor injection: services receive dependencies in their constructor;
  the plugin factory wires them. No decorators, no `reflect-metadata`.
- **Captive dependency**: a singleton factory that resolves a scoped token
  throws `DI_CAPTIVE_DEPENDENCY`. Resolve per use instead:
  `() => (ctx().container as Container).get(SCOPED)`.
- Inside handlers, resolve from the request-scoped container:
  `(ctx().container as Container).get(TOKEN)`. Outside requests (tests,
  scripts, commands): `app.container.get(TOKEN)`.
- Re-binding a token silently replaces it (last `register` wins). To swap a
  dependency in a test, prefer plugin-factory options (`invoicePlugin({ repo })`);
  otherwise a test plugin with `dependsOn: ['app:invoice']` that rebinds the
  token in `register` overrides it. Never rely on this in production code —
  two plugins binding one token is a bug.

## Context (AsyncLocalStorage)

```ts
import { ctx, tryCtx, runWithContext } from '@basaltkit/core'

ctx()          // active RequestContext; throws ContextUnavailableError outside one
tryCtx()       // or undefined
await runWithContext({ tenant: { id: 'acme' }, user: { id: 'ops' } }, async () => { await work() })
```

Fields are added by packages via module augmentation: `requestId`,
`correlationId` (http), `container` (http, optional type), `tenant` (tenancy),
`user` (auth), `apiKey` (auth api keys), `db` (prisma), `onDispose` (http ≥ 2.8,
request-only). Augment for your own fields:

```ts
declare module '@basaltkit/core' {
  interface RequestContext { readOnly?: boolean }
}
```

- Use an `async` callback and `await` inside `runWithContext`; an
  un-awaited lazy Prisma query escapes the context (`PRISMA_TENANT_MISSING`).
- For tenant work outside requests prefer `tenancy.run(id, fn)` over
  `runWithContext` — it also emits `tenancy:switched` (db/cache/storage
  re-attach) and checks the tenant's status.
- Never read `ctx()` at module top level (`ai:doctor` rule
  `context-at-module-scope`).

## Hooks (framework moments) vs events (your domain)

```ts
hooks.on('auth:registered', async ({ user }) => { … }, { priority: 10 }) // returns unsubscribe
await hooks.emit('app:booted', { app })  // awaited in series; failures rethrown after all run
hooks.onAny((name, payload) => { … })
```

Hooks are typed through `interface BasaltHooks` augmentation; each package's
guide lists its hooks (`auth:*`, `permission:*`, `tenancy:*`, `team:*`,
`notification:*`…). Do not create `new HookBus()` in app code — use the app's
(`ai:doctor` rule `detached-hook-bus`). Domain events belong on the
`EventBus` (events-outbox-queues.md).

## Metadata buckets

`ensureMetadata(container).add(bucket, entry)` / `.get<T>(bucket)`. Official
buckets: `http:enrichers`, `http:guards`, `http:guarded-meta`, `http:routes`,
`http:meta-validators`, `http:route-visibility`, `commands`,
`cli:enrichers`, `schedule:entries`, `tenancy:active`, `tenancy:run`. Write in
`register`, read in `boot`.

## Errors

Every framework error extends `BasaltError`, constructed as
`(code, message, { details?, cause?, status? })` — `status` in the options
from **core 1.7**; on core ≤ 1.6 there is no `status` option (check the
installed `.d.ts`) and only the subclass field below works. Codes are semver API. For HTTP-facing errors use
`HttpError(status, code, message, { details?, internalDetails? })` (see
http.md). Domain errors that services throw (and jobs/commands may catch)
extend `BasaltError` with a stable `UPPER_SNAKE` code and declare their HTTP
status as a field — the HTTP pipeline maps any error with a numeric `status`
to `{ error: { code, message, details } }` on every adapter:

```ts
export class CourseNotFoundError extends BasaltError {
  readonly status = 404
  constructor(id: string) { super('COURSE_NOT_FOUND', 'Course not found.', { details: { id } }) }
}
```

Or, on core ≥ 1.7: `new BasaltError('COURSE_NOT_FOUND', 'Course not found.', { status: 404 })`.
`error.status?: number` is typed from 1.7 (an untyped convention before).
