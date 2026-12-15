# @basaltkit/teams

## 4.3.0

### Minor Changes

- 2d9f690: Meta on routes you did not write. `withRouteMeta(routes, meta, { override? })` in `@basaltkit/http` adds meta to a package's routes **as defaults**: a key the route declares itself is kept, so `{ tenant: false }` over `authRoutes()` cannot silently open a route the package later adds with `tenant: true` — which is what mapping the array and spreading `meta` by hand did. A function `(route) => meta | undefined` decides per route. `authRoutes`, `mfaRoutes`, `apiKeyRoutes`, `teamRoutes` and `accessRoutes` take the same thing as `{ meta }`.

### Patch Changes

- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
  - @basaltkit/core@1.7.1
  - @basaltkit/http@3.3.0

## 4.2.0

### Minor Changes

- a062950: `mirrorRoles` (BK-U08): choose which permission role each team role is mirrored as when `access` is set. `{ admin: 'institution_admin', member: false }` renames and skips; unlisted roles keep their name (the default, unchanged); `false` mirrors nothing.

### Patch Changes

- Updated dependencies [12e1a6b]
  - @basaltkit/http@3.1.0

## 4.1.1

### Patch Changes

- 8af28a1: Dependency moves only. The `@basaltkit/http` dependency moves to `^3.0.0` (`api-keys-ui`, `cli`, `comments`, `drives`, `files`, `inbound-mail`, `teams`, `teams-ui`); `activity` moves `@basaltkit/tenancy` to `^4.0.0`, `backup` moves `@basaltkit/prisma` to `^4.0.0` and `dashboard` moves `@basaltkit/subscriptions` to `^6.0.0` (types only). Each is an ordinary dependency used as a private copy: these packages build routes, escape HTML or read the request context through it, and share no container token, error class or `RouteMeta` augmentation with the app, so their routes run on either line at runtime. No API change.
  
  On an app still on `@basaltkit/fastify` 2.6 / `http` 2.8, a caret update of one of these installs a second, private copy of the new line next to the app's. Mixed lines are tested at runtime only: upgrade with the whole set (`pnpm basalt update`), see https://basaltkit-docs.pages.dev/guide/whats-new#upgrading-since-1-13.
- Updated dependencies [0d6e137]
- Updated dependencies [14181b0]
- Updated dependencies [24c317b]
  - @basaltkit/http@3.0.0

## 4.1.0

### Minor Changes

- 92ee63e: Accept an invitation once the invited address is proven, and gate signups on tenant hosts (BK-033, BK-044).
  
  - `teams.acceptByEmail({ tenantId, userId, email, emailVerified })` accepts the pending invitation of ONE tenant for a verified address, with the same guarantees as `accept()` (live invitation only, canonical address match, compare-and-set, never demotes). Returns `[]` unless `emailVerified === true`.
  - `teamsPlugin({ acceptOnVerifiedEmail: true })` (default `false`) runs it on `auth:email_verified` and `auth:login` for the current `ctx().tenant` (nothing on the apex). It never fails the login: errors go to the new `team:auto_accept_failed` hook.
  - `teams.pendingInviteFor(tenantId, email)` returns the live invitation for an address, read-only.
  - `teamsInviteGate(teams | () => teams)` is a ready-made `@basaltkit/auth` `RegisterPolicy`: apex open, tenant hosts invite-only.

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

## 4.0.0

### Major Changes

- b69ea05: An unknown `meta.teamRole` now fails the **boot**, not the first request (framework audit FA-044 residual).
  
  - `teamsPlugin` registers a route-meta validator (`http:meta-validators`): a route whose `meta.teamRole` is not a known role (ranked in `roleRank` or listed in `grantableRoles`) — a typo like `'Admin'`, `''`, a number, `null` — makes every adapter refuse to boot with `InvalidRouteMetaError`, naming the route and the value. `allowUnguardedMeta` does not waive it. The runtime check stays: a route mounted outside the adapter's list (or run through `runRoute()` directly) still answers `TEAM_ROLE_UNKNOWN` (500).
  - `tenantMembershipPlugin({ role })` with an unknown role now throws `UnknownTeamRoleError` at boot (when `teamsPlugin` is registered), instead of 500-ing every tenant-scoped request.
  - `teamsPlugin` also registers a pure visibility check (`http:route-visibility`) for `meta.teamRole`: listing surfaces such as `@basaltkit/mcp`'s `tools/list` hide a teamRole route from callers who do not hold the role in the current tenant (a membership read — no hooks, no writes).
  
  **Migration.** An app that booted with a typo'd `meta.teamRole` (answering 500 on those routes since the FA-044 fix) now fails to start — fix the role, or rank it in `roleRank`.
