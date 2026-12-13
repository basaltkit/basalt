# Authentication & authorization

## Authentication — `@basaltkit/auth`

```ts
import { authPlugin, authRoutes, mfaRoutes, AUTH } from '@basaltkit/auth'
import { prismaAuthStores } from '@basaltkit/auth-prisma'   // or auth-sqlite; MemoryUserSource for dev only

const authStores = prismaAuthStores(prisma)                 // the UNSCOPED base client
authPlugin({
  users: authStores.users, sessions: authStores.sessions,
  refreshTokens: authStores.refreshTokens, tokens: authStores.tokens, mfa: authStores.mfa,
  secret: env.APP_SECRET,                                   // secret({ minLength: 32 }) in env.ts
  // accessTtl: '15m', refreshTtl: '30d', sessionCookie: {…}, register: 'closed', …
})
fastifyPlugin({ routes: [...appRoutes, ...authRoutes(), ...mfaRoutes()] })
```

- The enricher reads `Authorization: Bearer <jwt>`, the session cookie or
  `x-session-id` and sets `ctx().user` (a `PublicUser`: `id`, `email`,
  `emailVerified`, …; never the hash). No credentials → anonymous (no error);
  an invalid/expired token → 401 `AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED`.
- `meta: { auth: true }` → anonymous gets 401 `AUTH_REQUIRED`. Read the user
  with `ctx().user` in handlers/services. It is typed optional and auth has no
  `requireUser()`; in services narrow it fail-closed
  (`const user = ctx().user; if (!user) throw new HttpError(401, 'AUTH_REQUIRED', '…')`)
  rather than with `!` — the service may be called from a job or command.
- `authRoutes()`: `POST /auth/register` (always **202** `{ ok: true }`,
  enumeration-safe), `POST /auth/login` → `{ user, accessToken, refreshToken }`,
  `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`, verify and
  password-reset routes. Emails are case-insensitive identities.
- Programmatic: `app.container.get(AUTH)` (`register`, `login`, …).
  Tokens for mail flows arrive via hooks (`auth:password_reset_requested`,
  `auth:verify_requested`, `auth:register_existing_email`, `auth:registered`)
  — subscribe in a plugin and send mail; never return tokens over HTTP.
- API keys: `apiKeysPlugin` + `apiKeyRoutes()`; routes declare
  `meta: { scopes: ['…'] }`. OAuth/OIDC (`oauthRoutes`), passkeys, SAML
  (`@basaltkit/auth-saml`) exist — read the auth guide/README before wiring.
- Do not hand-roll JWT verification, password hashing, sessions, CSRF or
  lockout: the package already does them.

## Authorization — `@basaltkit/permissions`

Default-deny Gate. Grants live in an `AccessStore`, scoped to the current
tenant (`ctx().tenant.id`) plus `GLOBAL_SCOPE`.

