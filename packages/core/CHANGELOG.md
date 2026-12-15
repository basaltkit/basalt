# @basaltkit/core

## 1.7.1

### Patch Changes

- 2d9f690: `UnknownTokenError` names a duplicate package copy (LexFirma B18). When no provider is registered for a token but one IS registered under another token with the same description — two copies of the package that creates it, typically after a dependency pulled another major — the message says so and points at `pnpm why`, instead of suggesting a missing plugin. Token identity is unchanged.

## 1.7.0

### Minor Changes

- 76ec568: `BasaltError` takes an optional `status` (`new BasaltError(code, message, { status: 404, details })`) and types it (`error.status?: number`). The HTTP adapters already mapped any `BasaltError` with a numeric `status` to that status and the standard error body; until now the status could only be set by declaring an untyped `readonly status` field on a subclass (still supported, and it wins over the option). Services can throw HTTP-mappable domain errors without `HttpError`.

## 1.6.0

### Minor Changes

- 7a3fd88: BK-027: one AEAD for secrets at rest. `@basaltkit/core/secret-box` (a new subpath, not re-exported from the main entry) exports `createSecretBox({ keys, info, version, aadFields })` — AES-256-GCM with HKDF-SHA256 keys from a key ring, AAD binding to ordered context fields, no plaintext path — and `SecretBoxError`.
  
  `@basaltkit/auth`'s `SecretBox` (`bka2`) and `@basaltkit/drives`' `DriveSecretBox` (`bkd1`) are now thin wrappers over it. Their public APIs, error classes and codes are unchanged, and existing ciphertexts stay byte-compatible (pinned by golden vectors sealed with the previous implementations). One hardening in drives: `DriveSecretBox.reseal` now authenticates an envelope already on the active key before returning `null`, as auth's box always did, so a tampered current blob is reported instead of vouched for.

## 1.5.0

### Minor Changes

- e54b7b1: New `isProductionEnvironment(nodeEnv?)` — the single, fail-closed `NODE_ENV` policy shared by every Basalt package (framework audit FA-013). Only an explicit `NODE_ENV=development` or `test` is non-production; unset, empty, `staging` or a typo count as production (also on a runtime without `process`). `@basaltkit/env`, `@basaltkit/auth`, `@basaltkit/mailer` and `@basaltkit/queue` now all use it, so they can no longer disagree about what an unset `NODE_ENV` means.

## 1.4.0

### Minor Changes

