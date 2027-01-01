# @basaltkit/permissions

## 5.5.0

### Minor Changes

- 41adaee: Within one HTTP request, `Gate` reads each user's grants from the store once per scope, instead of on every check. A `meta.can` guard plus five `gate.can()` calls used to cost about 30 store reads; now it costs 5.
  
  - **Only for the current request.** Results are never shared between requests, users, scopes, tenants or Gates.
  - **Outside an HTTP request it is off.** Queue jobs, CLI commands and `tenancy.run()` blocks read the store on every check, as before.
  - **Writes through any Gate are seen at once.** `assignRole`, `removeRole`, `grantToRole`, `revokeFromRole`, `syncRole`, `grantToUser`, `grantTemporarily` and `delegate` clear it, even when they fail.
  - **What is still evaluated on every check:** super-admin, policies, temporary grants and delegations. A failed read is never remembered.
  - **Limit on reuse:** a remembered read is kept for at most 5 seconds, which matters for long requests such as SSE.
  - **New `gate.clearRequestCache()`.** A write made straight on the store, or through your own repository, is now seen from the next request. Before, it was seen at the next check. Call `clearRequestCache()` after such a write if the same request must see it.
  - **New `GateOptions.requestMemo`** (default `true`). Set it to `false` to read the store on every check, as before.

## 5.4.0

### Minor Changes

- c70a5f9: **A final `**` covers any depth (BK-008).** `'platform:*'` only covers one more segment, so apps granted `'platform:*:*'` to reach `'platform:a:b'`. `'platform:**'` now covers one or more segments under `platform` (`platform:tenants`, `platform:tenants:suspend`), but not `platform` itself. It works in `permissionMatches` (including the browser entry `@basaltkit/permissions/match`), in grants and roles, and in delegations, which intersect it exactly. `**` is valid only as the last segment after at least one other; `'**'`, `'**:read'` and `'a:**:b'` are refused as malformed.

### Patch Changes

- Updated dependencies [d19ac17]
  - @basaltkit/http@3.6.0

## 5.3.0

### Minor Changes

- 2d9f690: Meta on routes you did not write. `withRouteMeta(routes, meta, { override? })` in `@basaltkit/http` adds meta to a package's routes **as defaults**: a key the route declares itself is kept, so `{ tenant: false }` over `authRoutes()` cannot silently open a route the package later adds with `tenant: true` — which is what mapping the array and spreading `meta` by hand did. A function `(route) => meta | undefined` decides per route. `authRoutes`, `mfaRoutes`, `apiKeyRoutes`, `teamRoutes` and `accessRoutes` take the same thing as `{ meta }`.

### Patch Changes

- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
  - @basaltkit/core@1.7.1
  - @basaltkit/http@3.3.0

## 5.2.0

### Minor Changes

- 12e1a6b: Revoke and sync a role's permissions (BK-U15), and reach the access store from the container (BK-U09).
  
  - `gate.revokeFromRole(role, permissions, scope?)` removes permissions from a role and emits the new `permission:revoked` hook (captured by `auditPlugin`).
  - `gate.syncRole(role, permissions, scope?)` makes the stored role match a declared list — grants what is missing, revokes what is not declared — and returns `{ granted, revoked }`.
  - `AccessStore.revokeFromRole?` is a new optional method, implemented by `MemoryAccessStore`, `prismaAccessStore` (needs `deleteMany` on the role-permission model, which every generated client has) and `sqliteAccessStore`. A custom store without it makes both Gate calls throw a `TypeError` naming the method.
  - `permissionsPlugin` registers its store as `ACCESS_STORE`, so a seed or a command reaches the same instance.