- e53db52: Security fixes from the framework audit (FA-044, FA-045, FA-071 T-2/T-6/T-7).
  
  - **An unknown or typo'd role never admits (FA-044).** A role outside `roleRank` used to rank 0, so `meta.teamRole: 'Admin'` (or `'adimn'`) — and `can(t, u, 'Admin')` — admitted every member. Now:
    - The `meta.teamRole` guard requires a **known** role (ranked in `roleRank` or listed in `grantableRoles`, see the new `teams.isKnownRole()`); anything else fails closed with the new `UnknownTeamRoleError` (`TEAM_ROLE_UNKNOWN`, 500). The same check applies to `tenantMembershipPlugin({ role })`.
    - `can()` only climbs the hierarchy for a **ranked** required role, and only a member holding a ranked role can satisfy it. An unranked required role is matched **exactly** (the rule `roleRecipients` already used). An empty or non-string required role is `false`.
  - **`meta.teamRole: ''` no longer disables the guard (T-2).** Only `undefined` and `false` mean "no requirement" — the same rule the adapters' boot check uses; `''`, `null` or a non-string is `TEAM_ROLE_UNKNOWN`.
  - **"One pending invite per email" is case-insensitive (FA-045).** `invite()` stores the address in canonical form (new `canonicalInviteEmail()`: trimmed and lower-cased, the folding `@basaltkit/auth` uses) and supersedes **every** pending invitation for that address — including mixed-case rows written by earlier versions — so an old `admin` invite to `Bob@x` no longer survives a later `member` invite to `bob@x`. `accept()` compares canonical forms. No NFKC folding (T-4, declined): it would merge distinct mailboxes and let an invite bind to an account it wasn't sent to.
  - **Memory stores:** `MemoryMembershipStore` keys can no longer collide across the tenant/user boundary (`'a::b'`+`'c'` vs `'a'`+`'b::c'`, T-6), and both memory stores copy records in and out, so mutating a returned object (e.g. the membership `addMember()` returns) no longer rewrites the store (T-7).
  
  **Migration.**
  - Fix any `meta.teamRole` / `tenantMembershipPlugin({ role })` value that is not in `roleRank` or `grantableRoles` — those routes now answer 500 instead of admitting everyone.
  - If you relied on an unranked role in `meta.teamRole` (e.g. `teamRole: 'viewer'` from `grantableRoles`) admitting all members, it now admits only holders of exactly that role. Rank the role (add it to `roleRank`) if you want hierarchy semantics.
  - A member holding an unranked role no longer satisfies a ranked role of rank 0 (e.g. `roleRank: { guest: 0 }`).
  - Invitation emails are now returned (`PublicInvitation.email`, the `team:invited` hook) in lower case. No data migration is needed: supersession compares canonical forms on both sides.

### Patch Changes

- Updated dependencies [e54b7b1]
- Updated dependencies [e54b7b1]
- Updated dependencies [b69ea05]
- Updated dependencies [e53db52]
  - @basaltkit/core@1.5.0
  - @basaltkit/http@2.6.0

## 3.1.0

### Minor Changes

