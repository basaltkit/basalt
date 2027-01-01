# @basaltkit/cache

## 2.0.2

### Patch Changes

- 41adaee: `MemoryCacheDriver` no longer slows down once it is full. A `set` at the cap used to walk every entry; it now costs the same at any size.
  
  - At the default cap of 10,000 entries, a write at the cap went from about 55 µs to under 1 µs. At 100,000 entries with TTLs, it went from 3.7 ms to about 1 µs.
  - `get`, `set` and `delete` are O(1), plus O(log n) for a `set` with a TTL once the cache is full. `flushPrefix` and `flushTags` still visit every entry.
  - Behaviour is unchanged:
    - the same cap;
    - expired entries are still evicted before live ones;
    - otherwise the least recently used entry goes, and `get` counts as a use;
    - TTL and tags work as before.
  - Memory use grows slightly: up to about 10 MB more at 100,000 entries with TTLs.

## 2.0.1

### Patch Changes

- fb85c40: Security hardening (B06, tenant isolation):
  
  - `@basaltkit/tenancy`: tenant ids now follow a canonical grammar (`/^[a-z0-9][a-z0-9_-]{0,62}$/`, `global` reserved). `tenancy.create()` and `MemoryTenantSource.create()/save()` refuse other ids with `InvalidTenantIdError` (`TENANT_ID_INVALID`, 400) before anything is written, so an id cannot smuggle a namespace delimiter into downstream keys. New exports `isValidTenantId`, `assertValidTenantId`, `TENANT_ID_PATTERN`, `RESERVED_TENANT_IDS`; override with `tenancyPlugin({ validateTenantId })` / `new MemoryTenantSource({ validateTenantId })`.
  - `@basaltkit/tenancy`: `tenantScoped(where)` no longer falls back to a `tenantId` found in `where` when no tenant is in context; it throws `TenantRequiredError`. System code pins a tenant with `requireTenantId(id)` or `tenancy.run(id, …)`.
  - `@basaltkit/storage`: with `@basaltkit/tenancy` registered, a disk on the default tenant scope fails closed (`StorageTenantRequiredError`, `STORAGE_TENANT_REQUIRED`, 400) instead of falling back to the bucket root when no tenant is in context. Central disks opt out explicitly with `scope: null` or the new `onMissingScope: 'root'`. A tenant id that is not a single safe path segment is refused (`StorageInvalidScopeError`).
  - `@basaltkit/storage`: `temporaryUrl` lifetimes are capped at 7 days by default (`maxTemporaryUrlTtl` per disk); longer or non-positive lifetimes throw `TemporaryUrlTtlTooLongError` (`STORAGE_TEMPORARY_URL_TTL`, 400). `Disk.temporaryUrl` now always returns a rejected promise instead of throwing synchronously.
  - `@basaltkit/storage-azure`: SAS URLs are capped at 7 days (Azure has no native limit), also when the driver is called directly.
  - `@basaltkit/cache`: the tenant id is encoded in the default scope segment so an id containing `:` cannot address another tenant's keys. Key layout for valid ids is unchanged.
  - `@basaltkit/realtime`: the hub's (tenant, channel) map key is now injective, so a crafted tenant id cannot share another tenant's channel.
  - `@basaltkit/storage` / `@basaltkit/cache`: the fail-closed default no longer depends on plugin order. Whether tenancy is active is checked lazily on every operation, so a disk or cache resolved before `tenancyPlugin` registers still refuses tenant-less access (it used to keep the unscoped fallback for the life of the app).
  - `@basaltkit/realtime`: registering a connection id that is already in use by a different connection unregisters the previous one first, so a reused id never inherits another tenant's subscriptions.

## 2.0.0

### Major Changes

- 416f98d: ## ⚠️ BREAKING — the Redis driver moved to `@basaltkit/cache-redis`
  
  `@basaltkit/cache` hard-depended on `ioredis` — about **1.5 MB** — so every
  consumer installed it, including apps running only the in-memory driver and
  consumers of `@basaltkit/cache-tiered`.
  
  ### Migration
  
  ```bash
  pnpm add @basaltkit/cache-redis ioredis
  ```
  
  ```diff
  +import { redisCache } from '@basaltkit/cache-redis'
  
  -cachePlugin({ driver: 'redis', url: process.env.REDIS_URL })
  +cachePlugin({ driver: redisCache(process.env.REDIS_URL!) })
  ```
  
  `RedisCacheDriver` is re-exported from the new package, so
  `cachePlugin({ driver: new RedisCacheDriver(redis) })` keeps working after
  changing the import.
  
  **Unaffected:** apps using the default in-memory driver, or passing any other
  `CacheDriver` instance. `memory` stays in the core — it needs no client library.
  
  ### What this leaves behind
  
  `CachePluginOptions.driver` is now `'memory' | CacheDriver`, and the `url` option
  is gone with the shorthand that needed it. `@basaltkit/cache` depends on nothing
  but `@basaltkit/core`, and the repo-wide driver-boundary tripwire no longer needs
  it in its allowlist — that KNOWN DEBT entry is deleted, because the debt is paid.

## 1.4.1

### Patch Changes

- f3703a1: `flush()` no longer fails closed in apps without tenancy.
  
  `cachePlugin` correctly gates its `onMissingScope: 'error'` default on tenancy's `tenancy:active` marker, but `flush()` bypassed that and checked the resolved scope directly — so in an app with **no** `tenancyPlugin`, `cache.get()`/`put()` worked while `cache.flush()` always threw `MissingCacheScopeError`. The stated rationale ("would delete EVERY tenant's cache") does not hold when there are no tenants: the prefix is that app's own cache, and clearing it is what `flush()` means.
  
  `flush()` now fails closed when tenancy is active **or** `onMissingScope: 'error'` was set explicitly, so every deliberate fail-closed configuration is preserved and multi-tenant apps are unchanged. `scope: null` (a deliberate global cache) may still always flush. `new Cache(driver, options, tenancyActive?)` takes an optional third argument.

