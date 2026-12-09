# @basaltkit/dashboard

## 1.5.0

### Minor Changes

- f1540f2: `Kpi` gains optional `key`, `href`, `change`, `better` and `trend`, so a KPI card can be clickable, show its period-over-period change and draw a sparkline. `buildOverview` keys every KPI (`mrr`, `arr`, `active`, `trialing`, `pastDue`, `churn`, `failedJobs`) and accepts `previous`, `previousChurn`, `links` and `trends` to fill them; past-due, churn and failed jobs are marked `better: 'down'`. New `changeTone(change, better)` maps a change to `positive` / `critical` / `default`. Existing output only gains the `key` field.

## 1.4.6

### Patch Changes

- 8af28a1: Dependency moves only. The `@basaltkit/http` dependency moves to `^3.0.0` (`api-keys-ui`, `cli`, `comments`, `drives`, `files`, `inbound-mail`, `teams`, `teams-ui`); `activity` moves `@basaltkit/tenancy` to `^4.0.0`, `backup` moves `@basaltkit/prisma` to `^4.0.0` and `dashboard` moves `@basaltkit/subscriptions` to `^6.0.0` (types only). Each is an ordinary dependency used as a private copy: these packages build routes, escape HTML or read the request context through it, and share no container token, error class or `RouteMeta` augmentation with the app, so their routes run on either line at runtime. No API change.
  
  On an app still on `@basaltkit/fastify` 2.6 / `http` 2.8, a caret update of one of these installs a second, private copy of the new line next to the app's. Mixed lines are tested at runtime only: upgrade with the whole set (`pnpm basalt update`), see https://basaltkit-docs.pages.dev/guide/whats-new#upgrading-since-1-13.
- Updated dependencies [86fea74]
  - @basaltkit/subscriptions@6.0.0

## 1.4.5

### Patch Changes

- Updated dependencies [e53db52]
  - @basaltkit/subscriptions@5.0.0

## 1.4.4

### Patch Changes

- Updated dependencies [fb85c40]
  - @basaltkit/subscriptions@4.0.0

## 1.4.3

### Patch Changes

- Updated dependencies [36ab1a1]
- Updated dependencies [36ab1a1]
- Updated dependencies [36ab1a1]
- Updated dependencies [d5ca076]
  - @basaltkit/admin@2.0.0
  - @basaltkit/subscriptions@3.0.0

## 1.4.2

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/admin@1.0.2
  - @basaltkit/subscriptions@2.8.1

## 1.4.0

### Minor Changes

- c305a67: Security hardening from a deep adversarial audit of this release's new components.

  - **dashboard (CRITICAL):** `brandingStyleSheet`/`brandingCssVars` now strictly validate custom-property names and values and drop anything that could break out of the `<style>` element — closes a tenant-controlled stored-XSS/CSS-injection vector in the white-label shell. Analytics `subscriptionMrr` uses `Number.isFinite` so `NaN`/`Infinity` prices can't poison MRR.
  - **auth:** the WebAuthn registration challenge is now bound to its subject — `finishRegistration` throws `WEBAUTHN_SUBJECT_MISMATCH` unless the `userId` matches the one `startRegistration` was called with (prevents binding a passkey to another account), rejects a duplicate credential id (`PASSKEY_EXISTS`) instead of overwriting, namespaces registration vs authentication challenges, validates the credential id type, and the in-memory challenge store now purges expired entries + caps size. **`WebAuthnChallengeStore` now stores/returns `StoredChallenge` objects** (was a bare string).
  - **tenancy:** custom-domain `verify`/`instructions`/`remove` are now tenant-scoped (`DomainForbiddenError`); a shared `normalizeDomain` (lowercase/port/trailing-dot/IDNA) is used by registration, lookup AND the Host resolver; `MemoryDomainStore.add` rejects duplicates atomically; `verify(tenantId, domain, { force })` re-checks DNS and **revokes** on failure (dangling-domain defence); new `findByVerifiedDomain` helper wires only verified domains into `TenantSource.findByDomain`.
  - **prisma:** `readReplica` gains `extend` (apply the same extension to primary AND every replica — prevents an un-scoped replica leaking all tenants) and routes `$queryRaw`/`$queryRawUnsafe` to the **primary by default** (opt back in with `rawReadsOnReplica`). `ShardRouter` defensively copies its shards.
  - **http:** SSE `encodeSseEvent` strips CR/LF/NUL from `id`/`event` (event-stream injection) and splits `data` on all line terminators; `send()` now returns a boolean backpressure signal.
  - **core:** `renderDependencyGraph` escapes token descriptions so a label can't break out of / inject HTML into the Mermaid node.

## 1.3.0

### Minor Changes

- 76f36f2: White-label branding: a `Branding` model (product name, logo, favicon, colours,
  support links) with a per-tenant `BrandingStore`. `resolveBranding` merges a
  tenant's overrides over a default brand (deep-merging colours/cssVars),
  `brandingCssVars`/`brandingStyleSheet` turn it into CSS custom properties the
  shell injects, and `Dashboard` now carries `branding` — its title defaults to
  `branding.productName`. Pure and browser-safe.

