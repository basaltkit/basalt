# @basaltkit/notifications

## 2.2.0

### Minor Changes

- 6fdc0fa: Delivery status and WhatsApp templates (LexFirma round 3):
  - `SmsSender.send()` may return `{ id }`. The report's `sent` entry and `notification:sent` carry it as `providerId`. `NotificationChannel.send` may return a `ChannelReceipt`.
  - `SmsChannel` / `whatsappChannel` take `statusCallback` (a URL or a function) and messages take `template: { name, language?, variables? }`. Both are passed to the sender (`SmsSendInput`). A message with neither body nor template throws `SmsMessageEmptyError`.
  - `notificationsPlugin({ throttle })` accepts a shared `ThrottleStore`.
  - `inAppRoutes({ dates: 'iso' })` writes `at` and `readAt` as ISO strings. The default is still epoch milliseconds.

### Patch Changes

- Updated dependencies [6fdc0fa]
  - @basaltkit/http@3.4.1

## 2.1.0

### Minor Changes

- 2d9f690: Web Push, a throttle per recipient, and the tenant on the send hooks. `webPushChannel({ vapid, subscriptions })` delivers to the recipient's browsers with the Web Push protocol — payload encrypted per RFC 8291 (`aes128gcm`, checked against the RFC's test vector), requests signed with VAPID (RFC 8292), Node's `crypto` only; a subscription the push service reports gone is dropped. `pushSubscriptionRoutes()` serves the VAPID key and saves/removes the session user's subscriptions, refusing any endpoint that is not a known push service over https (the server posts to it). `generateVapidKeys()` makes a key pair; `prismaPushSubscriptionStore()` (new `PushSubscription` model) keeps them durable. A definition's `throttle: { windowMs, key? }` sends at most once per recipient and channel within the window, reported as `throttled`. `notification:sent` and `notification:failed` carry `tenantId`, captured at `notify()` so a queued delivery keeps it.

### Patch Changes

- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
  - @basaltkit/core@1.7.1
  - @basaltkit/http@3.3.0

## 2.0.0

### Major Changes

- 465e68e: `@basaltkit/mailer` becomes a **peer dependency** (`^2.1.0`, the range the previous dependency already had). `notificationsPlugin` wires the `mail` channel only when `container.has(MAILER)`; a token is a module-local symbol, so with a private copy of `@basaltkit/mailer` (what a plain dependency allows once the app sits on another mailer line) that check is false and email is silently never sent. Install `@basaltkit/mailer` in the app (`pnpm add @basaltkit/mailer`); an app that sends mail already has it for `mailerPlugin`. No API change.
- b1f35dc: `preference()` is the only decision point; `NotificationPreferences.allowed()` is removed.
  
  The `Notifier` decides each channel through `mandatory`, an inline opt-out, `NotificationPreferences.preference()`, an inline opt-in and the definition's `defaults` — nothing else. 1.3 detected a subclass that overrode `allowed()` and let it decide instead (deprecated); that detection is gone, and so is `allowed()` itself.
  
  A preferences object that still defines `allowed()` (a 1.x override, with or without the `override` keyword) now makes `new Notifier()` throw the new `LegacyAllowedOverrideError` (`NOTIFICATION_ALLOWED_OVERRIDE_REMOVED`), so quiet hours or a compliance block written there are never dropped in silence. `notificationsPlugin` builds its own `NotificationPreferences` and is unaffected.
  
  **Migrating.** Move the logic of an `allowed()` override into `preference()`: return `false` to block, `true` to send, and `undefined` (or `super.preference(...)`) to let the stored preferences and the definition's `defaults` decide. Unlike `allowed()`, `defaults` now apply when you return `undefined`, and `mandatory` channels still bypass it. Code that called `prefs.allowed(user, notification, channel)` can use `(await prefs.preference(user, notification, channel)) ?? true`.

### Patch Changes

- Updated dependencies [0d6e137]
- Updated dependencies [14181b0]
- Updated dependencies [24c317b]
  - @basaltkit/http@3.0.0

## 1.3.0

### Minor Changes