- 7363b76: Structured error details — a machine-readable payload on HTTP errors (BK-021).
  
  An error body was `{ error: { code, message } }`, so any data the UI had to act on (which checks failed, how much quota is left, the conflicting field, the current version behind a 409) had to be smuggled into the human-readable message — apps ended up parsing `Checks failed: A, B`.
  
  - **http** — `new HttpError(status, code, message, options?)` takes `HttpErrorOptions` = `{ details?: Record<string, unknown>; cause?: unknown }`. An options object rather than a fourth positional argument, so later additions do not keep widening the signature; the three-argument form is unchanged and adds no `details` key. `toErrorResponse` serializes a sanitised copy as `error.details`, so **fastify, express and hono serve the identical body** (covered by a new `errorDetailsParitySuite` the three adapter packages run).
  - **core** — `BasaltError`'s third argument is now `BasaltErrorOptions` (`ErrorOptions` + `details`), and instances expose `error.details`. Domain packages that throw a `BasaltError` with a numeric `status` (auth, permissions, files, …) can therefore carry details too, and the HTTP serializer picks them up from both. Core never sanitises: it keeps the object exactly as given.
  - **Security rules (documented in the http README, `@basaltkit/core`'s Errors section and the Core concepts guide).** `details` reaches the client verbatim, so the neutral serializer bounds it via the exported `sanitizeErrorDetails` (+ `MAX_ERROR_DETAILS_BYTES` = 4096, `MAX_ERROR_DETAILS_DEPTH` = 8): plain JSON data only (a `Date` becomes its ISO string); functions, symbols, `undefined`, BigInt, `NaN`/`Infinity`, `Error`s, `Map`/`Set`/`RegExp`, typed arrays and class instances are stripped rather than rejected (a serialisation slip must not turn a handled 422 into a 500); a dropped array element becomes `null`; a `__proto__` key is never copied; cycles and nesting past the depth cap are dropped; and a payload over 4 KiB of serialised JSON is dropped **whole**, so an error can never become an exfiltration or amplification channel. Only errors explicitly constructed with `details` ever have any — an unexpected exception is still the neutral `500 INTERNAL_ERROR` with nothing attached, and a framework-raised 4xx never grows one. Never put secrets or internals in it.
  - The `RequestValidationError` body is untouched: still exactly `{ code, message, part, issues }`, with no `details` key.
  - **sdk** — `BasaltClientError.errorDetails` returns the server's `error.details` (or `undefined`), instead of making callers dig through `error.details.error.details`; new exported `BasaltErrorBody` type for the full body shape.

## 1.3.2

### Patch Changes

- b0cc59f: Close documentation drift where the docs promised more than the code delivered.
  
  - **exports:** new `exports.stream(definition, data, format, { chunkSize? })` renders CSV/TSV/JSON/NDJSON incrementally — rows are pulled one at a time from an array or `AsyncIterable` and the file is emitted as an `AsyncIterable<Buffer>` in ~64 KiB chunks (byte-identical to `run()`), so memory stays bounded for large datasets. Formatters opt in with the new optional `ExportFormatter.renderStream()`; buffer-only formatters (XLSX, PDF) are rejected with `ExportNotStreamableError` (`EXPORT_NOT_STREAMABLE`, 400). Adds `exports.streamableFormats()`. The README no longer claims that `run()` avoids loading everything into memory: it buffers by design.
  - **exports-xlsx:** README states that the XLSX formatter is buffer-only.
  - **backup:** README no longer calls dump artifacts "immutable" (they are plain `disk.put()` writes); documents how to get immutability with bucket versioning + S3 Object Lock as the application's responsibility.
  - **comments:** README mention-notification example uses the real `notifier.notify(recipient, definition, data)` API instead of a non-existent `notifications.to(...).send(...)`.
  - **search:** README documents every driver — including `@basaltkit/search-postgres` and `@basaltkit/search-elasticsearch`.
  - **core:** README explains that `runWithContext` must await lazy thenables (Prisma queries) inside an async callback, otherwise they execute outside the context (`PRISMA_TENANT_MISSING`).
  - **testing:** README documents `withTenant` and lists the fakes that are not provided yet.

## 1.3.1

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.

## 1.3.0

### Minor Changes

- 8a3e92a: `HookBus.emit` now isolates handlers — one failure no longer starves the rest.
  
  Previously the first throwing handler aborted the chain: later handlers and every `onAny` observer (the audit trail, devtools) silently never ran, and the raw error propagated into the emitting domain code. `emit` now runs **every** handler and every `onAny` observer (same contract as `EventBus.emit`), then surfaces failures: a single failure rethrows the original error unchanged; several become an `AggregateError`. Nothing is swallowed — a failing hook still fails the emitter — but the audit trail can no longer have holes. Only code relying on a throwing hook *preventing subsequent handlers from running* is affected; no such usage exists in the ecosystem (verified by sweep).

## 1.2.0

### Minor Changes

- c6f661c: Fail-loud captive-dependency guard in the Container.
  
  A `singleton` factory that resolved a `scoped` token used to capture it silently: the singleton is memoized on its owning container and outlives every scope, so ONE request's scoped instance became part of an app-wide service and was served to every later request. The container now throws the new `CaptiveDependencyError` (`code: 'DI_CAPTIVE_DEPENDENCY'`, exported from the barrel) the moment a scoped token is resolved while a singleton build is in flight — naming both tokens and pointing at the fix (resolve the scoped service at use time, e.g. from `ctx().container`, not at construction).
  
  The check is O(1) and allocation-free on the hot path (an integer counter incremented per singleton build plus one compare per scoped resolution; micro-benched at no measurable cost). Legitimate graphs are untouched — singleton→singleton/transient, scoped→singleton, and a singleton deliberately managing its own `createScope()` all behave exactly as before.

## 1.1.1

### Patch Changes

- c305a67: Security hardening from a deep adversarial audit of this release's new components.

  - **dashboard (CRITICAL):** `brandingStyleSheet`/`brandingCssVars` now strictly validate custom-property names and values and drop anything that could break out of the `<style>` element — closes a tenant-controlled stored-XSS/CSS-injection vector in the white-label shell. Analytics `subscriptionMrr` uses `Number.isFinite` so `NaN`/`Infinity` prices can't poison MRR.
  - **auth:** the WebAuthn registration challenge is now bound to its subject — `finishRegistration` throws `WEBAUTHN_SUBJECT_MISMATCH` unless the `userId` matches the one `startRegistration` was called with (prevents binding a passkey to another account), rejects a duplicate credential id (`PASSKEY_EXISTS`) instead of overwriting, namespaces registration vs authentication challenges, validates the credential id type, and the in-memory challenge store now purges expired entries + caps size. **`WebAuthnChallengeStore` now stores/returns `StoredChallenge` objects** (was a bare string).
  - **tenancy:** custom-domain `verify`/`instructions`/`remove` are now tenant-scoped (`DomainForbiddenError`); a shared `normalizeDomain` (lowercase/port/trailing-dot/IDNA) is used by registration, lookup AND the Host resolver; `MemoryDomainStore.add` rejects duplicates atomically; `verify(tenantId, domain, { force })` re-checks DNS and **revokes** on failure (dangling-domain defence); new `findByVerifiedDomain` helper wires only verified domains into `TenantSource.findByDomain`.
  - **prisma:** `readReplica` gains `extend` (apply the same extension to primary AND every replica — prevents an un-scoped replica leaking all tenants) and routes `$queryRaw`/`$queryRawUnsafe` to the **primary by default** (opt back in with `rawReadsOnReplica`). `ShardRouter` defensively copies its shards.
  - **http:** SSE `encodeSseEvent` strips CR/LF/NUL from `id`/`event` (event-stream injection) and splits `data` on all line terminators; `send()` now returns a boolean backpressure signal.
  - **core:** `renderDependencyGraph` escapes token descriptions so a label can't break out of / inject HTML into the Mermaid node.

## 1.1.0

### Minor Changes

- fd5b55c: Add DI-graph devtools on the container. `container.describe()` returns a static
  snapshot of every reachable binding (token, lifetime, whether it's been built).
  `container.enableGraph()` turns on passive dependency-graph recording (off by
  default — zero overhead); `container.dependencyGraph()` then returns the
  `A depends on B` edges observed during real resolutions, and
  `renderDependencyGraph(graph)` renders it as Mermaid for docs or debugging.

## 1.0.5

### Patch Changes

- Lockstep 1.0.5 release. No code changes in this package; it moves with the
  ecosystem-wide durable/Redis backend expansion (tenancy, events outbox,
  webhooks, rate-limiting, idempotency). Internal `@basaltkit/*` dependencies now
  use caret ranges (`workspace:^`).

## 1.0.0

### Major Changes

- **First stable release.** The public API is now covered by semantic versioning: breaking changes only in a new major, features in a minor, fixes in a patch. No functional change from 0.32.0 — this release marks the stability commitment across the `@basaltkit/*` ecosystem.

## 0.24.0

## 0.23.0

## 0.22.0

## 0.21.0

## 0.20.0

## 0.19.0

## 0.18.0

## 0.17.0

## 0.16.0

## 0.15.0

## 0.14.0

## 0.13.0

## 0.12.0

## 0.11.0

## 0.10.0

## 0.9.0

## 0.8.1

## 0.8.0

## 0.7.0

## 0.6.0

## 0.5.1

## 0.5.0

## 0.4.0

## 0.3.0

### Minor Changes

- 8a0ccbc: Observability (M2):

  - `@basaltkit/core`: zero-dependency metrics primitives — `Counter`, `Gauge`, `Histogram` and a `MetricsRegistry` that renders the Prometheus text exposition format (labels, cumulative buckets, sum/count).
  - `@basaltkit/fastify`: `metricsPlugin` exposes a Prometheus `/metrics` endpoint and auto-instruments HTTP requests (`http_requests_total`, `http_request_duration_seconds`, `http_requests_in_flight`), labelling by route template to keep cardinality bounded. The registry is resolvable via the `METRICS` token for app metrics.

- 7b92e25: Reliability & tracing:

  - `@basaltkit/events`: transactional **outbox** for at-least-once delivery to external systems — `Outbox`, `MemoryOutboxStore`, `outboxPlugin` (capture domain events tenant-scoped, relay on an interval with retry/backoff and a dead-letter ceiling).
  - `@basaltkit/core`: dependency-free **distributed tracing** — W3C trace-context (`parseTraceparent`/`formatTraceparent`), `Tracer`/`Span`, and an **OTLP/HTTP JSON exporter** that talks to any OpenTelemetry collector (`OtlpHttpExporter`), plus `ConsoleSpanExporter`/`InMemorySpanExporter`.
  - `@basaltkit/fastify`: `tracingPlugin` — continues an inbound trace, records a server span per request (labelled by route template) with HTTP attributes and status, echoes `traceparent`, and exports.

## 0.1.0

### Minor Changes

- Initial public release of the Basalt ecosystem — a batteries-included,
  self-hosted toolkit for building SaaS applications on Node.js with Fastify,
  Prisma, Zod and TypeScript.

  Included in 0.1.0:

  - **Foundation**: core (DI container, plugin lifecycle, AsyncLocalStorage
    context, hooks), config, env, events, logger.
  - **Infrastructure**: fastify adapter (typed routes, enrichers, guards),
    prisma (tenant-scoping extension, per-tenant client pool), cache, queue,
    scheduler, storage, mailer, cli.
  - **SaaS domain**: tenancy (resolvers, per-request context, hooks), auth
    (password hashing, JWT with refresh rotation + reuse detection, sessions),
    permissions (roles, wildcards, policies, tenant scoping), subscriptions
    (plans, trials, feature limits, gateway drivers, idempotent webhooks),
    audit, activity, notifications.
  - **Developer experience**: testing (createTestApp, mail/queue fakes, time
    travel), create-basalt, sdk (typed client from Zod endpoints),
    generator (basalt make).
  - **Admin/product**: admin and dashboard (headless engines), admin-react
    (React binding).

  This is an early, pre-1.0 release: APIs may change before 1.0, and several
  stores ship in-memory (see KNOWN_LIMITATIONS.md).