## 1.2.0

### Minor Changes

- 8f8685b: Analytics: `mrrMovement(previous, current, plans)` decomposes the change in MRR
  between two subscription snapshots into the standard SaaS bridge — new,
  reactivation, expansion, contraction and churned — with the invariant
  `new + reactivation + expansion − contraction − churned === net`. Yearly prices
  are normalized to monthly; trials and custom-priced plans contribute 0.
  `growth(previous, current)` and `change(a, b)` give period-over-period deltas and
  ratios for the headline metrics. All pure and browser-safe (types-only import of
  `@basaltkit/subscriptions`).

## 1.1.0

### Minor Changes

- 19ba769: Add the ready-made dashboard model: `buildOverview` and `standardDashboard`.

  - **`buildOverview(input)`** assembles a full Overview view-model from one snapshot — billing metrics + optional churn (`activeAtStart`) + optional queue health — into `kpis` (each with a semantic `tone`: `positive`/`warning`/`critical`), plus `byPlan`, `byStatus`, `queue`, and `topEvents` breakdowns. Browser-safe (types-only subscriptions import).
  - **`standardDashboard(options)`** assembles the conventional layout — Overview → resources → Queues → Audit — with labels and icon hints, over the existing section builders.

  A shell renders the model directly; the `apps/admin-demo` reference app now renders every section kind (metrics/resource/queue/audit) from it.

### Patch Changes

- Updated dependencies [3125a96]
  - @basaltkit/subscriptions@2.3.0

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

- @basaltkit/admin@0.24.0
- @basaltkit/subscriptions@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/admin@0.23.0
- @basaltkit/subscriptions@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/admin@0.22.0
- @basaltkit/subscriptions@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/admin@0.21.0
- @basaltkit/subscriptions@0.21.0

## 0.20.0

### Patch Changes

- @basaltkit/admin@0.20.0
- @basaltkit/subscriptions@0.20.0

## 0.19.0

### Patch Changes

- @basaltkit/admin@0.19.0
- @basaltkit/subscriptions@0.19.0

## 0.18.0

### Patch Changes

- @basaltkit/admin@0.18.0
- @basaltkit/subscriptions@0.18.0

## 0.17.0

### Patch Changes

- @basaltkit/admin@0.17.0
- @basaltkit/subscriptions@0.17.0

## 0.16.0

### Patch Changes

- @basaltkit/admin@0.16.0
- @basaltkit/subscriptions@0.16.0

## 0.15.0

### Patch Changes

- @basaltkit/admin@0.15.0
- @basaltkit/subscriptions@0.15.0

## 0.14.0

### Patch Changes

- @basaltkit/admin@0.14.0
- @basaltkit/subscriptions@0.14.0

## 0.13.0

### Patch Changes

- @basaltkit/admin@0.13.0
- @basaltkit/subscriptions@0.13.0

## 0.12.0

### Patch Changes

- @basaltkit/admin@0.12.0
- @basaltkit/subscriptions@0.12.0

## 0.11.0

### Patch Changes

- @basaltkit/admin@0.11.0
- @basaltkit/subscriptions@0.11.0

## 0.10.0

### Patch Changes

- @basaltkit/admin@0.10.0
- @basaltkit/subscriptions@0.10.0

## 0.9.0

### Patch Changes

- @basaltkit/admin@0.9.0
- @basaltkit/subscriptions@0.9.0

## 0.8.1

### Patch Changes

- @basaltkit/admin@0.8.1
- @basaltkit/subscriptions@0.8.1

## 0.8.0

### Patch Changes

- @basaltkit/admin@0.8.0
- @basaltkit/subscriptions@0.8.0

## 0.7.0

### Patch Changes

- @basaltkit/admin@0.7.0
- @basaltkit/subscriptions@0.7.0

## 0.6.0

### Patch Changes

- @basaltkit/admin@0.6.0
- @basaltkit/subscriptions@0.6.0

## 0.5.1

### Patch Changes

- @basaltkit/subscriptions@0.5.1
- @basaltkit/admin@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies [ec514e5]
  - @basaltkit/subscriptions@0.5.0
  - @basaltkit/admin@0.5.0

## 0.4.0

### Patch Changes

- @basaltkit/subscriptions@0.4.0
- @basaltkit/admin@0.4.0

## 0.3.0

### Patch Changes

- d0c1436: Make @basaltkit/dashboard browser-safe. computeBillingMetrics no longer imports
  @basaltkit/subscriptions at runtime (which transitively pulled @basaltkit/fastify
  and @basaltkit/core's top-level AsyncLocalStorage) — the subscriptions imports are
  now type-only and planPrice is inlined. Public API unchanged; the package now
  bundles cleanly into a browser admin.
  - @basaltkit/subscriptions@0.3.0
  - @basaltkit/admin@0.3.0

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
  - @basaltkit/admin@0.1.0
  - @basaltkit/subscriptions@0.1.0