- 06337df: BK-078: `POST /me/notifications/read-all` now marks every unread notification
  instead of stopping at 100 and reporting 100 — through the store's
  `markAllRead` when it has one, otherwise page by page with a bounded loop. It
  returns the true count.
  
  Additive:
  
  - `InAppStore` gains optional `markAllRead`, `prune({ readBefore?, unreadBefore? })`
    and `upsertGroup`; `MemoryInAppStore` implements all three. Stores implementing
    only the original four methods keep working.
  - `InAppMessage.groupKey` collapses unread repeats into one row with a `count`
    (`InAppNotification` gains `groupKey?` and `count?`).
  - `defineNotification({ defaults, mandatory })`: per-channel defaults when the
    recipient stated nothing (`{ sms: false }` makes SMS opt-in), and channels
    that ignore every opt-out. Enforced by `Notifier`; `allowed()` is unchanged and
    the new `NotificationPreferences.preference()` returns `undefined` when no
    preference matches.
  - `Notifier` now decides each channel through `preference()` (then the
    notification's `defaults` and `mandatory`). A `NotificationPreferences`
    subclass that overrides `allowed()` (quiet hours, compliance blocks, plan
    gating) keeps working: the `Notifier` detects the override and lets it
    decide, as before — its answer is final and `defaults` do not apply to it
    (`mandatory` channels still bypass it). Overriding `allowed()` is
    deprecated: override `preference()` instead (`undefined` means "no stated
    preference"); the next major stops consulting an `allowed()` override.
  - `inAppRoutes({ meta })` merges extra route metadata; `auth: true` is always kept.

### Patch Changes

- Updated dependencies [0353877]
- Updated dependencies [7a3fd88]
- Updated dependencies [eeb90bb]
- Updated dependencies [e600b0a]
- Updated dependencies [e74b21b]
- Updated dependencies [3ce3446]
- Updated dependencies [f029638]
- Updated dependencies [3740447]
- Updated dependencies [8b76628]
- Updated dependencies [36b800c]
- Updated dependencies [500edef]
  - @basaltkit/http@2.8.0
  - @basaltkit/core@1.6.0

## 1.2.5

### Patch Changes

- 36ab1a1: `authorize` receives the container, and in-app notifications have routes.
  
  **realtime.** `authorize(connection, channel)` runs outside any request — there
  is no `ctx()` when a client opens a stream — and `Connection` carries `id`,
  `tenantId` and `userId`. Not roles, not permissions, which is exactly what
  deciding "may this connection hear this channel" needs.
  
  Applications stashed the container in a module-level variable and filled it from
  a companion plugin's `boot`. That works and is quietly wrong when plugin order
  changes. A third argument carries it:
  
  ```ts
  realtimePlugin({
    authorize: (connection, channel, { container }) =>
      channel !== 'firm' || container.get(ACCESS).roles(connection.userId).includes('partner'),
  })
  ```
  
  A container and not resolved roles: a gate might want a subscription, a feature
  flag, a per-tenant setting. Deciding that here would decide it for everyone.
  Existing two-parameter gates are unaffected.
  
  **notifications.** `inAppRoutes()` serves the four endpoints every application
  wrote by hand: list, unread count, mark one, mark all.
  
  The routing shape was opinionated enough to leave out; the security decision was
  not, and is the same everywhere — **the recipient is the session, never a
  parameter**. No handler reads an id from the query or the body, and a
  `?recipientId=` is ignored rather than honoured: it is the shortest path to one
  employee reading another's deadline alerts, and those name the case number.
  Marking someone else's returns 404, not 403 — confirming it exists would already
  say something about it.
  
  Adds `@basaltkit/http` as a dependency, and moves the container tokens to their
  own module so the routes can reach `IN_APP` without importing the barrel that
  re-exports them.
- Updated dependencies [36ab1a1]
- Updated dependencies [d5ca076]
  - @basaltkit/http@2.0.0

## 1.2.4

### Patch Changes

- Updated dependencies [48579dd]
  - @basaltkit/mailer@2.0.0

## 1.2.3

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/core@1.3.1
  - @basaltkit/mailer@1.4.1

## 1.2.1

### Patch Changes

- c305a67: Security hardening from a deep adversarial audit of this release's new components.

  - **dashboard (CRITICAL):** `brandingStyleSheet`/`brandingCssVars` now strictly validate custom-property names and values and drop anything that could break out of the `<style>` element — closes a tenant-controlled stored-XSS/CSS-injection vector in the white-label shell. Analytics `subscriptionMrr` uses `Number.isFinite` so `NaN`/`Infinity` prices can't poison MRR.
  - **auth:** the WebAuthn registration challenge is now bound to its subject — `finishRegistration` throws `WEBAUTHN_SUBJECT_MISMATCH` unless the `userId` matches the one `startRegistration` was called with (prevents binding a passkey to another account), rejects a duplicate credential id (`PASSKEY_EXISTS`) instead of overwriting, namespaces registration vs authentication challenges, validates the credential id type, and the in-memory challenge store now purges expired entries + caps size. **`WebAuthnChallengeStore` now stores/returns `StoredChallenge` objects** (was a bare string).
  - **tenancy:** custom-domain `verify`/`instructions`/`remove` are now tenant-scoped (`DomainForbiddenError`); a shared `normalizeDomain` (lowercase/port/trailing-dot/IDNA) is used by registration, lookup AND the Host resolver; `MemoryDomainStore.add` rejects duplicates atomically; `verify(tenantId, domain, { force })` re-checks DNS and **revokes** on failure (dangling-domain defence); new `findByVerifiedDomain` helper wires only verified domains into `TenantSource.findByDomain`.
  - **prisma:** `readReplica` gains `extend` (apply the same extension to primary AND every replica — prevents an un-scoped replica leaking all tenants) and routes `$queryRaw`/`$queryRawUnsafe` to the **primary by default** (opt back in with `rawReadsOnReplica`). `ShardRouter` defensively copies its shards.
  - **http:** SSE `encodeSseEvent` strips CR/LF/NUL from `id`/`event` (event-stream injection) and splits `data` on all line terminators; `send()` now returns a boolean backpressure signal.
  - **core:** `renderDependencyGraph` escapes token descriptions so a label can't break out of / inject HTML into the Mermaid node.

- Updated dependencies [c305a67]
  - @basaltkit/core@1.1.1

## 1.2.0

### Minor Changes

- e092674: SMS & WhatsApp channels. `SmsChannel` delivers notifications over a
  provider-agnostic `SmsSender` (implement it with Twilio, Vonage, MessageBird,
  AppyPay… — no provider SDK in the framework), and `whatsappChannel()` is the same
  channel named `whatsapp` reading `recipient.whatsapp ?? recipient.phone`. Both
  honour per-recipient opt-out via `channelPreferences` like every channel.
  `Notifiable` gains a named `phone?` field. Wire with
  `notificationsPlugin({ channels: [new SmsChannel(sender)] })`.

### Patch Changes

- Updated dependencies [fd5b55c]
  - @basaltkit/core@1.1.0

## 1.1.0

### Minor Changes

- a005096: Add per-user preferences and digest batching. `NotificationPreferences`
  (`optOut`/`optIn`/`allowed`, backed by a `PreferenceStore`) persists opt-outs per
  notification × channel with most-specific-wins resolution; the `Notifier` skips a
  channel a user opted out of. `Digest` (`collect`/`flush`, backed by a
  `DigestStore`) holds rendered notifications and flushes them grouped per
  recipient+channel as one batch — a daily summary instead of immediate sends.
  `notificationsPlugin({ preferences: true, digest: true })` wires both (in-memory
  by default) and exposes the `PREFERENCES` / `DIGEST` tokens.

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
- @basaltkit/mailer@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/core@0.23.0
- @basaltkit/mailer@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/core@0.22.0
- @basaltkit/mailer@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/core@0.21.0
- @basaltkit/mailer@0.21.0

## 0.20.0

### Patch Changes

- @basaltkit/core@0.20.0
- @basaltkit/mailer@0.20.0

## 0.19.0

### Patch Changes

- @basaltkit/core@0.19.0
- @basaltkit/mailer@0.19.0

## 0.18.0

### Patch Changes

- @basaltkit/core@0.18.0
- @basaltkit/mailer@0.18.0

## 0.17.0

### Patch Changes

- @basaltkit/core@0.17.0
- @basaltkit/mailer@0.17.0

## 0.16.0

### Patch Changes

- @basaltkit/core@0.16.0
- @basaltkit/mailer@0.16.0

## 0.15.0

### Patch Changes

- @basaltkit/core@0.15.0
- @basaltkit/mailer@0.15.0

## 0.14.0

### Patch Changes

- @basaltkit/core@0.14.0
- @basaltkit/mailer@0.14.0

## 0.13.0

### Patch Changes

- @basaltkit/core@0.13.0
- @basaltkit/mailer@0.13.0

## 0.12.0

### Patch Changes

- @basaltkit/core@0.12.0
- @basaltkit/mailer@0.12.0

## 0.11.0

### Patch Changes

- @basaltkit/core@0.11.0
- @basaltkit/mailer@0.11.0

## 0.10.0

### Patch Changes

- @basaltkit/core@0.10.0
- @basaltkit/mailer@0.10.0

## 0.9.0

### Patch Changes

- @basaltkit/core@0.9.0
- @basaltkit/mailer@0.9.0

## 0.8.1

### Patch Changes

- @basaltkit/core@0.8.1
- @basaltkit/mailer@0.8.1

## 0.8.0

### Patch Changes

- @basaltkit/core@0.8.0
- @basaltkit/mailer@0.8.0

## 0.7.0

### Patch Changes

- @basaltkit/core@0.7.0
- @basaltkit/mailer@0.7.0

## 0.6.0

### Patch Changes

- @basaltkit/core@0.6.0
- @basaltkit/mailer@0.6.0

## 0.5.1

### Patch Changes

- @basaltkit/core@0.5.1
- @basaltkit/mailer@0.5.1

## 0.5.0

### Patch Changes

- @basaltkit/core@0.5.0
- @basaltkit/mailer@0.5.0

## 0.4.0

### Patch Changes

- @basaltkit/core@0.4.0
- @basaltkit/mailer@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [8a0ccbc]
- Updated dependencies [7b92e25]
  - @basaltkit/core@0.3.0
  - @basaltkit/mailer@0.3.0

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
  - @basaltkit/mailer@0.1.0