- a062950: Hierarchical scopes (BK-U16). `GateOptions.scopeParents: (scope) => ancestors` makes a grant held on a scope hold below it (a faculty's coordinator on its departments). `can()`/`authorize()`/`meta.can` walk the ancestors of the request scope; new `gate.canIn(user, permission, scope)` / `gate.authorizeIn()` check in an explicit scope; `describeAccess(user, { scope })` reports what holds there. Answers are cached per request, validated (at most 32, global scopes dropped), and writes are never widened. Policy actions may now contain `:` — `curriculum:plan:approve` reaches the `'plan:approve'` check of `definePolicy('curriculum', …)` (previously such permissions never reached a policy).

### Patch Changes

- Updated dependencies [12e1a6b]
  - @basaltkit/http@3.1.0

## 5.1.0

### Minor Changes

- 5ad9eed: Reverse lookups: `gate.usersWithPermission(permission, { scope? })` and `gate.usersWithRole(role, { scope? })` answer "who holds this?" — for notifications, admin screens and last-owner guards — instead of every app querying the grant tables by hand. `usersWithPermission` honours roles, the role catalogue, wildcards, live temporary grants and live delegations, confirming each candidate with the same rules as `can()`; `superAdmin` and policies are out of scope. Backed by a new optional `AccessStore.listUsers(scope, { role? })`, implemented by the memory, Prisma and SQLite stores; a custom store without it keeps working for every check.

## 5.0.0

### Major Changes

- 86fea74: Requires `@basaltkit/http` 3; no API change. The plugin shares the app's `@basaltkit/http`: it augments its `RouteMeta` with `meta.can` (types that would land on a private copy and leave the app's routes untyped), and the `meta.can` resource loader throws `RequestValidationError`, which the adapter maps to `400` with an `instanceof` check — from a second copy of `@basaltkit/http` that would be a `500`. Upgrade it together with `@basaltkit/http` 3 and a 3.x adapter.

### Patch Changes

- Updated dependencies [0d6e137]
- Updated dependencies [14181b0]
- Updated dependencies [24c317b]
  - @basaltkit/http@3.0.0

## 4.1.0

### Minor Changes

- ab28527: Policy list filters: `definePolicy(resource, checks, { filters })` declares the list form of a check next to it, and `gate.listFilter(user, 'resource:action')` returns `{ kind: 'unrestricted' | 'none' | 'where' }` for list and count queries. Fails closed with the new `MissingPolicyFilterError` (`PERMISSION_FILTER_MISSING`) when no filter matches, with no RBAC fallback; `superAdmin` short-circuits to `unrestricted` as in `can()`. Additive: `Policy` only gains an optional `filters` field. See RFC 0003.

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

- b7171e5: `hasRole()` answers role membership; `GET /me/access` reports every source a check honours (FRAMEWORK-AUDIT "Melhorias" 3).
  
  **Breaking — `gate.hasRole(user, role)` no longer returns `true` for every role to a super admin.** It now answers only whether the user actually holds `role` (in the current scope or globally), like `effectiveRoles()` and the audience guard already did. The `superAdmin` bypass still short-circuits `can()`, `authorize()` and `meta.can` — it is authority, not membership: a super admin used to "hold" `client`, `trainee` and any role name ever typed, so role-based UI and audience-style logic misclassified them.
  
  Migration: where `hasRole()` was used as an authorization check, check the permission instead (`gate.can(user, 'billing:refund')`), or ask for the bypass explicitly with the new `gate.isSuperAdmin(user)`:
  
  ```ts
  // before
  if (await gate.hasRole(user, 'billing-manager')) { … }
  // after — same answer for super admins as before
  if ((await gate.isSuperAdmin(user)) || (await gate.hasRole(user, 'billing-manager'))) { … }
  ```
  
  **`GET /me/access` (`accessRoutes()`) no longer hides doors that open.** It used to read the current tenant's standing grants only, so a `@global` grant or role, a temporary grant (`grantTemporarily`), a delegation (`delegate`) or the super-admin bypass passed on the server while the menu hid the control. The response now comes from the new `gate.describeAccess(user)`:
  
  - `roles` — roles held in the current scope **or globally** (what `hasRole()` answers `true` for);
  - `permissions` — every permission that opens a door (current scope + global + legacy global when read, live temporary grants, live delegations narrowed to what the delegator holds, `'*'` for a super admin), sorted and deduplicated; `permitted(permissions, p)` agrees with `gate.can(user, p)`;
  - `superAdmin` — new boolean;
  - `grants` — new: each permission with its `source` (`'direct' | 'role' | 'temporary' | 'delegation' | 'super-admin'`), `scope`, and `role` / `id` / `fromUserId` / `expiresAt` where they apply (a delegation's `expiresAt` is the earlier of its own deadline and that of the delegator's temporary grant it rests on).
  
  `roles` and `permissions` keep their shape; clients reading them see more (correct) entries. New exports: `gate.describeAccess()`, `gate.isSuperAdmin()`, and the `AccessReport` / `AccessGrant` types.