- d232f5f: Notify everyone with a role without reaching into the auth tables (BK-022).
  
  `teams.members(tenantId)` returns `{ tenantId, userId, role }` and
  `@basaltkit/auth` only exposed `users.findById(id)`, so "email every admin of
  this tenant" forced an app into either N lookups or reading the auth schema
  directly. Both packages now cover it, from opposite ends, without either one
  importing the other.
  
  **`@basaltkit/auth`** — `UserSource.findByIds(ids)`, an **optional** bulk
  counterpart of `findById`. It resolves `PublicUser[]` (never `AuthUser`: a
  directory lookup carries no password hash, MFA secret or any other credential
  field), one entry per *found* id in the order of `ids`, duplicates collapsed and
  an empty list short-circuited. Implemented in `MemoryUserSource`, and in both
  drivers as a single `WHERE id IN (…)` per chunk — `PrismaUserSource` `select`s
  only `id`/`email`/`emailVerified` so the hash is never even read, and both chunk
  at 500 ids (`idChunkSize`) so a large tenant cannot exceed the driver's
  bind-parameter limit. Stores written before this keep compiling.
  
  **`@basaltkit/teams`** — `teamsPlugin({ users })` takes a read-only user
  directory (`MemberUserSource`; an `@basaltkit/auth` `UserSource` satisfies it
  structurally) and adds:
  
  - `membersWithUsers(tenantId)` — the tenant's memberships with each member's
    `{ id, email, emailVerified }` attached. It is the single place the lookup
    happens: `findByIds` when the source has it, one `findById` per member when it
    doesn't, so apps get the fast path automatically.
  - `roleRecipients(tenantId, role, { exact? })` — a filter over it (no extra
    query) honouring `roleRank`: a ranked role includes everyone at or above it,
    an unranked role matches exactly (every unranked role ranks 0, so ranking them
    would notify all of them).
  - `teamRoutes({ memberContacts: true })` — opt-in `user` on each entry of
    `GET /team/members`; off by default.
  
  Tenant safety throughout: the ids come from that tenant's membership records and
  never from a request, a user the directory returns that was not asked for is
  discarded, whatever the directory hands back is projected down to the three safe
  fields, and a membership whose account no longer exists is skipped rather than
  breaking the list (`user` is required on `TeamMemberWithUser`). Without a `users`
  directory the new methods throw `TeamUserSourceMissingError`
  (`TEAM_USER_SOURCE_MISSING`, 500).
  
  Note for `@basaltkit/auth-prisma`: the `PrismaAuthClient.authUser` delegate now
  also declares `findMany`. A real `PrismaClient` already has it; only a
  hand-written stub of that interface needs the method added.

## 3.0.1

### Patch Changes

- b0cc59f: **auth** — MFA by policy, shared throttles, cookie-only logout, account routes.
  
  - `authPlugin({ requireMfa: true | (user, context) => boolean | Promise<boolean> })` refuses authenticated requests whose credential was not obtained with a second factor: `403 AUTH_MFA_ENROLLMENT_REQUIRED` (`MfaEnrollmentRequiredError`) or `403 AUTH_MFA_REQUIRED` (`MfaStepUpRequiredError`). Routes declaring `meta.mfa: false` are exempt (all `authRoutes()`, MFA enroll/activate/status); `meta.mfa: true` requires MFA on a single route (step-up). Off by default.
  - Access tokens carry an `amr` claim (`['pwd']`, `['pwd', 'mfa']`, `['fed', …]`), refresh rotation keeps it, cookie sessions carry it HMAC-signed in the session id (no store schema change), and the enricher exposes it as `ctx().amr`. `login()` / `socialLogin()` also return `amr`; `createSession(userId, { amr })` and `sessionAuth(id)` are new.
  - `ThrottleStore` interface with `MemoryThrottleStore` (default) and `RedisThrottleStore` (any ioredis-compatible client: `eval` + `del`; atomic Lua per attempt). `authPlugin({ throttleStore })` backs the default login/MFA, per-IP and email-request throttles across replicas; `new LoginThrottle({ store, namespace })` for explicit ones. With the default store `LoginThrottle` stays synchronous.
  - `POST /auth/logout` no longer requires `refreshToken`: an empty body ends the cookie (or `x-session-id`) session and expires the cookie. A cross-site cookie-only logout is refused with `403 AUTH_CSRF_REJECTED` (previously a cross-site request with a refresh token could also end the cookie session).
  - `authRoutes()`, `mfaRoutes()` and `oauthRoutes()` declare `meta.account: true` (+ `mfa: false`, except MFA disable); `ACCOUNT_META` is exported.
  
  **teams** — fix: `tenantMembershipPlugin` blocked invite acceptance and sign-in. It now skips routes declaring `meta.account: true` (the neutral account-route key): the auth account routes and `POST /team/invites/accept`, which now declares it. A non-member can sign in and accept an invitation on the company's tenant; tenant data routes stay members-only.
