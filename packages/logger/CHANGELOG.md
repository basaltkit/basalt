# @basaltkit/logger

## 1.4.0

### Minor Changes

- 5b3c1ad: Request-failure reports go to the app's logger and carry the request id, on every adapter.
  
  - `HttpErrorReport.requestId`: a failure inside a route reports the request's `x-request-id` (inbound or generated), so the log line joins the client's report; `reportHttpError` writes it as a field. New `requestIdOf(reply)`.
  - Default sink: `loggerPlugin` offers the app's `LOGGER` under the new `HTTP_LOG_SINK` metadata bucket (`'http:log-sink'`), and the adapters resolve their reporter at boot with the new `resolveErrorReporter(container, onError)`: an explicit `onError` still wins; otherwise 4xx (`warn`) and 5xx (`error`) reports land in the app's structured, redacted log instead of the console. Apps without `loggerPlugin` keep the previous fallback (Fastify's real logger, else the console).
  
  Behaviour change: apps with `loggerPlugin` and no `onError` no longer print `[basalt:http] request …` lines to the console; those records now come through their logger, at its level.

### Patch Changes

- Updated dependencies [76ec568]
  - @basaltkit/core@1.7.0

## 1.3.0

### Minor Changes

- fb85c40: Security: default log redaction now walks every logged object and child binding recursively (any depth, arrays, logged errors including `cause` and `AggregateError` members, `toJSON()` carriers such as axios headers, and class instances; cycle-safe and bounded) and matches secret-bearing key names case- and separator-insensitively, so API-key headers, response `set-cookie`, snake_case OAuth tokens and stored credentials such as `passwordHash`, `mfaSecret` and `client_secret` no longer reach the logs. Class instances under the top-level `req`/`res` keys are left to their serializers.
  
  Behaviour change: fields whose normalised name matches a secret name or suffix now log as `[REDACTED]` at any depth — including `sessionId`, `csrfToken`, `tokens`, `apiKeys`, `recoveryCodes` and `*Key`-style secrets (`signingKey`, `encryptionKey`). Nesting beyond 10 levels logs as `[Truncated]`, cycles as `[Circular]`.

## 1.2.2

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/core@1.3.1

## 1.2.0

### Minor Changes

- Broaden default log redaction to cover `accessToken`/`refreshToken`/`cookie`/`mfaCode`/… at the top level and one level deep (was exact-key `token` only).

## 1.1.0

### Minor Changes

- `LoggerOptions.level` is now the typed union **`LogLevel`** instead of a
  free-form string, so an invalid level fails to compile instead of silently
  misbehaving. Exposes **`LOG_LEVELS`** (the runtime array — `'fatal' | 'error' |
  'warn' | 'info' | 'debug' | 'trace' | 'silent'`) and the **`LogLevel`** type,
  so apps can type their own option and build a validator with
  `z.enum(LOG_LEVELS)`. `'silent'` is now included (it wasn't in Pino's `Level`).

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

### Patch Changes

- @basaltkit/core@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/core@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/core@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/core@0.21.0

## 0.20.0

### Patch Changes

- @basaltkit/core@0.20.0

## 0.19.0

### Patch Changes

- @basaltkit/core@0.19.0

## 0.18.0

### Patch Changes

- @basaltkit/core@0.18.0

## 0.17.0

### Patch Changes

- @basaltkit/core@0.17.0

## 0.16.0

### Patch Changes

- @basaltkit/core@0.16.0

## 0.15.0

### Patch Changes

- @basaltkit/core@0.15.0

## 0.14.0

### Patch Changes

- @basaltkit/core@0.14.0

## 0.13.0

### Patch Changes

- @basaltkit/core@0.13.0

## 0.12.0

### Patch Changes

- @basaltkit/core@0.12.0

## 0.11.0

### Patch Changes

- @basaltkit/core@0.11.0

## 0.10.0

### Patch Changes

- @basaltkit/core@0.10.0

## 0.9.0

### Patch Changes

- @basaltkit/core@0.9.0

## 0.8.1

### Patch Changes

- @basaltkit/core@0.8.1

## 0.8.0

### Patch Changes

- @basaltkit/core@0.8.0

## 0.7.0

### Patch Changes

- @basaltkit/core@0.7.0

## 0.6.0

### Patch Changes

- @basaltkit/core@0.6.0

## 0.5.1

### Patch Changes

- @basaltkit/core@0.5.1

## 0.5.0

### Patch Changes

- @basaltkit/core@0.5.0

## 0.4.0

### Patch Changes

- @basaltkit/core@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [8a0ccbc]
- Updated dependencies [7b92e25]
  - @basaltkit/core@0.3.0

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

### Patch Changes

- Updated dependencies
  - @basaltkit/core@0.1.0