### Minor Changes

- fdb3f31: Resource-aware `meta.can` (BK-049 / FA-H04): policies now run in the route guard.
  
  A plain `meta.can: 'projects:update'` is RBAC — the guard never passed a resource, so a policy registered with `definePolicy` was never consulted and the documented workaround was to call the Gate inside the handler. `meta.can` now also accepts a resource requirement, alone or mixed with permission strings in an array (all-of):
  
  ```ts
  meta: { can: { permission: 'projects:update', resource: ({ params }) => projects.findById(params.id) } }
  ```
  
  The guard answers 401 without a user, checks the plain permissions first, then loads the resource (with the route's parsed `params`/`query`/`body`, the user, tenant, container and request) and calls `gate.authorize(user, permission, resource)`, so the policy decides. A loader returning `null`/`undefined` answers 404 `RESOURCE_NOT_FOUND` (or an audited 403 with `notFound: 'deny'` / plugin option `resourceNotFound: 'deny'`); a throwing loader propagates. The handler reads the loaded resource with `canResource<T>(permission?)` instead of loading it again.
  
  A malformed requirement, or one whose `resource:action` no registered policy decides, refuses the boot through `http:meta-validators` (unless `onMissingPolicy: 'rbac'`). Listings (`http:route-visibility`, MCP `tools/list`) never call a loader: a policy-decided requirement stays listed for authenticated callers, plain permissions beside it still filter. New exports: `canResource`, `ResourceNotFoundError`, `CanResourceUnavailableError`, `gate.hasPolicy()`, and the `CanMeta`/`CanRequirement`/`CanResourceLoader`/`CanResourceInput`/`CanResourceNotFound` types. The string and string-array forms are unchanged.

### Patch Changes

- Updated dependencies [b7171e5]
  - @basaltkit/http@2.7.0

## 3.0.0

### Major Changes

- b69ea05: Framework audit residuals: empty permission segments and malformed store writes.
  
  - **An empty segment never matches.** `permissionMatches('projects:*', 'projects:')` and `permissionMatches('', '')` used to return `true` (the wildcard matched the empty action; equal strings short-circuited). A permission with an empty `:` segment — `''`, `'projects:'`, `':read'`, `'a::b'` — now matches nothing, not even itself, and `'*'` does not cover it. New `hasEmptySegment(permission)` (also on the browser-safe `@basaltkit/permissions/match` entry).
  - **The Gate refuses such permissions.** `can()`, `grantToRole`/`grantToUser`/`grantTemporarily`/`delegate` and `roleCatalog` throw a `TypeError` for a permission with an empty segment, as they already did for whitespace. `MemoryAccessStore.assignRole`/`grantToRole` also refuse an empty or non-string role name.
  - **`SqliteAccessStore` / `PrismaAccessStore` validate direct writes.** `assignRole`, `removeRole`, `grantToRole` and `grantToUser` throw a `TypeError` for an empty or non-string user id, role name or scope, or a permission list that is not an array of non-empty strings — before anything is written. `''`, `null` and `undefined` used to be persisted and shared one "nobody" key.
  
  **Why major:** input that used to be accepted now throws. Migration: find stored grants with an empty segment (`SELECT … WHERE permission LIKE '%:' OR permission LIKE ':%' OR permission LIKE '%::%' OR permission = ''`) — they never granted anything meaningful and can be deleted; seed scripts that write to the store directly must pass real ids and role names.
- e54b7b1: Security fixes from the framework audit (FA-002..FA-006, FA-H14).
  
  - **Policy lookup no longer walks `Object.prototype` (FA-002).** `project:constructor` / `project:toString` used to resolve to `Object` / `Object.prototype.toString` and authorize anyone; `project:hasOwnProperty` crashed with a `TypeError`. Checks are now snapshotted into a prototype-free lookup of their own entries (in `definePolicy` and `gate.register`), a check authorizes only when it returns exactly `true`, and `can()` refuses a permission that is not a non-empty string without whitespace.
  - **Only an exact `resource:action` selects a policy check (FA-003).** `project:update:billing` was decided by the `update` check; it is now a missing policy (`MissingPolicyError`, or RBAC with `onMissingPolicy: 'rbac'`).
  - **A missing user id is not a user (FA-004).** `can`/`authorize`/`hasRole` with no user, or one without a non-empty string `id`, throw `AuthRequiredGuardError` (401) instead of a `TypeError` or a check against the shared `undefined`/`null` bucket; writes (`assignRole`, `grantToUser`, …, and `MemoryAccessStore`) refuse such ids with a `TypeError`; the `meta.can` guard treats `context.user = {}` as unauthenticated.
  - **The Gate re-verifies what `TemporaryGrantStore` / `DelegationStore` return (FA-005)** — user, scope and a finite `expiresAt > now` on the Gate's clock — so a lax durable store cannot make temporary grants permanent. `grantTemporarily()` / `delegate()` refuse a non-finite (`Infinity`) or past `expiresAt`.
  - **`grantTemporarily()` requires `ttlMs` or `expiresAt` (FA-H14).** Without either it used to write an already-expired grant silently; it now throws a `TypeError`.
  - **Scope-less writes outside a tenant fail closed in multi-tenant apps (FA-006).** With tenancy active (`permissionsPlugin` reads `tenancyPlugin`'s `tenancy:active` marker; `new Gate` takes `tenancyActive`), `assignRole`/`removeRole`/`grantToRole`/`grantToUser`/`grantTemporarily`/`delegate` with no `scope` and no tenant in the context throw the new `ScopeRequiredError` (`PERMISSION_SCOPE_REQUIRED`, 400) instead of writing a platform-wide `@global` grant. Single-tenant apps and Gates with a custom `scope` option are unaffected.
  
  **Why major:** these fixes change defaults callers may rely on. In a multi-tenant app, code that wrote global grants implicitly outside a request (seed scripts, CLI tasks, central endpoints) now throws — pass `GLOBAL_SCOPE` explicitly, or set `allowGlobalWrites: true` to restore the old fallback. `grantTemporarily()` without a deadline, three-segment permissions checked against a policy, and `can()` with a malformed user or permission now throw instead of answering.

### Minor Changes

- b69ea05: `permissionsPlugin` registers an `http:route-visibility` check for `meta.can` (framework audit FA-035 residual), so listings such as `@basaltkit/mcp`'s `tools/list` hide routes whose permission(s) the caller lacks.
  
  The check asks the guard's own question — `gate.can(user, permission)` for every entry (all-of), in the current scope, `superAdmin` short-circuiting — through a path with no side effects: `can()` without a resource only reads grants and never emits `permission:denied`, so listings stay out of the audit trail. No user or an unenforceable `meta.can` hides the route (the guard would refuse it). Policies never decide `meta.can` (the guard passes no resource), so a resource-level `authorize()` inside a handler is invisible to listings: such a route stays listed and is refused on the call. Visibility is never authorization — every call still runs the guard. Keep a `superAdmin` callback pure; listings consult it too.

### Patch Changes

- Updated dependencies [e54b7b1]
- Updated dependencies [e54b7b1]
- Updated dependencies [b69ea05]
- Updated dependencies [e53db52]
  - @basaltkit/core@1.5.0
  - @basaltkit/http@2.6.0

## 2.1.0

### Minor Changes

- b0cc59f: Role catalogue for per-tenant roles (BK-016). A role's permissions were looked up only in the scope where the role is held, so a catalogue granted once in `GLOBAL_SCOPE` never applied to roles `@basaltkit/teams` assigns per tenant — apps had to copy it into every tenant.
  
  - `roleCatalog: { owner: ['*'], admin: [...], member: [...] }` (Gate / `permissionsPlugin` option): a code-defined role → permissions map valid in every scope. A role held in a scope grants its catalogue permissions in that scope only — never in another tenant, never globally. Union with store grants; snapshotted and validated at construction.
  - `inheritGlobalRolePermissions: true | string[]` (opt-in, default `false`): a tenant-held role also resolves its permissions from its `GLOBAL_SCOPE` definition (and the legacy one with `readLegacyGlobalScope`), still granting only in that tenant. A list restricts it to those role names.
  - New `gate.rolePermissions(role, scope)`; `GET /me/access` uses it when reading the Gate's store, so the frontend sees the same resolution.
  
  Roles themselves (`hasRole`, `effectiveRoles`, `audienceRoles`, audience confinement) are unchanged.

### Patch Changes

- Updated dependencies [b0cc59f]
- Updated dependencies [b0cc59f]
  - @basaltkit/core@1.3.2
  - @basaltkit/http@2.2.0

## 2.0.0

### Major Changes

- fb85c40: Security hardening (B04):
  
  - `GLOBAL_SCOPE` is now `'@global'` (was `'global'`), a value no tenant id can take, so a tenant named after the global scope can no longer hold platform-wide grants. The Gate refuses (`ReservedScopeError`, `PERMISSION_SCOPE_RESERVED`, 403) to evaluate a request whose tenant id is `'@global'` or `'global'`; `isReservedScope(id)` lets tenant registries refuse those ids. **Migration:** rewrite stored rows with `scope = 'global'` to `'@global'`, or set `readLegacyGlobalScope: true` temporarily (reserve the `'global'` tenant id first). `MemoryAccessStore` keys can no longer be forged by ids containing its separator. A context that carries a tenant without a non-empty string id also gets `ReservedScopeError` instead of silently falling back to the global scope.
  - Audience confinement now also sees roles held in the global scope: it confines on the current tenant's roles, or on the global ones when the tenant grants none (`gate.audienceRoles()`), so a globally-assigned confined role confines inside tenants and an unnamed global baseline role does not un-confine a tenant's client. `gate.effectiveRoles()` returns the full union `can()` consults.
  - The Gate emits `permission:denied`, `permission:role_assigned`, `permission:role_removed`, `permission:granted` and `permission:delegated` hooks (captured by `auditPlugin` by default); new `gate.assignRole/removeRole/grantToRole/grantToUser` write through the store and emit them.

### Patch Changes

- Updated dependencies [fb85c40]
  - @basaltkit/http@2.1.0

## 1.4.0

### Minor Changes

- 30abb78: `meta.audience`: a permission is a capability, not a surface.
  
  `matter:read` cannot tell "read my own case in the client portal" from "read the
  case with the litigation strategy in it", so a role granted the first also
  passed the guard on the second. That is how an authenticated portal client
  received `200 OK` on an internal listing with their own case's strategy in the
  body — found by hand, not by any test.
  
  Nothing in the framework described *who a route is for*. `meta.auth`,
  `meta.can`, `meta.teamRole`, `meta.subscribed`, `meta.feature` and `meta.tenant`
  all answer other questions.
  
  ```ts
  permissionsPlugin({
    store,
    audiences: { portal: { roles: ['client'], allow: ['portal', 'public'] } },
  })
  
  route({ url: '/portal/matters', meta: { can: 'matter:read', audience: 'portal' } })
  ```
  
  **The default is the whole design: a route that declares no audience is
  unreachable by a confined role.** Not "reachable unless marked internal" — the
  other way round. Marking the internal routes is the obvious version, and it
  fails the first time somebody adds a route without thinking about portals.
  Marking the small, deliberate surface a restricted role may reach is a list
  somebody maintains; marking every route they may not is a list somebody forgets,
  once, silently.
  
  **Confined only when every role the caller holds is named by a rule.** One
  unnamed role and the audiences say nothing about them — because a lawyer who is
  also a client of their own firm must keep working, and refusing them would lock
  a member of staff out of their workplace the day the firm made them a client.
  That rule is taken from the application that found the leak.
  
  Two confined roles reach the union of their rules: each genuinely grants reach
  to its own surface. What neither names stays closed.
  
  **Audiences narrow; they never widen.** The permission check runs regardless, so
  naming an audience is not a way in. Omit `audiences` and nothing changes.

## 1.3.1

### Patch Changes

- 36ab1a1: Add `gate.actor()`, a browser-safe `/match` subpath, and `accessRoutes()`.
  
  **`gate.actor()`** returns the current user with its roles attached. What
  `@basaltkit/auth` puts in the context is `PublicUser` — `{ id, email,
  emailVerified }` — with no roles, rightly, since `auth` does not know this
  package exists. But policies receive that object, so `user.roles?.includes(…)`
  read `undefined` and the policy denied: the right failure mode and an invisible
  one, a partner treated as a stranger in their own firm with no error anywhere.
  
  Nothing filled the gap, so every service hydrated by hand and memoised under a
  private context key it had to invent. This memoises per request *and per scope* —
  the same person can hold different roles in two tenants — and returns `null`
  when there is no user, rather than an actor that fails every check for a reason
  nobody can read.
  
  **`@basaltkit/permissions/match`** exports `permissionMatches` and `permitted`
  and imports nothing. The rule was already implemented and unreachable from a
  browser: the package has a single entry point and depends on `@basaltkit/core`,
  which imports `node:async_hooks`. So frontends rewrote it, and the rewrites
  drifted — one handled `resource:*` and missed the global `'*'`, hiding controls
  from the people allowed to use them.
  
  **`accessRoutes()`** serves `GET /me/access` with `{ roles, permissions }`,
  merging direct grants with everything each role carries. `/auth/me` answers who
  you are; nothing answered what you may do, so every frontend wrote the same
  twenty lines. Not a security surface — the server still decides on every
  request — but a UI that stops offering doors returning 403.
  
  It deliberately has no `meta.auth`: a public page asks before anyone logs in,
  and empty is the honest answer there.
- 36ab1a1: Give route `meta` a shape, and refuse to boot on a plan that is not in the
  catalogue.
  
  **`meta.subscribed` is now checked at boot.** The toolkit already refused to
  boot a route declaring `meta.subscribed` without `subscriptionsPlugin` — it
  checked the *plugin* existed, never that the *value* meant anything.
  `Subscriptions.subscribed()` compares strings and returns false when they do not
  match, and the guard turns that into a 402. So a route gated on a plan absent
  from the catalogue was indistinguishable from one nobody subscribed to: it
  answered 402 to every paying customer, forever, with nothing in the logs.
  
  `subscriptionsPlugin` now validates every `meta.subscribed` against the plans it
  was given and throws `UnknownPlanMetaError`, naming all offending routes at once
  and listing what the catalogue does have. The check runs on `app:booted`, not in
  the plugin's own boot: adapters publish `http:routes` during *their* boot phase,
  so reading the list earlier would depend on plugin order and silently pass.
  
  **`meta` is typed.** It was `Record<string, unknown>`, so `can: 123` compiled.
  `RouteMeta` is exported from `@basaltkit/http` and augmented by each guard
  plugin — `can` by permissions, `subscribed`/`feature` by subscriptions, `auth`
  by auth — the same pattern `BasaltHooks` uses.
  
  It stays open. The index signature keeps every existing route compiling and lets
  applications add their own keys, which means a **misspelt** key still compiles:
  `subcribed: 'pro'` is not a type error. That gap is closed at boot instead, by
  the two checks above. The typing catches wrong value types and lets an editor
  complete the names.
- Updated dependencies [36ab1a1]
- Updated dependencies [d5ca076]
  - @basaltkit/http@2.0.0

## 1.3.0

### Minor Changes

- 104cfb3: `can(user, permission, resource)` no longer degrades silently from ABAC to RBAC when the policy is missing.
  
  **Advisory — this tightens a default.** `can()` looked up `resource:action` in the registered policies and, when nothing matched, *fell through to the permission strings*. A typo in either half — `doc:updat`, or `docs:update` for a policy registered as `doc` — meant the ownership check the author wrote never ran, and a broad grant like `doc:*` allowed the request. The gate answered `true` for a document owned by someone else.
  
  Passing a resource is an explicit statement of ABAC intent, so an unmatched policy now throws `MissingPolicyError` (`PERMISSION_POLICY_MISSING`, 500). The message names the permission, lists the registered policies, and points at the three fixes: register the check with `definePolicy()`, correct the `resource:action` spelling, or drop the resource argument if plain RBAC was what you meant.
  
  Nothing else moves: `can()` **without** a resource is untouched pure RBAC, a registered policy still decides on its own, and `superAdmin` still short-circuits first. The route guard never passes a resource, so no shipped route changes behaviour. To restore the historic fall-through — for apps that pass resources opportunistically — set `onMissingPolicy: 'rbac'` on the gate.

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

## 1.2.0

### Minor Changes

- a76d591: **Security: `meta.can` now supports `string[]` (all-of) and fails CLOSED on unenforceable shapes.**
  
  The guard used to silently skip the permission check for any non-string `meta.can` — `can: ['billing:manage']` or `can: true` type-checked (route meta is `Record<string, unknown>`) and the route served with **no authorization at all**, only the auth check. Now:
  
  - `can: 'projects:delete'` — unchanged.
  - `can: ['reports:read', 'reports:export']` — NEW: requires **all** listed permissions (the natural reading; the sibling API-key guard already uses an array for `meta.scopes`).
  - Anything else (`true`, a number, an empty or mixed array) throws the new `InvalidCanMetaError` (`PERMISSION_META_INVALID`, HTTP 500) on every request to that route — an unenforceable authorization declaration must fail loud, never fail open.
  
  The plugin also claims `'can'` in the new `http:guarded-meta` bucket, so the adapters' boot check can reject routes that declare `meta.can` when `permissionsPlugin` is not registered (see the `@basaltkit/http` release).
  
  **Behavior change:** a route that previously declared a malformed `meta.can` was silently unprotected; it now errors. That is the fix.

### Patch Changes

- Updated dependencies [a76d591]
  - @basaltkit/http@1.12.0

## 1.1.2

### Patch Changes

- 3d09275: Depend on the neutral HTTP contract, not the Fastify adapter.
  
  The package imported `route`/`BasaltRoute`/`RouteGuard`/`RequestEnricher` through `@basaltkit/fastify`, which merely re-exports them from `@basaltkit/http` — but carries a hard `fastify` dependency. Imports now come straight from `@basaltkit/http`, and the runtime dependency swaps `@basaltkit/fastify` → `@basaltkit/http` (`@basaltkit/fastify` stays as a devDependency for the test suite). Express and Hono apps no longer install Fastify transitively through this package. No public API change — the symbols are byte-identical re-exports.

## 1.1.0

### Minor Changes

- 978c5be: Add temporary permissions and delegation. `gate.grantTemporarily(userId,
permissions, { ttlMs | expiresAt })` gives time-boxed access (break-glass,
  short tasks) via a `TemporaryGrantStore`. `gate.delegate({ from, to, permissions,
expiresAt? })` lets one user act with a subset of another's authority via a
  `DelegationStore` — bounded at check time to the delegator's _direct_ permissions
  (never lends more than the delegator has) and non-chaining (a delegatee can't
  re-delegate authority it only holds by delegation). In-memory stores included;
  both are opt-in via `GateOptions`.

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

### Patch Changes

- @basaltkit/core@0.5.0
- @basaltkit/fastify@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [ed43e86]
- Updated dependencies [3e26f2a]
  - @basaltkit/fastify@0.4.0
  - @basaltkit/core@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [4846bc1]
- Updated dependencies [8a0ccbc]
- Updated dependencies [b405334]
- Updated dependencies [7b92e25]
- Updated dependencies [94a01eb]
  - @basaltkit/fastify@0.3.0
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
  - @basaltkit/fastify@0.1.0