- Updated dependencies [b0cc59f]
- Updated dependencies [b0cc59f]
  - @basaltkit/core@1.3.2
  - @basaltkit/http@2.2.0

## 3.0.0

### Major Changes

- fb85c40: Security hardening (B03):
  
  - `POST /team/invites/accept` now requires `ctx().user.emailVerified === true` (`403 TEAM_EMAIL_NOT_VERIFIED`) and refuses callers without an email. Previously, anyone who registered the invitee's address, or an identity with no email, could redeem a leaked link. Opt out explicitly with `teamRoutes({ requireVerifiedEmail: false })`.
  - `removeMember` accepts `{ actingUserId }`, and `DELETE /team/members/:userId` passes it. An actor can remove only themselves or a member who does not outrank them, so an admin can no longer remove an owner.
  - An acting user can no longer grant roles that are missing from `roleRank` (`403 TEAM_ROLE_NOT_GRANTABLE`) unless they are listed in the new `grantableRoles` option. `rankOf` ignores prototype keys.
  - Invitation acceptance is a compare-and-set, so one token enrolls at most one account. `InvitationStore.markAccepted` may now resolve `boolean`, and the memory, SQLite and Prisma stores implement it atomically. The last-owner rule is re-checked after each write and rolled back on a lost race.
  - The `tenantMembershipPlugin` decision cache no longer re-caches a decision that was invalidated while its lookup was in flight.
  - Team routes fail closed when there is no acting user instead of falling back to the service's trusted mode.

### Patch Changes

- Updated dependencies [fb85c40]
  - @basaltkit/http@2.1.0

## 2.0.0

### Major Changes