## 1.4.0

### Minor Changes

- 104cfb3: Four cache fixes: glob-injected tenant ids, an unbounded default driver, leaking tag indexes, and `undefined` treated as a miss.
  
  **Advisory — the memory driver is now bounded and the Redis tag layout changed.**
  
  - **Cross-tenant flush via a glob in the tenant id.** `RedisCacheDriver.flushPrefix` interpolated the scope straight into `SCAN MATCH ${prefix}*`. The scope defaults to the raw tenant id, and tenant ids are often user-chosen slugs — a tenant named `a*` matched, and **deleted**, every other tenant's keys under that prefix. Glob metacharacters (`\ * ? [ ] ^`) are now escaped, so a scope is always matched literally.
  - **The default driver was unbounded.** `MemoryCacheDriver` is the default and had no cap, reaping only on `get` — high key cardinality (ids, slugs, query fingerprints) grew until the process died. It is now an LRU bounded at **10 000 entries**, evicting already-expired entries first. Pass `new MemoryCacheDriver({ maxEntries })`, or `Infinity`, to change or remove the cap. Apps holding more than 10 000 live keys in process memory will start seeing evictions — that is the intended bound, but raise it if you were relying on the old behaviour.
  - **Redis tag indexes grew forever.** Tag membership was a plain `SET` that nothing ever removed from: `delete` did not unregister the key, and Redis never reports that a member expired. Tags are now **sorted sets** scored by expiry, expired members are pruned on write, and `delete` removes the key from its tags via a reverse index. The namespace moved from `__tags__:` to `__tagz__:`; the old sets are inert orphans — clear them once with `DEL __tags__:*` after upgrading.
  - **A cached `undefined` was indistinguishable from a miss.** `remember()` with a factory that legitimately returns `undefined` recomputed on every single call, and `put(key, undefined)` wrote the invalid literal `undefined` to Redis. Undefined values now round-trip through an internal marker; `get()` still reports your fallback for them.

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/core@1.3.1

## 1.3.0

### Minor Changes

- a76d591: **Advisory — in multi-tenant apps, cache operations with no resolvable tenant scope now fail CLOSED by default.**
  
  `onMissingScope` defaulted to `'global'`: a `remember()`/`put()` outside request context (a background job, a boot task) silently read and wrote one namespace **shared across all tenants** — a tenant-A value could be served to tenant B. Now, when `@basaltkit/tenancy` is registered (detected via its `tenancy:active` metadata marker), `cachePlugin` defaults `onMissingScope` to `'error'`: such operations throw `MissingCacheScopeError` instead of silently widening.
  
  - **Single-tenant apps (no tenancy plugin) are untouched** — the global namespace keeps working.
  - An explicit `onMissingScope: 'global'` opts back in deliberately, and a custom `scope` function is left alone (its author owns the semantics).
  - `flush()` already always failed closed; reads/writes now match it.
  
  **If a background job starts throwing after upgrading:** wrap it in `runWithContext({ tenant })` for the tenant it serves, or pass `onMissingScope: 'global'` if cross-tenant sharing is genuinely intended.

## 1.2.0

### Minor Changes

- e015e1b: Add stale-while-revalidate to `remember`.

  `cache.remember(key, { ttl, staleFor }, factory)` serves a value fresh for `ttl`, then serves it **stale immediately** for a further `staleFor` window while a single background revalidation refreshes it; only after `ttl + staleFor` does a read block on the factory again. Concurrent stale reads dedupe into one background refresh (same stampede protection as `remember`), and a throwing refresh keeps serving stale until hard expiry instead of surfacing an error.

  - Freshness windows are gated in the Cache layer via an injectable `now` clock (`CacheOptions.now`), independent of driver eviction.
  - Works through `tags(...).remember(...)`; plain `get()` transparently unwraps SWR entries.
  - The plain `remember(key, ttl, factory)` signature is unchanged. New `SwrOptions` type exported.

## 1.1.0

### Minor Changes

- Security: **don't fail open to a shared global namespace when the tenant scope is absent.**
  - **`flush()` now fails closed** (throws `MissingCacheScopeError`) when a tenant-scoped cache resolves no tenant, instead of wiping the entire `basalt:*` namespace across _every_ tenant. A deliberate global cache (`scope: null`) still flushes its whole namespace, and a properly-scoped flush is unchanged.
  - **New `onMissingScope: 'error'`** option makes reads/writes fail closed too when no tenant resolves — recommended for multi-tenant apps, so a per-tenant value cached from a context that lost its tenant can't leak into the shared namespace and be read by another tenant. Default stays `'global'` (previous behavior) for compatibility.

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

### Minor Changes

- be55f2d: `cachePlugin` and `storagePlugin` now accept a custom driver **instance**, not just a built-in shortcut.

  - `cachePlugin({ driver })` accepts `'memory'`, `'redis'`, **or a `CacheDriver` instance** — so `@basaltkit/cache-tiered` (and any custom driver) plugs in directly.
  - A disk in `storagePlugin({ disks })` accepts `{ driver: 'local'|'s3', … }` **or `{ driver: <StorageDriver instance> }`** — so `@basaltkit/storage-gcs`, `@basaltkit/storage-azure` and custom drivers plug in directly.

  Both changes are backward compatible (the string shortcuts still work).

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