Not every scaffold includes it: `pnpm add @basaltkit/permissions` (same
major as the app's other packages; `-prisma`/`-sqlite` for durable stores).
`new MemoryAccessStore()` is the in-memory store for dev and tests, like the
scaffold's other `Memory*` stores — not for production.

```ts
import { permissionsPlugin, definePolicy, GATE, GLOBAL_SCOPE, canResource } from '@basaltkit/permissions'
import { prismaAccessStore } from '@basaltkit/permissions-prisma'  // MemoryAccessStore for tests

permissionsPlugin({
  store: prismaAccessStore(prisma).store,
  policies: [InvoicePolicy],
  // roleCatalog: { accountant: ['invoices:*'] },   // code-defined roles valid in every scope
  // superAdmin: (user) => …,                         // bypasses every check — use sparingly
})
```

Permissions are `resource:action` strings; wildcards match segment by segment
(`invoices:*` covers `invoices:pay`, not `invoices:pay:all`; `*` covers all).

### Granting (seeds, admin routes, tests)

```ts
const gate = app.container.get(GATE)
await gate.grantToRole('accountant', ['invoices:*'], 'acme')   // scope = tenant id or GLOBAL_SCOPE
await gate.assignRole(userId, 'accountant', 'acme')
await gate.syncRole('accountant', ['invoices:read', 'invoices:pay']) // code = source of truth
```

Change grants through the Gate (emits audited `permission:*` hooks), not the
store. Outside a request with tenancy active, pass the scope explicitly
(otherwise `PERMISSION_SCOPE_REQUIRED`).

### Protecting routes

```ts
meta: { auth: true, can: 'invoices:read' }                    // RBAC
meta: { auth: true, can: ['reports:read', 'reports:export'] }  // ALL of them
meta: {                                                        // grant AND policy on the loaded resource
  auth: true,
  can: ['invoices:pay', { permission: 'invoices:pay', resource: ({ params }: CanResourceInput) => service().get(params.id) }],
}
// handler: const invoice = canResource<Invoice>('invoices:pay')  — already loaded + authorized; don't reload
```

- Loader returns null → 404 `RESOURCE_NOT_FOUND` (or 403 with
  `notFound: 'deny'`, to avoid id probing).
- Type the loader argument (`CanResourceInput`) — `meta` is an open record so
  it is not inferred.
- A policy only runs when a resource is passed; plain `can: 'x:y'` is pure
  RBAC. The converse matters as much: **with a resource, the policy alone
  decides** — `{ permission, resource }` without the plain string lets any
  user the policy accepts through, grant or not. For "has the grant AND owns
  it" use the array (`['x:y', { permission: 'x:y', resource }]`).
- Order on a resource route: 401 without a user → plain permission strings
  (403) → params/query/body parsed by the route schemas (invalid → 400) →
  loader (null → 404) → policy (403). Unprotected input never reaches a loader.
- Policies decide **who**; state preconditions ("invoice still open?") belong
  in the service as a 409, otherwise an out-of-date request reads as 403.
- Register policies in `permissionsPlugin({ policies })` at the composition
  root (the module exports its policy as part of its public surface); this is
  what the boot-time check of resource requirements reads. A resource requirement whose `resource:action` no policy decides
  refuses the boot (`HTTP_INVALID_ROUTE_META`) — register the policy.

### Policies

```ts
export const InvoicePolicy = definePolicy<Invoice>('invoices', {
  pay: (user, invoice) => invoice.ownerId === user.id && invoice.status === 'open',
}, {
  // list form for listings: (user) => where | true | false
  // filters: { read: (user) => ({ ownerId: user.id }) },
})
await gate.can(user, 'invoices:pay', invoice)        // boolean
await gate.authorize(user, 'invoices:pay', invoice)  // throws PermissionDeniedError (403)
```

In-handler checks (`gate.can/authorize`) are for what a route cannot
declare: a second resource, a computed value, background jobs
(`await gate.actor()` gives the job's actor).

## Teams & tenant membership — `@basaltkit/teams`

- `tenantMembershipPlugin()` rejects authenticated requests for a tenant the
  user does not belong to (403 `TEAM_NOT_A_MEMBER`). Required whenever a
  tenant is resolved from the request (`ai:doctor` rule
  `missing-tenant-membership`).
- `teamsPlugin({ memberships, invitations })` (`prismaTeamsStores(prisma)`),
  `container.get(TEAMS).addMember(tenantId, userId, role)`, invitations,
  `meta.teamRole`.
- Team roles (membership) and permission roles (Gate) are distinct. To give
  members permissions: `teamsPlugin({ access, mirrorRoles })` mirrors
  membership roles into Gate role assignments in the tenant scope (read
  `RoleAssigner`/`mirrorRoles` in the installed teams `.d.ts`), and
  `roleCatalog` declares what each role grants in every tenant. Otherwise no
  member holds any permission until something seeds grants.

## Never

- Check `ctx().user.role === 'admin'` by hand instead of `meta.can`/Gate.
- Put authorization in an enricher, or authentication in a guard.
- Ship a route that declares no `auth` on non-public data (the generator
  adds `meta.auth` to every route; `--public` is a deliberate choice).