- d5ca076: **Zod 3 is no longer supported.** These packages now require zod 4.
  
  The peer range was `^3.24.0 || ^4.0.0`. It is now `^4.0.0`, which is a breaking
  change for any application still on zod 3: the install will refuse the peer
  rather than fail somewhere subtle at runtime, which is the point of declaring it.
  
  The move itself was overdue — the repository has been testing against zod 4 only
  for some time, through a workspace override, so the second half of that range was
  a claim nobody was checking. Supporting a major version you never run is worse
  than not supporting it: it holds back the API surface (a schema written against
  zod 4's `z.iso.datetime()` cannot be expressed in 3) while promising a
  compatibility that would break on first contact.
  
  **Upgrading.** Most applications need only `pnpm add zod@^4`. Zod's own 3-to-4
  migration guide covers the API changes; the ones that touch Basalt users most are
  `z.string().datetime()` becoming `z.iso.datetime()`, and error customisation
  moving from `message`/`invalid_type_error` to a single `error` parameter.
  
  The peer asks for `^4.0.0` and not the version this repo happens to test —
  requiring the newest 4.x would force every consumer to move in step with us for
  no reason. `@basaltkit/ai` takes zod as a direct dependency rather than a peer,
  so its range narrowing is not breaking for anyone.
  
  **The zod 3 code goes with it.** `@basaltkit/http` carried a hand-rolled
  `switch` over `_def.typeName` — 75 lines reimplementing what zod 4's
  `z.toJSONSchema` does natively — reachable only when the native converter was
  absent, which now never happens. `@basaltkit/mcp` normalised two shapes of
  `_def` for every introspection. Both are gone, along with the coverage test
  that existed solely to drive the dead path by mocking zod's converter away.
  
  `create-app` also scaffolded UI applications pinned to `zod@^3.24.0`. A project
  generated after this change would have failed its own install against the new
  peer; it now scaffolds `^4.0.0`.

### Patch Changes

- Updated dependencies [36ab1a1]
- Updated dependencies [d5ca076]
  - @basaltkit/http@2.0.0

## 1.4.2

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
- Updated dependencies [104cfb3]
  - @basaltkit/http@1.14.0
  - @basaltkit/core@1.3.1

## 1.4.1

### Patch Changes

- a76d591: `teamsPlugin` claims `'teamRole'` in the `http:guarded-meta` bucket so the adapters' new boot check knows `meta.teamRole` is enforced. No API or behavior change in this package itself.
- Updated dependencies [a76d591]
  - @basaltkit/http@1.12.0

## 1.4.0

### Minor Changes

- 6ca10e2: **`tenantMembershipPlugin` hardening: existence semantics by default, a WHO-based `exempt` escape, and an opt-in hook-invalidated decision cache.**
  
  **Semantics fix.** The guard's default was a rank check (`can(tenant, user, 'member')`): a genuine member holding a custom role absent from `roleRank` (rank 0 < member 1) was rejected with 403. A *membership* guard asks "does a membership record exist?" — that is now the default; rank semantics apply only with an explicit `role` option (pass `role: 'member'` to keep the old behavior verbatim). Behavior change is confined to unranked-custom-role members: 403 → pass, the intended meaning.
  
  **`exempt: (context) => boolean`.** Context-level escape for identities that legitimately cross tenants (platform admins, support): previously the only escape was route-level `meta.central`, which disables the guard for *everyone* on that route. The predicate is evaluated per request and never cached.
  
  **`cache: { ttlMs, maxEntries? }` (opt-in, off by default).** Without it every authenticated, tenant-scoped request costs one indexed membership lookup — usually fine, now documented honestly. With it, decisions are cached in-process and invalidated *immediately* by the `team:joined`/`team:role_changed`/`team:member_removed` hooks, so same-process changes are always exact; `ttlMs` bounds staleness only for changes made on another replica (a member removed elsewhere may retain access up to `ttlMs` — documented trade-off). The map is size-bounded (`maxEntries`, default 10 000, oldest evicted).
  
  Also added: an end-to-end regression test mounting the real `billingRoutes()` behind the guard — an authenticated user of tenant A forging `x-tenant-id: B` is a 403 (`TEAM_NOT_A_MEMBER`), closing the S-1 residual with adapter-level proof (plus a control test documenting the unguarded gap).

## 1.3.2

### Patch Changes

- 3d09275: Depend on the neutral HTTP contract, not the Fastify adapter.
  
  The package imported `route`/`BasaltRoute`/`RouteGuard`/`RequestEnricher` through `@basaltkit/fastify`, which merely re-exports them from `@basaltkit/http` — but carries a hard `fastify` dependency. Imports now come straight from `@basaltkit/http`, and the runtime dependency swaps `@basaltkit/fastify` → `@basaltkit/http` (`@basaltkit/fastify` stays as a devDependency for the test suite). Express and Hono apps no longer install Fastify transitively through this package. No public API change — the symbols are byte-identical re-exports.

## 1.3.0

### Minor Changes

- Add `tenantMembershipPlugin` — a secure-by-default guard binding the authenticated user to the resolved tenant (403 for non-members).

## 1.2.0

### Minor Changes

- Security: **invite tokens are stored hashed.** The invitation token was persisted in plaintext, so a read of the invitations table let an attacker accept pending invites (bounded, since 1.1.0, by the invited-email check — but still a leak vector). Only `sha256(token)` is now stored and looked up; the raw token exists solely in the emailed link. Any invites issued before upgrading stop validating and must be re-sent.

## 1.1.0

### Minor Changes

- Security hardening (privilege escalation, invite binding):
  - **A member can no longer be granted a role above the actor's own.** `changeRole`, `invite` and `addMember` accept an `actingUserId` (threaded automatically by the HTTP routes from `ctx().user`). When set, the actor must rank at least as high as the role being granted and as high as the target's current role — so an admin can't mint, promote, or self-promote anyone to owner, nor re-role an owner. Server-side seeding without an actor is unchanged.
  - **Invite acceptance is bound to the invited email.** `accept(token, userId, acceptingEmail?)` now refuses (with the same `TeamInviteInvalidError`, to avoid confirming a valid token to the wrong recipient) when the caller's verified email doesn't match the invitation's — so a forwarded or leaked invite link can't enroll a different account. The HTTP route passes `ctx().user.email`.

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
- @basaltkit/fastify@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/core@0.23.0
- @basaltkit/fastify@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/core@0.22.0
- @basaltkit/fastify@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/core@0.21.0
- @basaltkit/fastify@0.21.0

## 0.20.0

### Patch Changes

- @basaltkit/core@0.20.0
- @basaltkit/fastify@0.20.0

## 0.19.0

### Patch Changes

- @basaltkit/core@0.19.0
- @basaltkit/fastify@0.19.0

## 0.18.0

### Patch Changes

- @basaltkit/core@0.18.0
- @basaltkit/fastify@0.18.0

## 0.17.0

### Patch Changes

- @basaltkit/core@0.17.0
- @basaltkit/fastify@0.17.0

## 0.16.0

### Patch Changes

- @basaltkit/core@0.16.0
- @basaltkit/fastify@0.16.0

## 0.15.0

### Patch Changes

- @basaltkit/core@0.15.0
- @basaltkit/fastify@0.15.0

## 0.14.0

### Patch Changes

- @basaltkit/core@0.14.0
- @basaltkit/fastify@0.14.0

## 0.13.0

### Patch Changes

- @basaltkit/core@0.13.0
- @basaltkit/fastify@0.13.0

## 0.12.0

### Patch Changes

- @basaltkit/core@0.12.0
- @basaltkit/fastify@0.12.0

## 0.11.0

### Patch Changes

- @basaltkit/core@0.11.0
- @basaltkit/fastify@0.11.0

## 0.10.0

### Patch Changes

- @basaltkit/core@0.10.0
- @basaltkit/fastify@0.10.0

## 0.9.0

### Patch Changes

- @basaltkit/core@0.9.0
- @basaltkit/fastify@0.9.0

## 0.8.1

### Patch Changes

- @basaltkit/core@0.8.1
- @basaltkit/fastify@0.8.1

## 0.8.0

### Patch Changes

- @basaltkit/core@0.8.0
- @basaltkit/fastify@0.8.0

## 0.7.0

### Patch Changes

- @basaltkit/core@0.7.0
- @basaltkit/fastify@0.7.0

## 0.6.0

### Patch Changes

- @basaltkit/core@0.6.0
- @basaltkit/fastify@0.6.0

## 0.5.1

### Patch Changes

- @basaltkit/fastify@0.5.1
- @basaltkit/core@0.5.1

## 0.5.0

### Minor Changes

- b80bfb9: New package: `@basaltkit/teams` — multi-user tenants with roles and email invitations.

  - `Teams` service: `invite`, `accept`, `members`, `pendingInvites`, `changeRole`, `removeMember`, `addMember` (seed the first owner), `roleOf`, `can`. Ranked role hierarchy (`owner` > `admin` > `member`, overridable) with last-owner protection.
  - `teamsPlugin`: registers the service and a guard enforcing `meta.teamRole` on routes — the current `ctx().user` must hold that role or higher in the current `ctx().tenant`.
  - `teamRoutes()`: `POST /team/invites`, `POST /team/invites/accept`, `GET /team/invites`, `DELETE /team/invites/:id`, `GET /team/members`, `PATCH /team/members/:userId`, `DELETE /team/members/:userId`.
  - Invitation tokens are emailed out-of-band via the `team:invited` hook and never returned over HTTP. Also emits `team:joined`, `team:role_changed`, `team:member_removed`.
  - Optional `access` (a `RoleAssigner`, satisfied by a `@basaltkit/permissions` `AccessStore`) mirrors membership changes into role grants. Decoupled from auth/tenancy — identifiers are read from context.

### Patch Changes

- @basaltkit/core@0.5.0
- @basaltkit/fastify@0.5.0
