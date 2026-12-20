# Authentication

`@basaltkit/auth` provides complete server-side authentication with the data in
**your** database — no vendor lock-in. Password hashing, JWT with refresh
rotation, sessions, MFA (TOTP), passkeys, social login, API keys and ready-made
routes. It answers *who is calling*; it deliberately does not answer *what they
may do* — that is [authorization](/guide/authorization) — and it is decoupled
from the HTTP framework, so the same wiring works on Fastify, Express and Hono
(see [Adapters](/guide/adapters)).

[[toc]]

## Mental model

Five pieces, and you only ever wire the first two by hand:

| Piece | Registered by | What it does |
| --- | --- | --- |
| **Enricher** | `authPlugin` | Reads `Authorization: Bearer <jwt>` or `x-session-id` and sets `ctx().user`. **No** credentials → the request stays anonymous, no error. An *explicitly* invalid or expired token → `401` |
| **Guard** | `authPlugin` | A route declaring `meta: { auth: true }` requires `ctx().user` — anonymous → `401 AUTH_REQUIRED` |
| **Enricher + guard** | `apiKeysPlugin` | Authenticates `mk_`-prefixed bearers / `x-api-key` into `ctx().apiKey`, and enforces `meta.scopes` |
| **`Auth` service** | `authPlugin`, token `AUTH` | Everything the routes call: register, login, refresh, sessions, verification, reset, MFA. Reach it with `app.container.get(AUTH)` |
| **Routes** | `authRoutes()` · `mfaRoutes()` · `apiKeyRoutes()` · `oauthRoutes()` | Thin, replaceable wrappers over the service |

Two token lifetimes carry the session: a short **access token** (JWT, 15m) sent
on every request, and a long **refresh token** (30d) exchanged for a new pair.
Refresh is rotating with reuse detection — replaying a consumed token revokes the
whole family.

For browser applications, `POST /auth/login` also creates a server-side session
and returns a `Set-Cookie` header. The default `basalt_session` cookie is
`HttpOnly`, `SameSite=Lax`, scoped to `/`, and marked `Secure` in production —
which, as everywhere in Basalt, means anything but an explicit
`NODE_ENV=development` or `test` (an unset `NODE_ENV` counts as production).
Same-origin browser requests then authenticate without exposing the JWT to page
JavaScript. Keep the access and refresh tokens out of `localStorage`.

::: tip `meta.auth` is a request for protection, and it is checked at boot
`authPlugin` claims the `auth` meta key. A route that declares `meta.auth`
while `authPlugin` is **not** registered would serve unprotected, so every
adapter refuses to boot with `UnguardedRouteMetaError`
(`HTTP_UNGUARDED_ROUTE_META`) instead — detailed under *Guarding routes* below.
:::

## Setup

The quickest start uses the in-memory stores — perfect for experimenting, but
everything disappears on restart. Register the plugin and the ready-made routes:

```ts
import { createApp } from '@basaltkit/core'
import { fastifyPlugin, FASTIFY } from '@basaltkit/fastify'
import { authPlugin, authRoutes, MemoryUserSource } from '@basaltkit/auth'

const app = await createApp({
  plugins: [
    authPlugin({
      users: new MemoryUserSource(), // in production: implement UserSource over your DB
      secret: process.env.AUTH_SECRET!, // signs the JWTs (HS256) — keep it secret
      accessTtl: '15m', // short-lived access token (default)
      refreshTtl: '30d', // long-lived refresh token (default)
    }),
    fastifyPlugin({ routes: authRoutes() }),
  ],
}).boot()

await app.container.get(FASTIFY).listen({ port: 3000 })
```

::: warning The `secret` is the vault's key
Use a long, random value (`openssl rand -base64 48`), load it from an environment
variable, and never commit it. If it leaks, anyone can forge tokens. Always serve
auth over HTTPS.
:::

## Durable stores (production)

`authPlugin` accepts a store for each moving part — swap the `Memory*` defaults
for a durable backend and users stay logged in, API keys keep working, and
password-reset tokens survive a redeploy. Two official backends ship ready to go.

### SQLite — `@basaltkit/auth-sqlite`

Zero external dependencies, built on Node's `node:sqlite` (Node 22.5+; on 22.x
run with `--experimental-sqlite`, stable and flag-free on Node 24):

```ts
import { authPlugin, apiKeysPlugin } from '@basaltkit/auth'
import { sqliteAuthStores } from '@basaltkit/auth-sqlite'

const s = sqliteAuthStores('./data/auth.db') // ':memory:' by default; opens + migrates

const app = await createApp({
  plugins: [
    authPlugin({
      secret: process.env.AUTH_SECRET!,
      users: s.users,
      sessions: s.sessions,
      refreshTokens: s.refreshTokens,
      tokens: s.tokens, // email verification + password reset
      mfa: s.mfa,
      accountLinks: s.accountLinks, // OAuth/OIDC provider subject → account
    }),
    apiKeysPlugin({ store: s.apiKeys, users: s.users }),
    fastifyPlugin({ routes: authRoutes() }),
  ],
}).boot()
```

`sqliteAuthStores()` also accepts a `DatabaseSync` you already opened, so auth can
share one connection with the rest of your app. Individual stores
(`SqliteUserSource`, `SqliteSessionStore`, …) are exported too if you want to mix
backends. `s.passkeys` is a durable `PasskeyStore` for `webauthnPlugin({ credentials })`.

A database created before emails were canonicalised may hold rows that differ
only in letter case; a lookup of such an email throws `AUTH_EMAIL_AMBIGUOUS`
instead of picking one. `normalizeAuthUserEmails(s.db)` lowercases the lone
mixed-case rows, reports the twins for you to merge (`{ normalized, conflicts }`,
`dryRun: true` to preview) and, once none are left, builds the case-insensitive
unique index.

### Prisma — `@basaltkit/auth-prisma`

For PostgreSQL/MySQL. Copy the `Auth*` models from
`@basaltkit/auth-prisma/schema.prisma` into your `schema.prisma`, run
`prisma migrate dev && prisma generate`, then:

```ts
import { authPlugin, apiKeysPlugin } from '@basaltkit/auth'
import { prismaAuthStores } from '@basaltkit/auth-prisma'
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })

const prisma = new PrismaClient({ adapter })
const s = prismaAuthStores(prisma) // pass the client directly, no cast

authPlugin({
  secret: process.env.AUTH_SECRET!,
  users: s.users,
  sessions: s.sessions,
  refreshTokens: s.refreshTokens,
  tokens: s.tokens,
  mfa: s.mfa,
  accountLinks: s.accountLinks, // needs the AuthAccountLink model
})
apiKeysPlugin({ store: s.apiKeys, users: s.users })
webauthnPlugin({ config, verifier, credentials: s.passkeys }) // needs the AuthPasskey model
```

::: warning Upgrading to auth-prisma 3.0
3.0 stores the [API key lifecycle](#apikeys-rotation): `AuthApiKey`
(`auth_api_keys`) gains `serviceId`, `previousHash` (unique),
`previousHashExpiresAt`, `rotatedAt`, `allowedIps` and `meta`. Prisma selects
every column of a model, so once the client is regenerated **every** API-key
query fails until the database has the columns. Copy the model from
`@basaltkit/auth-prisma/schema.prisma` (or `schema.mysql.prisma` on MySQL) by
hand (`basalt prisma:sync` only adds missing models, never new fields to an
existing one), run `prisma generate`, then `prisma migrate dev --name
add_api_key_lifecycle` — with schema-per-tenant, in every tenant schema
(`basalt tenant:migrate`). Its warning about the unique constraint on
`previousHash` is safe: the column is new, so every row holds `NULL`. In a
non-interactive shell (CI, a container) `migrate dev` refuses to run; write the
SQL with `prisma migrate diff --from-config-datasource --to-schema
prisma/schema.prisma --script` (or `API_KEY_LIFECYCLE_MIGRATION_SQL`) into a new
`prisma/migrations/<timestamp>_add_api_key_lifecycle/migration.sql` and apply it
with `prisma migrate deploy`. Requires `@basaltkit/auth` 5. All the new
columns are nullable or default to an empty list, so existing keys keep working.
Until the columns exist, API-key requests fail with
`AUTH_API_KEY_SCHEMA_OUTDATED`, whose message carries the exact PostgreSQL and
MySQL `ALTER TABLE` statements (also exported as
`API_KEY_LIFECYCLE_MIGRATION_SQL`). `auth-sqlite` adds the columns itself.
:::

::: warning Upgrading to auth-prisma 2.0
2.0 adds two models: `AuthAccountLink` (`auth_account_links`, the OAuth/OIDC
account links) and `AuthPasskey` (`auth_passkeys`, WebAuthn credentials). Copy
them from `@basaltkit/auth-prisma/schema.prisma` (or run `basalt prisma:sync`),
then `prisma migrate dev --name auth_account_links_passkeys` — with
schema-per-tenant, in every tenant schema. A client generated without them still
compiles; `s.accountLinks` / `s.passkeys` throw `AUTH_PRISMA_MODEL_MISSING` at
first use. Their primary keys are SHA-256 hashes, so every indexed column fits
MySQL's `VARCHAR(191)`; on MySQL copy them from
`@basaltkit/auth-prisma/schema.mysql.prisma` instead, where the long unindexed
columns (`subject`, `credentialId`, `publicKey`) are `@db.Text`, and pass
`prismaAuthStores(prisma, { columnLimits: 'mysql' })` — see
[MySQL](./persistence#mysql).

Email lookups are case-insensitive on PostgreSQL and **refuse ambiguity**: two
legacy rows differing only in case make `findByEmail` throw
`AUTH_EMAIL_AMBIGUOUS`, and `create` refuses a case variant of an existing row
(`AUTH_EMAIL_TAKEN`). Run `normalizeAuthUserEmails(prisma)` once after
upgrading: it lowercases the lone mixed-case rows and returns the twins
(`{ normalized, conflicts }`, `dryRun: true` to preview) for you to merge.
:::

::: warning Upgrading to auth-prisma 1.5
1.5.0 added a nullable `expiresAt` column to `AuthApiKey` (`auth_api_keys`) for
API key expiration. Regenerating the client is not enough: add a migration
(`prisma migrate dev --name add_api_key_expires_at`), which on PostgreSQL is
`ALTER TABLE "auth_api_keys" ADD COLUMN "expiresAt" TIMESTAMP(3);`. With
schema-per-tenant, apply it in **every** tenant schema — add it to your tenant
migrations and run `basalt tenant:migrate`. Until then API-key requests fail
with `AUTH_API_KEY_SCHEMA_OUTDATED`. `auth-sqlite` adds the column itself.
:::

::: tip Bring your own UserSource
No database? Implement the `UserSource` contract yourself — four methods over
your tables. `update` is optional but **required** for email verification and
password reset (`AUTH_UPDATE_UNSUPPORTED` if missing):

```ts
import type { UserSource, AuthUser, UserPatch } from '@basaltkit/auth'

const users: UserSource = {
  async findByEmail(email) { /* SELECT … WHERE email = ? */ return null },
  async findById(id) { /* SELECT … WHERE id = ? */ return null },
  async create(data) { // data = { email, passwordHash, emailVerified? } — hash already computed; persist emailVerified (default false)
    return { id: crypto.randomUUID(), ...data } as AuthUser
  },
  async update(id, patch: UserPatch) { /* UPDATE … */ return null },
  // Optional: bulk contact lookup — see below.
  async findByIds(ids) { /* SELECT id, email, email_verified WHERE id IN (…) */ return [] },
}
```
:::

### Bulk contact lookup (`findByIds`)

`findById` answers one id at a time, which pushes anything that needs the
**contact details of a group** ("email every admin of this tenant") into either
N round trips or — worse — reading the auth tables directly from application
code, coupling your product to the auth schema.

`findByIds` is the optional bulk counterpart, and its contract is deliberately
narrower than `findById`'s:

- it resolves **`PublicUser`**, never `AuthUser` — a directory lookup has no
  business carrying a password hash, and the shipped drivers do not even
  `SELECT` the credential columns;
- one entry per **found** id, **in the order of `ids`**; ids with no account are
  omitted, so the result can be shorter than the input;
- duplicate ids collapse to one entry, and an empty list resolves to `[]`
  without touching the database.

```ts
await users.findByIds?.(['u1', 'u2', 'ghost'])
// → [{ id: 'u1', email: 'ada@acme.test', emailVerified: true }, { id: 'u2', … }]
```

`MemoryUserSource` and both shipped drivers implement it; the SQL ones send one
`WHERE id IN (…)` per chunk of 500 ids, so a large tenant can't exceed the
driver's bind-parameter limit (`idChunkSize` tunes it).

Callers that need it treat it as an optimisation, never a requirement:
[`@basaltkit/teams`](/guide/teams#notifying-everyone-with-a-role) takes the
batched path when your source has `findByIds` and falls back to one `findById`
per member when it doesn't — pass the same `UserSource` to `teamsPlugin({ users })`
and `teams.roleRecipients('acme', 'admin')` returns the admins' contacts.

## Ready-made routes

Register the built-in routes — each is a plain route you can replace or omit:

```ts
import { authRoutes, mfaRoutes, apiKeyRoutes } from '@basaltkit/auth'
import { fastifyPlugin } from '@basaltkit/fastify'

fastifyPlugin({ routes: [...appRoutes, ...authRoutes(), ...mfaRoutes(), ...apiKeyRoutes()] })
```

`authRoutes()` exposes:

| Endpoint | Body | Notes |
| --- | --- | --- |
| `POST /auth/register` | `{ email, password }` | Always `202 { ok: true }` — enumeration-safe (see below). With `register: 'closed'`, `404`; see [Registration policy](#registration-policy) |
| `POST /auth/login` | `{ email, password, mfaCode? }` | → `{ user, accessToken, refreshToken }` |
| `POST /auth/login/mfa` | `{ challenge, code }` | the second step of an SSO login of an MFA account ([details](#sso-mfa)) |
| `POST /auth/login/redeem` | `{ code }` | trades an SSO login's single-use `#login_code` (`delivery: 'code'`) from the browser holding its cookie → `{ user, accessToken, refreshToken }` ([details](#sso-domains-handoff)) |
| `POST /auth/refresh` | `{ refreshToken }` | new token pair; kills the family on reuse |
| `POST /auth/logout` | `{ refreshToken? }` (body optional) | `204`; revokes the refresh family when given, and ends the cookie / `x-session-id` session and expires the cookie. A cookie-only SPA sends no body. A cross-site cookie-only logout is refused (`403 AUTH_CSRF_REJECTED`) |
| `GET /auth/me` | — | `meta.auth` — requires `Authorization: Bearer <jwt>` |
| `POST /auth/verify/request` · `POST /auth/verify` | `{ email }` · `{ token }` | email verification |
| `POST /auth/password/forgot` · `POST /auth/password/reset` | `{ email }` · `{ token, password }` | password reset |

A new `password` (register, reset) is validated at `min(8)`, or against the
`authRoutes({ password })` policy, and `email` as an email address on every
route that takes them — a shorter password is a `400` validation error, not a
weak account. **Login never applies the policy**: an account whose password
predates a stricter policy still signs in, and a stranger learns nothing about
the policy from a failed login. Inputs are also size-capped before any work is done: emails at 254
characters, passwords at 1024 (whatever `password` policy you pass), tokens at
512 — an oversized body is a `400`, never a hash.

Emails are **case-insensitive identities**: `Auth` trims and lowercases every
email before looking it up or creating an account, so `Bob@acme.test` and
`bob@acme.test` are one account. The bundled stores also match rows written
before that case-insensitively.

The unauthenticated routes that hash, mail or guess — `register`, `login`,
`verify/request`, `password/forgot` and `password/reset` — declare
`meta.rateLimit: { limit: 10, windowMs: 60_000 }` (per client ip and route),
enforced when `securityPlugin`'s rate limiter is on. Override or drop it with
`authRoutes({ rateLimit: { limit, windowMs } })` / `authRoutes({ rateLimit: false })`.
Without `securityPlugin({ rateLimit })` nothing enforces it, and the adapter prints
one `console.warn` at boot naming these routes (the boot is not refused) — register
the limiter, or silence it with `allowUnguardedMeta: ['rateLimit']` on the adapter.

A sign-in (`POST /auth/login`, `/auth/login/mfa`, `/auth/login/redeem`) returns the
tokens **and** opens a server session with its cookie. A client that only uses the
bearer tokens (a SPA sending `Authorization`) never presents that cookie, so the
session would just sit in the store until it expired: `authRoutes({ session: false })`
hands out tokens only — no session row, no cookie.

**Choosing routes and their path.** `authRoutes({ only })` keeps only some groups:
`register`, `login` (`/login`, `/login/mfa`, `/login/redeem`), `session`
(`/refresh`, `/logout`, `/me`), `verify` and `password`. An app with its own login
keeps `only: ['verify', 'password']`, without filtering the list by URL (which would
quietly keep a route the package adds later). `basePath` serves them somewhere
other than `/auth`: `authRoutes({ basePath: '/api/auth' })` gives
`POST /api/auth/login`, and `mfaRoutes({ basePath: '/api/auth' })` does the same
for the MFA routes.
Independently of that, `Auth` sends at most 3 reset and 3 verification emails per
account every 15 minutes (`emailRequestThrottle`): extra requests still answer
`200` but mint no token, so the endpoints can't mail-bomb a user or keep
invalidating the link they just received.

::: tip Nothing here reveals whether an account exists
`POST /auth/register` answers the same `202 { ok: true }` for a fresh signup and
for an email that is already taken, and does *equivalent work* (it still hashes
the password) so the timing matches too. The collision is signalled out-of-band
through the `auth:register_existing_email` hook — email the address "you already
have an account, sign in or reset your password" instead of leaking existence in
the HTTP response. Set `enumerationSafeRegister: false` to get the older
`409 AUTH_EMAIL_TAKEN` behaviour; the lower-level `auth.register()` always throws
on a duplicate regardless.

`verify/request` and `password/forgot` answer `200` for the same reason; their
tokens are emailed via the `auth:verify_requested` /
`auth:password_reset_requested` hooks, never returned over HTTP. A completed
password reset revokes every session and refresh token.
:::

### Registration policy {#registration-policy}

`POST /auth/register` serves every plane. On a tenant host that usually should
not mean "anyone who types the company's address gets an account there": the
canonical multi-tenant pattern makes registration on a tenant host
**invite-only**. Say who may sign up with `authRoutes({ register })`, or once
for every self-service path with `authPlugin({ registerPolicy })`:

```ts
import { authPlugin, authRoutes } from '@basaltkit/auth'

// Once: applies to the register route AND to a first social / SSO login.
authPlugin({ users, secret, registerPolicy: ({ email, tenantId }) => tenantId === undefined || allowList.has(email) })
// …or per route:
authRoutes({ register: 'closed' }) // static 404 AUTH_REGISTRATION_CLOSED
```

| `register` | Behaviour |
| --- | --- |
| omitted (default) | The `registerPolicy` of `authPlugin()`, or open when there is none |
| `'open'` | Anyone, even when `authPlugin()` has a `registerPolicy` |
| `'closed'` | `404 AUTH_REGISTRATION_CLOSED` for **every** request. No body is read, so the answer says nothing about any address |
| `(input) => boolean` | Asked with the canonical `email` and the request's `tenantId` (`ctx().tenant?.id`, `undefined` on the apex) |

A predicate that refuses answers the **same `202 { ok: true }`** as a successful
signup, creates nothing, does the same hashing work, and emits
`auth:register_refused` (`{ email, tenantId?, source: 'register' }`) for your
audit log or an out-of-band email. A `404` for "not invited" next to a `202` for
"invited" would turn the route into an oracle for who the company invited. A
policy that throws fails the request (fail closed).

`registerPolicy` on `authPlugin()` also gates the **create** branch of a social /
SSO login (`Auth.socialLogin`). That flow is already authenticated by the
provider, so the refusal is explicit: `RegistrationClosedError`
(`404 AUTH_REGISTRATION_CLOSED`) plus `auth:register_refused` with
`source: 'social'`. Logins into existing accounts and the trusted
`auth.register()` are never gated.

For the usual "invite-only on tenant hosts", `@basaltkit/teams` ships the
policy: `teamsInviteGate(teams)` admits the apex and, on a tenant, only an
address with a pending, unexpired invitation to that tenant. See
[Teams: invite-only registration](/guide/teams#invite-only-registration).

### The register → login → refresh flow (HTTP)

```bash
# 1. Register
curl -X POST http://localhost:3000/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","password":"secretpassword1"}'

# 2. Login → { user, accessToken, refreshToken }
curl -X POST http://localhost:3000/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","password":"secretpassword1"}'

# 3. Call a protected route with the access token
curl http://localhost:3000/auth/me -H 'authorization: Bearer <accessToken>'

# 4. When the access token expires (15m), swap the refresh token for a new pair
curl -X POST http://localhost:3000/auth/refresh \
  -H 'content-type: application/json' -d '{"refreshToken":"<refreshToken>"}'
```

### Same flow in code (the `Auth` class)

Every route is a thin wrapper over the `Auth` service — reach it from the
container with the `AUTH` token, or construct one directly:

```ts
import { AUTH } from '@basaltkit/auth'
const auth = app.container.get(AUTH)

const user = await auth.register('ada@example.com', 'secretpassword1')
const { user: u, tokens } = await auth.login('ada@example.com', 'secretpassword1')
// tokens = { accessToken, refreshToken }
const next = await auth.refresh(tokens.refreshToken) // → new { accessToken, refreshToken }
await auth.revoke(next.refreshToken) // logout for token-based clients
```

### Creating accounts from trusted flows {#trusted-account-creation}

`auth.register()` is the trusted, server-side way to create an account
(seeding, a back-office, a sign-up flow that proved the address before creating
the account). Never hash a password and insert a row yourself. When the flow has
already proved the address (the "open a company" link was clicked from that
inbox), create the account verified:

```ts
const owner = await auth.register(email, password, { emailVerified: true })
```

The flag is persisted with the row (`UserSource.create({ email, passwordHash,
emailVerified })`), so `auth:registered` already carries `emailVerified: true`
and a mail hook decides on its own: unverified, send the verification link;
verified, don't. A provider-verified social login creates its account the same
way.

The public `POST /auth/register` never creates a verified account: an
`emailVerified` field in the body is ignored. A custom `UserSource` written
before `create()` took the flag is patched through `update()`. A source that
can do neither (no `update()`, a `create()` that ignores the flag) cannot record
verification. `register(…, { emailVerified: true })` needs `update()` — the
same requirement as email verification — and without it fails with
`UserUpdateUnsupportedError` **before** writing anything, so a retry gets the
same error and never `EmailTakenError`; a
social login creates the account unverified, links it and signs the user in —
it never fails half-way, which would leave an account every later login of that
provider refuses. Persist `emailVerified` in `create()` (or implement
`update()`) to get verified accounts.

## Refresh rotation with reuse detection

Every refresh consumes the token and issues a new one in the same family. If a
consumed token comes back — a theft indicator — the whole family is revoked:

```ts
const { tokens } = await auth.login(email, password)
const next = await auth.refresh(tokens.refreshToken) // old token now dead

// replaying the old token throws RefreshReusedError (401 AUTH_REFRESH_REUSED)
// and kills the entire family — the user must log in again
await auth.refresh(tokens.refreshToken)
```

Consumption is a **compare-and-swap**, not a read-then-write: `markUsed` marks
the token used only if it is still unused and reports whether *this* call did
it. Two concurrent refreshes of the same token — the legitimate client and a
thief racing it — resolve to at most one winner and a `RefreshReusedError`;
without the CAS both would succeed and reuse detection would never fire. The
loser revokes the family; if that lands before the winner has stored its rotated
token, the winner is refused as well, so no token outlives its revoked family.
The same CAS applies to the single-use verification and reset tokens. A refresh
token whose user no longer exists is refused.

`auth.revokeAllTokens(userId)` is a full "log out everywhere": it revokes every
refresh token and server-side session of the user and, with a `tokenVersions`
store, every outstanding access token. A revoked access token is answered like
any other dead credential: `401 AUTH_TOKEN_INVALID`, never the `400` of an
expired e-mail link.

::: tip Writing your own store
`AuthTokenStore.markUsed` and `RefreshTokenStore.markUsed` return
`Promise<boolean | void>`. Make the update conditional (`WHERE token = ? AND
used_at IS NULL`) and return whether it changed a row. Returning `void` keeps
the older read-then-write behaviour — it still compiles and runs, but without
the race protection.
:::

Passwords are hashed with **scrypt** (memory-hard, zero dependencies); an
argon2id driver can be swapped in via the `PasswordHasher` contract
(`hasher: new MyArgon2Hasher()`). The cost is read from each stored hash, so it is
capped: a hash declaring more than N=2^20, r=32, p=16 (or 512 MiB) never verifies,
and a tampered row cannot pin the CPU on every login attempt.

### Session profiles: different lifetimes per client {#session-profiles}

A mobile app usually keeps a session longer than a browser tab. `sessionProfiles`
names token lifetimes, and a password login picks one:

```ts
authPlugin({
  userSource,
  secret: env.JWT_SECRET,
  sessionProfiles: { mobile: { accessTtl: '1h', refreshTtl: '90d' } },
})

// the ready-made routes choose the profile from the request
authRoutes({ sessionProfile: (request) => (request.headers['x-client-type'] === 'mobile' ? 'mobile' : undefined) })

// or in code
await auth.login(email, password, { profile: 'mobile' })
```

A login without a profile uses `accessTtl` and `refreshTtl`, and a profile that
leaves one out falls back to it. The profile is recorded in the refresh-token
family, so every rotation keeps the lifetimes of the login that started the
session; the client cannot switch profile at refresh. A profile name that is not
configured is refused with `UnknownSessionProfileError` (400), before the password
is checked. Profile names match `^[a-z][a-z0-9_-]{0,31}$`, and a bad name or
duration fails at boot. Profiles apply to password logins only.

## Custom token claims {#token-claims}

An access token carries `sub`, and `tv` / `amr` when they apply. `tokenClaims`
adds claims of your own to **every** access token `Auth` signs — login, MFA
completion (login or social login with a code), social / SSO login, and every
refresh — and `verifyClaims` (on `authPlugin`) checks them on each request a
bearer token authenticates:

```ts
authPlugin({
  users,
  secret: process.env.AUTH_SECRET!,
  // (user, { reason: 'login' | 'social' | 'refresh', amr?, request? }) => claims
  tokenClaims: async (user) => ({ org: await orgOf(user.id) }),
  // (claims, context) => boolean — false → 401 AUTH_TOKEN_CLAIMS_REJECTED
  verifyClaims: (claims, context) => claims.org === context.org?.id,
})
```

- **Refresh re-derives them.** `tokenClaims` is called again on each refresh
  (`reason: 'refresh'`, with the login's `amr`), so a rotated token carries the
  same claims for as long as the inputs are the same — and the current value
  when they changed. The call happens before the refresh token is consumed: a
  throw fails the refresh but leaves the token usable.
- **Reserved names are refused.** Returning `sub`, `tv`, `amr`, `iat`, `exp`,
  `nbf`, `iss`, `aud` or `jti` (`RESERVED_TOKEN_CLAIMS`) fails the sign-in with
  `500 AUTH_TOKEN_CLAIM_RESERVED` — a custom claim never overwrites the subject,
  the expiry or the revocation data. A throwing `tokenClaims` fails the sign-in
  too (fail closed).
- **`verifyClaims` runs before the user lookup**, after the signature, expiry
  and token version passed. `false` answers `401 AUTH_TOKEN_CLAIMS_REJECTED`
  (`TokenClaimsRejectedError`) whatever user the `sub` would have found. It sees
  bearer access tokens only: sessions and API keys carry no claims.
- **Claims are readable by the client.** A JWT is signed, not encrypted — put
  identifiers in it, never secrets.

Both default to nothing: without them, tokens and verification are exactly as
before.

### Binding tokens to the tenant {#tenant-bound-tokens}

With schema-per-tenant and one signing secret, the only thing that keeps a
token issued on tenant A out of tenant B is that its `sub` does not exist in
B's `auth_users`. When it does — a data import, a hand-written row, ids from a
sequence — A's token gets `200` on B's routes and `can:` resolves **B's** roles
for that id. `tenantBoundTokens()` closes that gap:

```ts
import { authPlugin, tenantBoundTokens } from '@basaltkit/auth'

plugins: [
  tenancyPlugin({ /* … */ }),          // first: the tenant must be resolved
  authPlugin({ users, secret, ...tenantBoundTokens() }),
]
```

- every access token carries `tid` — the id of the tenant it was issued on
  (`ctx().tenant.id`), or `null` on the central plane;
- a bearer token is accepted only where `tid` equals the tenant resolved for the
  request. On another tenant, on the apex, or without `tid` (issued before the
  binding was turned on) it is `401 AUTH_TOKEN_CLAIMS_REJECTED`.

It returns `{ tokenClaims, verifyClaims }` and composes with your own:
`tenantBoundTokens({ claim: 'tenant', tokenClaims, verifyClaims })` (your check
runs once the tenant check passed). Auth reads `ctx().tenant` structurally and
does not depend on `@basaltkit/tenancy`. Turning it on refuses the access tokens
already in circulation (they have no `tid`); clients recover with their next
refresh, which is bound. Tokens minted outside a request (a script, a job) take
the tenant of the surrounding `tenancy.run`.

### Disabled accounts: `canSignIn` {#can-sign-in}

An account that is suspended, graduated or blocked should stop working at
once, not when its tokens expire. Give `authPlugin` a `canSignIn` policy:

```ts
authPlugin({
  users,
  secret: env.JWT_SECRET,
  canSignIn: (user) => user.status === 'active',
})
```

It is asked on every way in: password login, social login and SSO, refresh,
`createSession()`, and on every request that carries a bearer token or a
session. A refused account gets `AUTH_ACCOUNT_DISABLED`
(`AccountDisabledError`): `403` at login, social login and `createSession()`,
where signing in is refused; `401` on a bearer token, session or refresh token
the client already holds, so the client treats it as a session that ended and
goes back to login instead of showing "forbidden". A refused refresh also revokes the token family, so
the old refresh token cannot be replayed later. The policy reads the
`PublicUser` your store returns: keep the field it checks in the store, so a
change is seen on the next request. `auth.canSignIn(user)` and
`auth.assertCanSignIn(user)` run the same check from your own code.

### Requiring SSO: `signInMethod` {#sign-in-method}

`canSignIn` answers *whether* an account may be used; `signInMethod` answers
*how* it may sign in. It is asked once, at login, after the credentials checked
out — so a firm that has switched on SSO can refuse passwords:

```ts
authPlugin({
  users,
  secret: env.JWT_SECRET,
  signInMethod: async (user, { method }) =>
    method !== 'password' || !(await firms.requiresSso(user.email)),
})
```

`method` is `'password'` (`auth.login`), `'social'` (OAuth/OIDC, with the
`provider` name) or `'saml'`. A refusal is `403 AUTH_METHOD_NOT_ALLOWED`
(`SignInMethodNotAllowedError`, `details: { method }`) and the
`auth:method_refused` hook. A passkey login ends in your own `createSession()`
call — check the policy there if passkeys are allowed.

### One-time codes for non-users: `OneTimeCodes` {#one-time-codes}

A signer, a guest or a client who is not a user can still prove they hold a
phone or a mailbox. `OneTimeCodes` issues numeric codes and checks them — you
deliver them (mailer, `smsChannel`):

```ts
const codes = new OneTimeCodes({ store, secret: env.OTP_SECRET }) // store: OneTimeCodeStore
const code = await codes.issue(`portal:${client.id}`)             // replaces any outstanding code
await codes.verify(`portal:${client.id}`, input)                  // true once
```

Only a keyed hash is stored; a code expires (`ttl`, default 10 min), works once
(two right answers racing: one wins) and is burnt after `maxAttempts` wrong
guesses (default 5). A shared `store` needs a shared `secret` — its `attempt()`
must be atomic and its `delete()` must report whether a code was there.

## Guarding routes and reading the user

`authPlugin` registers an **enricher** (reads `Authorization: Bearer <jwt>`, the
session cookie, or `x-session-id` and sets `ctx().user`) and a **guard**. Declare `meta.auth` on a
route; the guard returns `401 AUTH_REQUIRED` for anonymous requests. `ctx().user`
is a `PublicUser` — it never includes the password hash:

```ts
import { ctx } from '@basaltkit/core'
import { route } from '@basaltkit/fastify'

route({
  method: 'GET',
  url: '/me',
  meta: { auth: true }, // anonymous → 401 AUTH_REQUIRED
  async handler() {
    const user = ctx().user // { id, email, emailVerified, … }
    return { hello: user?.email }
  },
})
```

The browser session can be configured through `sessionCookie`:

```ts
authPlugin({
  users,
  secret: process.env.AUTH_SECRET!,
  sessionCookie: {
    name: 'app_session',
    path: '/app',
    sameSite: 'Strict',
    secure: true,
  },
})
```

A request with no credentials stays anonymous (no error); an explicit invalid or
expired token returns `401 AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED`.

### Cookie sessions and CSRF

The session cookie is *ambient* — the browser attaches it to requests other
sites trigger. So a request whose only credential is that cookie, with a method
other than `GET`/`HEAD`/`OPTIONS`, is **not authenticated** when the browser marks
it `Sec-Fetch-Site: cross-site` or `same-site` (a sibling subdomain, which
`SameSite=Lax` does not stop), or when its `Origin` is neither the request's own
host nor a trusted origin. A `meta.auth` route then answers
`403 AUTH_CSRF_REJECTED`. Bearer tokens, `x-session-id` and API keys are not
ambient and are unaffected; requests without browser metadata (curl, servers)
pass. Allow a front-end served from another origin, or opt out:

```ts
authPlugin({ users, secret, csrf: { trustedOrigins: ['https://app.example.com'] } })
authPlugin({ users, secret, csrf: false }) // not recommended
```

### Session lifetime: idle timeout and `__Host-` cookies {#session-hardening}

`sessionTtl` (default `30d`) is an **absolute** lifetime: an active session
still ends then. `sessionIdleTtl` adds an **idle** timeout — a session unused
for longer is refused (the request is anonymous, so a `meta.auth` route answers
`401`) and deleted:

```ts
authPlugin({
  users,
  secret: process.env.AUTH_SECRET!,
  sessions: s.sessions,
  sessionTtl: '12h',      // absolute
  sessionIdleTtl: '30m',  // idle
  sessionCookie: { name: '__Host-session' },
})
```

Activity is recorded with the store's `touch()`, at most once per
`min(60s, sessionIdleTtl / 4)`, so the effective idle limit can exceed the
setting by that much. The store must implement `touch`: the memory store and
`@basaltkit/auth-sqlite` do; `@basaltkit/auth-prisma` does with
`prismaAuthStores(prisma, { trackSessionActivity: true })` after you add the
`lastSeenAt` column. A store without it makes `authPlugin` fail at boot rather
than silently not enforcing the timeout.

When you turn the option on, a session row with no `lastSeenAt` (written before
the store recorded it) starts its idle clock on its next use. A row that does
carry one is measured from it — and while the option was off nothing touched
it, so it still holds the creation time. Expect sessions older than
`sessionIdleTtl` to be signed out once, on their next request, at rollout.

A cookie named `__Host-…` or `__Secure-…` must follow the browser's prefix
rules, or the browser silently drops it and every login "succeeds" without a
session. Basalt applies them: both prefixes imply `Secure` when `secure` is
unset — in every environment, so it also works on `http://localhost` — and
`__Host-` implies `Path=/` (Basalt never sets `Domain`). Outside production
that implied `Secure` logs a one-time boot warning: cookie jars in test clients
(supertest, tough-cookie) do not send a `Secure` cookie back over plain `http`,
so use an unprefixed name outside production (`name: isProd ? '__Host-sid' :
'sid'`) or set `secure: true` explicitly, which silences it.

A contradicting `secure: false` (including `secure: process.env.NODE_ENV ===
'production'` in dev and test), or a `__Host-` cookie with another `path`,
refuses the boot with `AUTH_SESSION_COOKIE_INVALID` (`SessionCookieConfigError`,
since `@basaltkit/auth` 5): the browser would drop that cookie, so every login
would fail silently. Switch the name with the environment instead —
`name: isProd ? '__Host-sid' : 'sid'` — and drop the `secure`/`path` override.
`__Host-` is the strongest choice for a session
cookie: a sibling subdomain cannot set or shadow it.

The prefixes match case-insensitively, as in current browsers (`__host-sid` is
a `__Host-` cookie). The warnings are independent and each is logged once per
`sessionCookie` object. An unprefixed cookie with `sameSite: 'None'` and no `Secure` (the default
outside production) also warns, because browsers drop `SameSite=None` without
`Secure`; it is emitted unchanged.

### Account routes: `meta.account` and `meta.mfa` {#account-routes}

Every `authRoutes()` route, every `mfaRoutes()` route and both `oauthRoutes()`
routes declare `meta.account: true` — they are about the caller's own identity,
not a tenant's data, so `@basaltkit/teams`' `tenantMembershipPlugin` lets a
non-member through (signing in on a company's subdomain before accepting its
invitation). `account` is a neutral key: mark your own profile/settings routes
with it too. They also declare `meta.mfa: false` (except
`POST /auth/mfa/disable`), which keeps them reachable under
[`requireMfa`](#requiring-mfa-by-policy). `ACCOUNT_META` exports the pair.

### `meta.auth` is verified at boot

Declaring `meta.auth` is a *request* for protection; the guard `authPlugin`
registers is what enforces it. A route that asks for protection nobody enforces
would serve unprotected and answer `200` — so every adapter calls the guarded-meta
check while registering routes and **refuses to boot**:

```
UnguardedRouteMetaError: Refusing to boot: 1 route(s) declare security meta that
NO registered guard enforces — they would serve unprotected:
  - GET /me declares meta.auth
```

The error carries `code: 'HTTP_UNGUARDED_ROUTE_META'` and names every offender.
The fix is normally to register the enforcing plugin: `auth` → `authPlugin`,
`can` → `permissionsPlugin`, `teamRole` → `teamsPlugin`. When protection genuinely
happens at an outer edge (an API gateway that already authenticates), opt out
explicitly on the adapter:

```ts
fastifyPlugin({ routes, allowUnguardedMeta: ['auth'] }) // or `true` for every key
```

`meta: { auth: false }` is an explicit opt-*off*, not a protection request, and is
never flagged. The same option exists on `expressPlugin` and `honoPlugin` — see
[Adapters](/guide/adapters) — and the guard/meta split is laid out in
[Authorization](/guide/authorization).

## Multi-factor authentication (TOTP)

Register `mfaRoutes()` for enroll / activate / status / disable (all require
login). **TOTP** is the 6-digit code from apps like Google Authenticator.

```ts
fastifyPlugin({ routes: [...authRoutes(), ...mfaRoutes()] })
```

The enroll → activate → recovery flow:

```ts
const auth = app.container.get(AUTH)

// 1. Enroll: generate a pending secret + a QR URI to render
const { secret, otpauthUri } = await auth.enrollMfa(user.id)
//    otpauthUri → render as a QR code; secret → manual entry fallback

// 2. Activate with a code from the authenticator app → recovery codes (shown ONCE)
const { recoveryCodes } = await auth.activateMfa(user.id, '123456')
//    recoveryCodes: 10 single-use codes stored as SHA-256 hashes

// 3. Status / disable
await auth.mfaStatus(user.id)          // { enabled, pending }
await auth.disableMfa(user.id, '123456') // requires a valid current or recovery code
```

Over HTTP the same flow is `POST /auth/mfa/enroll` → `POST /auth/mfa/activate`
`{ code }` → `GET /auth/mfa/status` / `POST /auth/mfa/disable` `{ code }`.

Once MFA is on, `login` requires a code — pass it as the optional third argument
(or the `mfaCode` field on `POST /auth/login`):

```ts
await auth.login(email, password)            // → MfaRequiredError (401 AUTH_MFA_REQUIRED)
await auth.login(email, password, '123456')  // → { user, tokens }
```

A correct password with a missing code **does** count toward the login throttle
(per account and per IP): `AUTH_MFA_REQUIRED` reveals the password was right, so it
is budgeted like a guess (see [Brute-force lockout](#brute-force-lockout)); the
successful sign-in with the code clears the account counter. A wrong code throws
`MfaInvalidCodeError` and counts toward the throttle too. Both a TOTP code and
a recovery code are accepted (recovery codes are consumed on use). The TOTP
implementation is dependency-free and verified against the RFC 6238 test vectors.

`enrollMfa` on an account whose MFA is already on throws `MfaAlreadyEnabledError`
(`409 AUTH_MFA_ALREADY_ENABLED`) — re-enrolling would switch the second factor off
without a code; disable it with a code first. The MFA routes are session-only
(`meta.apiKey: false`): an API key can never enroll or disable MFA.

### Encrypting TOTP secrets at rest {#mfa-encryption}

With `mfaEncryption`, TOTP secrets are stored as `bka2.<keyId>.…` envelopes:
AES-256-GCM under a key derived with HKDF-SHA256, **bound to the user** (a secret
copied into another user's row does not decrypt there). `keys` is a ring — the
first key seals new secrets, the others stay readable — so rotating is adding a
key at the front and re-encrypting at leisure:

```ts
authPlugin({
  users, secret: env.APP_SECRET,
  mfaEncryption: { keys: [{ id: '2026-09', key: env.MFA_KEY }, { id: '2025-01', key: env.MFA_KEY_OLD }] },
})
for (const userId of usersWithMfa) await auth.reencryptMfaSecret(userId) // 'resealed' | 'current' | 'none'
```

A stored value that is not such an envelope is **refused** (`AUTH_SECRET_UNREADABLE`):
someone with write access to the table cannot swap an encrypted secret for a
plaintext one they know. Keys must be at least 32 bytes; `mfaEncryptionKey: key`
is shorthand for a one-key ring with id `default`.

**Migrating from the `v1:` format or plaintext rows** (before `@basaltkit/auth`
4.0): read them through an explicit, temporary opt-in, re-encrypt every row, then
remove it:

```ts
mfaEncryption: {
  keys: [{ id: '2026-09', key: env.MFA_KEY }],
  legacy: { v1Keys: [env.OLD_MFA_ENCRYPTION_KEY], plaintext: true }, // migration window only
}
```

`SecretBox` (the same envelope, with your own `purpose`/`subject`) is exported
for other secrets you keep at rest.

### Requiring MFA by policy {#requiring-mfa-by-policy}

`requireMfa` makes a second factor mandatory — for everyone, or per user /
request with a policy function:

```ts
authPlugin({ users, secret, requireMfa: true })
authPlugin({ users, secret, requireMfa: (user, context) => user.email.endsWith('@acme.test') })
```

Tokens and sessions record how the user signed in (`amr`): `['pwd']`, or
`['pwd', 'mfa']` when a code was verified at login (`['fed', …]` for social
login). The access token carries it as the `amr` claim, every refresh of that
login keeps it, and the session cookie carries it HMAC-signed with `secret` (no
store schema change); the enricher exposes it as `ctx().amr`. An authenticated
request without `mfa` in `amr` is refused:

- `403 AUTH_MFA_ENROLLMENT_REQUIRED` — the account has no MFA yet: enrol
  (`/auth/mfa/enroll` + `/activate`), then sign in again with a code;
- `403 AUTH_MFA_REQUIRED` — MFA is on but this credential was obtained without
  it (e.g. issued before enrolment): sign in again with a code.

Routes declaring `meta.mfa: false` are exempt (all of `authRoutes()` — login,
`/auth/me`, logout… — and MFA enrol / activate / status). API-key requests are
not subject to the policy; minting a key needs an MFA session under it.
Independently of the policy, `meta: { auth: true, mfa: true }` requires MFA on
one route (step-up for a sensitive action). Off by default.

Listings follow the same rule: the [MCP `tools/list`](/guide/mcp#what-tools-list-shows)
hides `meta.mfa: true` routes (and, under `requireMfa: true`, every
authenticated route not exempted) from a session without `mfa` in `ctx().amr`.
That check only reads `ctx()`. A `requireMfa` **function** is never called for a
listing, so under a function policy the routes stay listed and the guard
decides on the call.

::: tip Writing your own `MfaStore`
Implement the optional `consumeTotpStep(userId, step)` and
`consumeRecoveryCode(userId, hash)` as conditional updates that return whether
*this* call consumed the code (the memory, SQLite and Prisma stores do). Without
them `Auth` falls back to read-then-write, and two parallel requests carrying the
same captured code can both pass.
:::

## Passkeys (WebAuthn)

Passkeys let users sign in with Face ID, Touch ID or a hardware security key — no
password to phish or leak. Basalt drives the whole ceremony (challenges, browser
options, credential storage, single-use challenges, the clone-detection counter)
and delegates only the cryptography to a small verifier you implement over
[`@simplewebauthn/server`](https://simplewebauthn.dev), so the framework carries
no WebAuthn dependency.

```ts
import { webauthnPlugin, type WebAuthnVerifier } from '@basaltkit/auth'
import { verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server'

const verifier: WebAuthnVerifier = {
  async verifyRegistration(i) {
    const v = await verifyRegistrationResponse({
      response: i.response as never,
      expectedChallenge: i.expectedChallenge,
      expectedOrigin: i.expectedOrigin,
      expectedRPID: i.expectedRpId,
      requireUserVerification: i.requireUserVerification,
    })
    if (!v.verified || !v.registrationInfo) return { verified: false }
    const c = v.registrationInfo.credential
    return { verified: true, credential: {
      id: c.id, publicKey: Buffer.from(c.publicKey).toString('base64url'), counter: c.counter,
    } }
  },
  async verifyAuthentication(i) {
    const v = await verifyAuthenticationResponse({
      response: i.response as never,
      expectedChallenge: i.expectedChallenge,
      expectedOrigin: i.expectedOrigin,
      expectedRPID: i.expectedRpId,
      requireUserVerification: i.requireUserVerification,
      credential: {
        id: i.credential.id,
        publicKey: Buffer.from(i.credential.publicKey, 'base64url'),
        counter: i.credential.counter,
      },
    })
    return { verified: v.verified, newCounter: v.authenticationInfo?.newCounter ?? i.credential.counter }
  },
}

app.use(webauthnPlugin({
  config: { rpId: 'example.com', rpName: 'Example', origin: 'https://example.com' },
  verifier,
}))
```

### The four steps

Resolve the service from the `WEBAUTHN` token and drive it from your routes. The
`sessionKey` ties a challenge to the current session — the user id when signed in,
or a session id for logged-out login.

```ts
import { WEBAUTHN } from '@basaltkit/auth'
const passkeys = container.get(WEBAUTHN)

// 1. Register — a signed-in user adds a passkey
const regOptions = await passkeys.startRegistration(sessionKey, { id: user.id, name: user.email })
// → @simplewebauthn/browser startRegistration(regOptions), then POST the result back:
await passkeys.finishRegistration(sessionKey, user.id, browserResponse, 'MacBook')

// 2. Sign in — usernameless: omit the userId
await passkeys.startAuthentication(sessionKey)
const { userId } = await passkeys.finishAuthentication(sessionKey, browserResponse)
// → mint your session / JWT for userId
```

`finishAuthentication` looks the credential up by id, verifies it, checks the
signature counter **increased** (a clone throws `PasskeyClonedError`; a
non-integer counter is refused), and stores the new counter. When
`startAuthentication(sessionKey, userId)` names a user — step-up or
re-authentication — only **that user's** passkey satisfies the challenge (another
account's throws `WEBAUTHN_SUBJECT_MISMATCH`).

Use `passkeys.list(userId)` / `passkeys.remove(userId, credentialId)` for a
"manage devices" screen. `remove` only deletes a passkey owned by `userId` — an
unknown or foreign id throws `PASSKEY_NOT_FOUND` — so pass the authenticated
user's id, never one from the request. The default `userVerification: 'preferred'`
lets an authenticator without PIN/biometric sign (possession only): set
`'required'` when a passkey is the only factor.

::: warning Security
The challenge is bound to the user you pass to `startRegistration`;
`finishRegistration` throws `WEBAUTHN_SUBJECT_MISMATCH` if the `userId` differs, so
a passkey can never be bound to someone else's account — always take `userId` from
the authenticated session, never from request input. In production, swap the
default in-memory `PasskeyStore` / `WebAuthnChallengeStore` for durable ones
(`s.passkeys` from `auth-sqlite` / `auth-prisma`).

Clone detection is atomic: the new signature counter is written with
`PasskeyStore.compareAndSetCounter(id, expected, next, lastUsedAt)`, a conditional
update that succeeds only if the stored counter is still the one the assertion was
checked against. Two concurrent assertions presenting the same counter (a cloned
authenticator used alongside the genuine one) cannot both pass — the loser gets
`PASSKEY_CLONED`. A custom store must implement it; one without it is refused at
construction (`PASSKEY_STORE_OUTDATED`).
:::

## Social login (OAuth)

Sign in with Google or GitHub via the OAuth 2.0 authorization-code flow — no SDK.
The flow is bound to the browser that started it: `GET /auth/oauth/:provider`
sets a short-lived `HttpOnly`, `SameSite=Lax` cookie (`__Host-basalt_oauth` in
production) holding a random binding; the HMAC-signed `state` carries its hash,
the **PKCE** verifier (S256) and the OIDC `nonce` are derived from it, and the
callback refuses a `state` that arrives without the matching cookie. Each `state`
is single-use. An attacker's callback URL opened in a victim's browser (login
CSRF) or an injected authorization code is therefore rejected.

```ts
import {
  authPlugin, oauthPlugin, oauthRoutes, authRoutes, googleProvider, githubProvider,
} from '@basaltkit/auth'

createApp({
  plugins: [
    authPlugin({ users, secret: env.APP_SECRET }),
    oauthPlugin({
      secret: env.APP_SECRET, // signs the state
      providers: [
        googleProvider({ clientId: env.GOOGLE_ID, clientSecret: env.GOOGLE_SECRET }),
        githubProvider({ clientId: env.GITHUB_ID, clientSecret: env.GITHUB_SECRET }),
      ],
    }),
  ],
})

// register the routes
fastifyPlugin({ routes: [...authRoutes(), ...oauthRoutes({ callbackBaseUrl: 'https://app.example.com' })] })
```

Two routes per provider are added:

- `GET /auth/oauth/:provider` → redirects to the provider. Register
  `${callbackBaseUrl}/auth/oauth/:provider/callback` as the provider's redirect URI.
- `GET /auth/oauth/:provider/callback` → verifies the state against the binding
  cookie (then clears it), exchanges the code with the PKCE verifier, and logs the
  user in. The response is JSON `{ user, accessToken, refreshToken }`;
  pass `successRedirect` to bounce the browser back to your SPA with the tokens in
  the URL fragment instead.

New accounts are created **passwordless** (they authenticate via the provider
until a password is set); a provider-verified email flips `emailVerified`.
`Auth.socialLogin(email, { emailVerified, identity: { provider, subject } })` is
the underlying primitive if you wire a custom provider (or call
`oauth.authorize()` / `oauth.callback({ …, binding })` yourself).

**Accounts are linked by the provider's subject.** The first login of a provider
account records an account link — provider name + its stable `subject` (`sub`) →
local account — in the `accountLinks` store (`authPlugin({ accountLinks })`;
`auth-sqlite` / `auth-prisma` ship one, the default is in-memory). From then on:

- the link decides, not the email: if the user changes their email at the IdP,
  they still reach the same account;
- a **different** subject of the same provider asserting that account's email is
  refused with `AccountLinkConflictError` (`409 AUTH_ACCOUNT_LINK_CONFLICT`) —
  a second IdP account cannot take the first one's place. For an IdP that
  re-issues subjects (a directory migration), opt in with
  `oauthPlugin({ …, subjectConflict: 'link' })`.

Emits `auth:account_linked` when a link is recorded.

::: warning A first login links to an existing account only through a verified email
Linking a provider account to an **existing** account requires the provider to vouch for the
email (`emailVerified: true`); otherwise `socialLogin` throws
`SocialLinkRefusedError` (`403 AUTH_SOCIAL_LINK_REFUSED`) and the user must sign
in with their password. GitHub's driver treats the fallback `/user` email as
unverified. When the existing account had never verified its own email (someone
may have registered the address first), its password, sessions, refresh tokens
and MFA are revoked before the verified owner is let in
(`auth:social_account_adopted`) — together with any account links that registrant
had made.

An existing account with **MFA enabled** is not logged in by the provider alone:
`socialLogin` throws `MfaRequiredError` unless you pass `mfaCode`. If your IdP
enforces its own second factor, declare it explicitly with
`oauthPlugin({ …, mfa: 'provider' })` (or `socialLogin(email, { …, mfa: 'provider' })`):
no code is asked and the session counts as two-factor (`amr: ['fed', 'mfa']`), so
`requireMfa` guards and step-up checks accept it. `mfa: 'skip'` also asks for no
code, but the session stays `['fed']` — it is not vouched for as a second factor.
:::

### Enterprise SSO (OIDC)

Any OpenID Connect IdP — Okta, Azure AD / Entra ID, Auth0, Google Workspace,
Keycloak — plugs in as a provider. Give the three endpoints, or let
`discoverOidcProvider` read them from the IdP's `.well-known/openid-configuration`:

```ts
import { oidcProvider, discoverOidcProvider, oauthPlugin } from '@basaltkit/auth'

// explicit endpoints…
oidcProvider({ name: 'okta', authorizeUrl, tokenUrl, userInfoUrl, clientId, clientSecret })

// …or discovery (await at startup)
const okta = await discoverOidcProvider({ name: 'okta', issuer: 'https://acme.okta.com', clientId, clientSecret })
oauthPlugin({ secret: env.APP_SECRET, providers: [okta] })
```

Discovery checks that the document's `issuer` equals the one you configured and
that every endpoint is `https:` (plain `http:` only to a loopback host).

**Restrict each IdP to its email domains.** A customer's IdP admin decides which
emails it asserts as verified, and a verified email links to the existing account
holding it — so without a restriction Acme's IdP could assert `ceo@globex.com` and
log into Globex's CEO account. Give every enterprise provider its
`allowedEmailDomains`; a login for any other domain fails with
`AUTH_OAUTH_EXCHANGE_FAILED` before an account is looked up:

```ts
const acme = await discoverOidcProvider({ name: 'acme', issuer, clientId, clientSecret, allowedEmailDomains: ['acme.com'] })
const globex = oidcProvider({ name: 'globex', /* … */ allowedEmailDomains: ['globex.com'] })
oauthPlugin({ secret: env.APP_SECRET, providers: [googleProvider(keys), acme, globex] })
```

With **more than one provider**, every `oidcProvider` / `discoverOidcProvider`
entry must declare `allowedEmailDomains` or `allowAnyEmailDomain: true` (only for
an IdP you fully control), or the service refuses to start with
`AUTH_OAUTH_PROVIDER_CONFIG`. Google and GitHub only assert emails they verified
themselves and are not affected; a custom `OAuthProvider` opts in with
`enterprise: true`. The **first** login of an IdP account links it by its verified
email — the allowlist is what scopes which accounts each IdP can link; after that
the provider's `subject` decides (see above).

Provider replies are validated: a profile without a string `sub`/`email` (or an
email that is not a single-`@` address) fails the login; an `openid` flow must
return an `id_token` whose `nonce`, `aud` (your client id), `exp` and — when the
provider declares an `issuer` — `iss` match; every provider call has a deadline
(`timeoutMs`, default 10 s).

For legacy **SAML 2.0** IdPs (ADFS, Shibboleth, or an IdP configured for SAML),
use the companion **`@basaltkit/auth-saml`** package — SP-initiated SSO built on the
vetted `@node-saml/node-saml` XML-DSig library, plugging into the same
`Auth.socialLogin`:

```ts
import { samlPlugin, samlRoutes } from '@basaltkit/auth-saml'

samlPlugin({ providers: [{ name: 'okta', entryPoint, idpCert, issuer, callbackUrl }] })
// routes: GET /auth/saml/:provider/login · POST …/acs · GET …/metadata
```

Every login is **bound to the browser that started it** (login-CSRF protection):
`samlRoutes` sets an HttpOnly `__Host-basalt_saml` cookie at login and sends its
SHA-256 as the `RelayState`, and the ACS refuses a response whose `RelayState`
does not match the cookie posted with it — so an attacker cannot obtain a valid
`SAMLResponse` for their own account and auto-POST it from a victim's browser. The
IdP returns with a cross-site POST, so the cookie is `SameSite=None; Secure`
(`samlRoutes({ bindingCookie: { secure } })`; browsers treat `http://localhost` as
secure). Custom routes use `saml.authorize(name)` → `{ url, binding }` and
`saml.consume(name, body, { binding })`; `bindToBrowser: false` opts out, and
IdP-initiated SSO (below) cannot be bound. Any error node-saml throws (malformed
XML, bad signature, encrypted assertion…) is a `400 AUTH_SAML_RESPONSE_INVALID`,
never a 500.

Assertions must be signed (`wantAssertionsSigned`) **and** bound to a login this
app started: `validateInResponseTo` defaults to `'always'`, so every response must
carry an `InResponseTo` matching an outstanding, not-yet-consumed AuthnRequest.
Unsolicited (IdP-initiated) responses are refused unless you opt in with
`validateInResponseTo: 'ifPresent'`; each consumed assertion id is then also kept
in a single-use `assertionReplayCache`, so a captured `SAMLResponse` cannot be
re-posted before its `NotOnOrAfter`.

**Only strong signature algorithms are accepted.** Every `SignatureMethod` and
`DigestMethod` in the response — the envelope and the nested assertion signature —
must be RSA/ECDSA-SHA256/384/512 over SHA-256/384/512 digests; anything else
(SHA-1 included) or a DOCTYPE is a `400 AUTH_SAML_RESPONSE_INVALID`. Set
`allowSha1: true` on a legacy IdP that cannot sign with SHA-256, or replace the
lists per provider with `signatureAlgorithms` / `digestAlgorithms` (algorithm URIs).

**Each IdP may only assert its own email domains.** In B2B SaaS every customer's
IdP admin controls what their IdP signs, so give each provider an
`allowedEmailDomains` list — an assertion for any other domain is rejected. With
more than one provider this is **required** at boot (`AUTH_SAML_PROVIDER_CONFIG`);
set `allowAnyEmailDomain: true` only on an IdP you fully control. The package also
refuses to boot on `@node-saml/node-saml` < 5.1.0 (signature-bypass CVEs).

**Single logout.** A provider with `logoutUrl` (the IdP's SLO URL),
`logoutCallbackUrl` (this app's `…/auth/saml/:provider/slo`) and `privateKey`
(to sign this app's logout messages) gets two more routes:
- `POST /auth/saml/:provider/logout` ends every session of the signed-in account here, then sends the browser to the IdP with a signed LogoutRequest. A SPA calls it with `fetch`, which cannot follow a 302 to another origin: with `Accept: application/json` (and not `text/html`) it answers `200 { url }` instead, and the page navigates there.
- `GET|POST /auth/saml/:provider/slo` receives the IdP's messages:
  - a **LogoutRequest** (someone signed out at the IdP or in another app) ends every session and refresh token of the account it names, then sends the browser back with the LogoutResponse;
  - the IdP's **LogoutResponse** to our request goes to `samlRoutes({ logoutRedirect })`, or answers 204.

Every logout message must be signed. On the Redirect binding, node-saml on its
own accepts a message without a signature; this package refuses it. The
`allowedEmailDomains` check applies as at login.

```ts
samlPlugin({
  providers: [
    { name: 'acme', /* … */ allowedEmailDomains: ['acme.com'] },
    { name: 'globex', /* … */ allowedEmailDomains: ['globex.com', 'globex.co.uk'] },
  ],
})
```

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `providers` | `SamlProvider[]` | — (required) | IdPs: `name`, `entryPoint`, `idpCert`, `issuer`, `callbackUrl`, optional `emailAttribute` (then the only source — no fallback), `allowedEmailDomains` (required with several IdPs), `allowAnyEmailDomain`, `wantAuthnResponseSigned` (default `true`; `false` for IdPs that sign only the assertion, e.g. AD FS / Entra ID), `acceptedClockSkewMs` (default 0, max 5 min), `signatureAlgorithms` / `digestAlgorithms` (accepted XML-DSig algorithm URIs; default RSA/ECDSA-SHA256/384/512, SHA-256/384/512), `allowSha1` (legacy opt-in) |
| `bindToBrowser` | `boolean` | `true` | Bind each SP-initiated login to the browser that started it (login CSRF) |
| `validateInResponseTo` | `'never' \| 'ifPresent' \| 'always'` | `'always'` | Replay protection — bind the response to an AuthnRequest this SP issued; `'ifPresent'` opts in to IdP-initiated SSO |
| `cacheProvider` | `SamlCacheProvider` | node-saml's in-process cache | Where outstanding AuthnRequest ids live — **required on multi-replica deployments** |
| `assertionReplayCache` | `SamlAssertionReplayCache` | in-process | Single-use store for consumed assertion ids (`consume(key, ttlMs) → boolean`) — share it across replicas if you opt in to IdP-initiated SSO |
| `createClient` | `(provider) => SamlClient` | node-saml | Factory for the underlying client (tests) |
| `host` | `string` | — | Host used when building the AuthnRequest |

::: warning Multi-replica SAML needs a shared `cacheProvider`
The request ids default to an **in-process** cache. Across several replicas
without sticky sessions, a login started on one replica and returning to another
fails with `AUTH_SAML_RESPONSE_INVALID`. Pass a shared `cacheProvider` (Redis,
your database). Opting out with `validateInResponseTo: 'never'` leaves only the
per-replica `assertionReplayCache` as replay protection — pass a shared one.
:::

### SSO configured per tenant {#sso-per-tenant}

In B2B SaaS each customer brings its own IdP: Acme's Entra ID, Globex's Okta.
Give `providers` as a function and it is called for the current request's
tenant (`ctx()` is available), then cached for `providersTtlMs` (default 60 s):

```ts
oauthPlugin({
  secret: env.APP_SECRET,
  providers: async ({ tenantId }) => {
    const sso = tenantId ? await db.ssoSettings.findUnique({ where: { tenantId } }) : null
    return sso ? [oidcProvider({ ...sso.oidc, clientSecret: decrypt(sso.secret), allowedEmailDomains: sso.domains })] : []
  },
})

samlPlugin({
  providers: async ({ tenantId }) => (tenantId ? await samlProvidersFor(tenantId) : []),
})
```

- Each login's `state` is bound to the tenant it started on: a login started on
  one tenant cannot be finished on another, even for a provider with the same
  name. Consumed states, SAML request ids and consumed assertions are shared by
  every tenant's instance, so a rebuilt one still refuses a replay.
- After a tenant changes its SSO settings, call
  `container.get(OAUTH_SERVICES).invalidate(tenantId)` (or `SAML_SERVICES`).
  Your own code reaches the service with `await container.get(OAUTH_SERVICES).current()`;
  `OAUTH` / `SAML_SSO` exist only for a fixed list.
- Store discovery, do not repeat it: `discoverOidcConfig({ issuer, clientId, clientSecret })`
  returns the checked endpoints and issuer — save them with the tenant's
  settings and build the provider with `oidcProvider(stored)`. Add
  `issuers: [...]` for an IdP that signs with more than one `iss` (an Entra ID
  tenant's v1 and v2 tokens). To check an issuer before the customer has
  created the client, `discoverOidcEndpoints({ issuer })` returns only the
  endpoints and issuer.
- MFA per firm: `mfa: 'provider'` on a provider (`oidcProvider({ …, mfa: 'provider' })`,
  `SamlProvider.mfa`) counts that IdP's own second factor as the session's
  (`amr: ['fed', 'mfa']`), over the plugin's `mfa`; `'skip'` stops asking for a
  code without that. See [MFA after an SSO login](#sso-mfa).
- The cache is keyed by tenant. `providersKey: () => …` adds more of the request
  — the host, for a firm served on its own domain (its own ACS and entity id),
  or the version of its settings. `invalidate(tenantId)` drops every variant.
- Pin each SAML IdP: `idpIssuer` (its entity id) refuses a response issued by
  anyone else, and `audience` (default: your SP `issuer`) the assertion's
  `AudienceRestriction`. `samlSpMetadata({ issuer, callbackUrl })` writes the SP
  metadata before the customer's IdP — and its certificate — exist.
- Keep `allowedEmailDomains` on every customer IdP: per tenant or not, it is what
  stops one customer's IdP from asserting another customer's addresses.

### MFA after an SSO login {#sso-mfa}

An OAuth callback or a SAML ACS cannot ask for a code, and the provider's answer
cannot be replayed. When the account has MFA, the login answers
`401 AUTH_MFA_REQUIRED` with `details.challenge` — a single-use ticket valid for
five minutes. Set `mfaRedirect` and the browser is sent there instead, with the
ticket in the fragment:

```ts
oauthRoutes({ callbackBaseUrl, successRedirect: 'https://app.example/sso/done', mfaRedirect: 'https://app.example/sso/code' })
samlRoutes({ successRedirect: 'https://app.example/sso/done', mfaRedirect: 'https://app.example/sso/code' })
```

The page reads `#mfa_challenge=…`, asks for the code and posts both to
`POST /auth/login/mfa` (part of `authRoutes()`): `{ challenge, code }` →
`{ user, accessToken, refreshToken }`, with a session like `POST /auth/login`.
A wrong code keeps the ticket for another try (throttled like a password); a
right one spends it. In code: `auth.completeMfaChallenge(challenge, code)`.

An IdP that enforces its own second factor can take its place per provider:
`mfa: 'provider'` on a `SamlProvider` (and on `oauthPlugin`, for all its
providers) asks for no code and makes the session two-factor
(`amr: ['fed', 'mfa']`); `mfa: 'skip'` asks for no code and leaves it `['fed']`.

### Tenants on their own domains, and no tokens in a URL {#sso-domains-handoff}

A firm that signs in on its own domain (`escritorio-a.ao`) needs the callback on
that domain. Pass `callbackBaseUrl` as a function of the request's host and
resolved tenant. It returns the base for this request, after checking that the
host is one of that tenant's domains, or `undefined` to refuse with
`400 AUTH_CALLBACK_HOST_REFUSED`. Both legs of the login resolve it the same
way, so the `redirect_uri` matches. Register each domain's callback with the
provider. For SAML, the ACS is the provider's own `callbackUrl`, which a
per-tenant `providers({ tenantId })` can already set per domain.

`successRedirect` and `mfaRedirect` may be paths (`/sso/done`). A path stays on
the host the login came back to, so one configuration serves every domain.

`delivery: 'code'` keeps the tokens out of every URL. The browser lands on
`successRedirect` with `#login_code=…`: a single-use code that lives 60 seconds
and is bound to that browser by an HttpOnly cookie. The page posts it to
`POST /auth/login/redeem` (part of `authRoutes()`) and gets
`{ user, accessToken, refreshToken }` and a session, like `POST /auth/login`. A
code read from a log or a Referer is useless in another browser, and a second
redeem is `400 AUTH_TOKEN_INVALID`.

```ts
const domains = await tenantDomains() // your data: host → https://host, per tenant
oauthRoutes({
  callbackBaseUrl: ({ host, tenantId }) => (host && domains.of(tenantId)?.has(host) ? `https://${host}` : undefined),
  successRedirect: '/sso/done',
  mfaRedirect: '/sso/code',
  delivery: 'code',
})
samlRoutes({ successRedirect: '/sso/done', mfaRedirect: '/sso/code', delivery: 'code' })
```

### When an SSO login fails {#sso-errors}

The callback and the ACS are pages the browser is on, so a JSON error leaves the
person on a blank page. With `errorRedirect` a failure they can act on — a 4xx: an
expired or replayed state, a refused assertion, an account or domain that is not
allowed, the person cancelling at the provider — sends the browser back to the app
with the code in the fragment:

```ts
oauthRoutes({ callbackBaseUrl, successRedirect: '/sso/done', errorRedirect: '/sso/erro' })
// → /sso/erro#error=AUTH_OAUTH_STATE_INVALID
samlRoutes({ successRedirect: '/sso/done', errorRedirect: '/#/sso' })
// a hash router keeps its route: /#/sso?error=AUTH_SAML_RESPONSE_INVALID
```

A path stays on the host the login came back to. A server-side failure (a 5xx, such
as the provider's token endpoint failing) still answers JSON, so it is logged.

When the provider sends the browser back with `?error=…` instead of a code (RFC 6749
§4.1.2.1 — `access_denied` when the person cancels), the OAuth callback checks the
`state` exactly as for a code (signed, this provider, this tenant, bound to this
browser, unexpired), spends it, and fails with `401 AUTH_OAUTH_DENIED` and
`details.error` (the provider's code, never its free text). With `errorRedirect` it
becomes `#error=AUTH_OAUTH_DENIED&provider_error=access_denied`. A forged or replayed
error callback is `AUTH_OAUTH_STATE_INVALID`; a callback with neither a code nor an
error is `400 AUTH_OAUTH_CALLBACK_INVALID`.

`onFailure` sees each of those 4xx failures in the request's context, before the
redirect — to record it in the app's own trail, and to name it in the app's own
terms. A returned string is the code the browser gets instead of the `AUTH_*`
(letters, digits, `_ . : -`, at most 64); nothing returned keeps the package's code.
It receives the error (its class says what went wrong) and
`{ request, provider, tenantId }`:

```ts
const onFailure: FederatedFailureHook = async (err, { provider, tenantId }) => {
  await trail.record('sso:login_refused', { provider, tenantId, reason: err.code })
  if (err instanceof OAuthDeniedError) return 'SSO_CANCELLED'
  if (err instanceof OAuthStateInvalidError) return 'SSO_EXPIRED'
}
oauthRoutes({ callbackBaseUrl, errorRedirect: '/#/sso', onFailure })
samlRoutes({ errorRedirect: '/#/sso', onFailure })
```

Without `errorRedirect` the hook still runs and the JSON error is unchanged. A 5xx
never reaches it. A hook that throws, or returns something that is not a code, is
logged (`console.error`, with the provider and tenant) and the failure is answered
as if there were no hook, with the package's code: the browser came from the
provider, and a bug in the app's trail must not leave the person on a JSON page.

## Password reset (end-to-end)

The module never sends email — it emits a hook carrying a single-use token
(valid 1 hour by default) for **your** app to email. Wire the hook once at
startup, then expose the two routes:

```ts
// 1. At startup: turn the hook into an email
app.hooks.on('auth:password_reset_requested', async ({ user, token }) => {
  await mailer.send(user.email, `https://app.example.com/reset?token=${token}`)
})
```

```bash
# 2. User asks to reset — always answers 200 (no account enumeration)
curl -X POST http://localhost:3000/auth/password/forgot \
  -H 'content-type: application/json' -d '{"email":"ada@example.com"}'

# 3. User follows the emailed link and submits the new password
curl -X POST http://localhost:3000/auth/password/reset \
  -H 'content-type: application/json' \
  -d '{"token":"<token-from-email>","password":"a-new-strong-password"}'
```

In code the same steps are `auth.requestPasswordReset(email)` (returns
`{ user, token }` or `null` when no account matches) and
`auth.resetPassword(token, newPassword)`. Completing a reset **logs the user out
everywhere** — all sessions and refresh tokens are revoked. Email verification
works identically: hook `auth:verify_requested`, routes `POST /auth/verify/request`
and `POST /auth/verify` (token valid 24h).

### Setting a password as an administrator {#set-password}

`auth.setPassword(userId, password)` sets another account's password, from an
admin route the app guards itself (`meta.can`). The password must pass the policy
(default at least 8 characters; pass the same `policy` you give
`authRoutes({ password })`), or the call throws `PasswordPolicyError`
(`400 AUTH_PASSWORD_POLICY`, the reasons in `details.issues`). Like a reset, it
revokes every session, refresh token and (with a `TokenVersionStore`) access token
of the account; `{ revokeSessions: false }` keeps them. It emits
`auth:password_set`.

```ts
route({
  method: 'POST', url: '/admin/users/:id/password',
  meta: { auth: true, can: 'users:manage' },
  body: z.object({ password: z.string() }),
  handler: async ({ params, body }) => auth().setPassword(params.id, body.password, { policy: { minLength: 12 } }),
})
```

### Upgrading password hashes {#rehash}

A hasher may say a stored hash is outdated: `ScryptPasswordHasher.needsRehash(hash)`
is `true` for a hash made with other scrypt parameters or by another algorithm.
When a login's password checks out and the hash is outdated, `Auth` hashes the
password again and stores it (`users.update`), then emits
`auth:password_rehashed`. A failing write never fails the login.

Hashes from a previous stack verify through `legacyVerifiers`. Basalt ships no
bcrypt; pass the compare function of the library you already have:

```ts
import bcrypt from 'bcryptjs'
import { authPlugin, bcryptVerifier } from '@basaltkit/auth'

authPlugin({ users, secret, legacyVerifiers: [bcryptVerifier(bcrypt.compare)] })
```

A verifier is consulted only when the main hasher refuses a hash and the verifier
recognizes it (`$2a$`, `$2b$`, `$2y$` for bcrypt). Each such login moves the
account to the main hasher, so the legacy hashes disappear as people sign in.

## API keys

`apiKeysPlugin()` authenticates `mk_live_…` keys (via `Authorization: Bearer` or
`x-api-key`) and enforces `meta.scopes` on routes. Keys are created by a
logged-in user through `apiKeyRoutes()` and stored only as a SHA-256 hash plus a
short display prefix — the plaintext is shown exactly once. Keys may optionally
expire; expired keys are rejected by the server and omitted from listings
(unless asked for). A key can be [rotated](#apikeys-rotation), act as a
[service](#apikeys-service) instead of a user, and be restricted to an
[IP allowlist](#apikeys-allowlist).

The plugin's guard enforces three boundaries on every key-authenticated request
(`403` in each case, with an `auth:apikey_rejected` and an `auth:apikey_refused`
event):

- **Tenant binding.** A key created inside a tenant works only when the request
  resolves that same tenant — never in another one chosen through `x-tenant-id`,
  a subdomain or the Host, and never on a request without a tenant
  (`AUTH_APIKEY_TENANT_MISMATCH`). A key issued without a tenant (a machine key)
  is refused on tenant-scoped requests unless you pass `allowTenantlessKeys: true`.
- **Scopes are an upper bound.** A key without `*` only reaches routes that
  declare `meta.scopes` it holds; on a route gated by `meta.auth`, `can`,
  `teamRole` or `audience` without `meta.scopes` it is refused
  (`AUTH_SCOPE_REQUIRED`), even though `users` lets it set `ctx().user`. A `*` key
  acts as its owner. `allowNarrowKeysOnUnscopedRoutes: true` restores the old,
  looser behaviour.
- **Session-only routes.** A route with `meta.apiKey: false` refuses every key
  (`AUTH_APIKEY_NOT_ALLOWED`). `apiKeyRoutes()` and `mfaRoutes()` declare it, so
  a key can never mint, list, change, rotate or revoke keys, or change MFA.
- **Listings follow the same rules.** The plugin registers a side-effect-free
  visibility check, so the [MCP `tools/list`](/guide/mcp#what-tools-list-shows)
  hides `meta.scopes` tools the key does not cover and `meta.apiKey: false` tools
  from key holders, and identity-gated routes without `meta.scopes` from narrow
  keys — without emitting `auth:apikey_rejected`.

```ts
import { authPlugin, apiKeysPlugin, apiKeyRoutes, authRoutes, MemoryUserSource } from '@basaltkit/auth'

const users = new MemoryUserSource()
const app = await createApp({
  plugins: [
    authPlugin({ users, secret: process.env.AUTH_SECRET! }),
    apiKeysPlugin({ users }), // pass `users` so a key with userId also sets ctx().user
    fastifyPlugin({
      routes: [
        ...authRoutes(),
        ...apiKeyRoutes(), // POST/GET /apikeys, PATCH/DELETE /apikeys/:id, POST /apikeys/:id/rotate (login session only)
        route({
          method: 'GET',
          url: '/reports',
          meta: { scopes: ['reports:read'] }, // needs a key with this scope (or `*`)
          async handler() {
            const key = ctx().apiKey // { id, scopes, tenantId?, userId?, serviceId? }
            return { ok: true, keyId: key?.id }
          },
        }),
      ],
    }),
  ],
}).boot()
```

Issue a key in code with the `ApiKeys` service (the plaintext appears only here):

```ts
import { API_KEYS } from '@basaltkit/auth'
const apiKeys = app.container.get(API_KEYS)
const { record, key } = await apiKeys.issue({ name: 'CI pipeline', scopes: ['reports:read'] })
// key = 'mk_live_…' → show once, never store; record has prefix/scopes but no hash

await apiKeys.issue({
  name: 'Temporary deploy',
  scopes: ['deploy'],
  expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
})
```

`scopes` is required (since `@basaltkit/auth` 5.2, #581), in code and in the
body of `POST /apikeys`: a key without it used to get `['*']`, every permission
its owner has. Write `scopes: ['*']` when that is what the key is for. An empty
array is a valid choice, a key that reaches only routes that ask for no scope.

::: warning Register both plugins
A bearer prefixed with `mk_` is ignored by `authPlugin` and handled by
`apiKeysPlugin`. If keys "don't work", you're likely missing `apiKeysPlugin()`.
:::

### Keys for machine clients {#apikeys-machine-clients}

A presented key that does not verify (unknown, revoked, expired, malformed) is
ignored by default: the request continues as anonymous and the route's own
guards answer — `401 AUTH_REQUIRED` on a `meta.auth` route, `403
AUTH_SCOPE_REQUIRED` on a `meta.scopes` one, or the public response. A machine
client then cannot tell "my key is dead" from "I lack a scope". Opt in to a
clear refusal:

```ts
apiKeysPlugin({ users, rejectInvalid: true })
// dead key → 401 { error: { code: 'AUTH_APIKEY_INVALID', … } }
//            WWW-Authenticate: Bearer error="invalid_token"
```

The refusal happens before any guard, identically on fastify, express and hono.
A request with no key at all is unaffected.

`verify()` records `lastUsedAt`, but at most once per `touchEveryMs` per key
(default 60 s), so a client polling every second costs one store write a minute
instead of one per request. `lastUsedAt` is accurate to within that window;
`touchEveryMs: 0` writes on every request.

Every refusal emits `auth:apikey_rejected`. For an invalid key the payload
carries the presented key's display `prefix` (`mk_live_` plus six characters,
what listings show — never the secret) and the client `ip`, so you can alert or
throttle per caller. Because any anonymous client can trigger it, this hook is
**not** recorded by `auditPlugin`'s defaults. A refusal of a key that verified
(`ip_not_allowed`, `tenant_mismatch`, `not_allowed`, `scope`) is also emitted as
`auth:apikey_refused`, which **is** audited by default — see
[which hooks are audited](/guide/persistence#which-hooks-are-audited).

**A public API, end to end.** Machine clients often sit behind one address (an
ERP, an integration platform), so a per-IP limit is the wrong ceiling for them.
Give the API's paths their own edge budget, then budget each key and each
customer on the routes:

```ts
import { securityPlugin, type RouteRateLimits } from '@basaltkit/http'

securityPlugin({
  rateLimit: {
    limit: 300, windowMs: 60_000,                                  // the rest of the app
    prefixes: [{ prefix: '/v1', limit: 3_000, windowMs: 60_000 }], // per IP, before any key lookup
  },
})
apiKeysPlugin({ users, rejectInvalid: true })

const v1Budget = [
  { limit: 10, windowMs: 1_000, key: 'apiKey' },                                          // burst, per key
  { limit: 50_000, windowMs: 86_400_000, key: 'tenant', bucket: 'v1-daily' },             // quota, per customer
] satisfies RouteRateLimits

route({ method: 'GET', url: '/v1/orders', meta: { scopes: ['orders:read'], rateLimit: v1Budget }, /* … */ })
```

The prefix keeps a per-IP budget in front of `verify()`, so a flood of made-up
keys is still limited; `'apiKey'` uses only keys that verified; the daily quota
is per tenant because a per-key quota multiplies with every key a customer
mints. See [rate limiting](/guide/security#rate-limiting) for the ordering and
header rules. The OpenAPI document advertises these routes with an `apiKeyAuth`
scheme and `x-required-scopes` — pass `openapiPlugin({ apiKey: { header } })` if
you changed the key header ([OpenAPI security schemes](/guide/openapi#security-schemes-sessions-and-api-keys)).

### Rotating a key {#apikeys-rotation}

`rotate()` replaces a key's secret and keeps its id, so its owner, scopes,
`serviceId` and audit trail stay the same. The new plaintext is returned once:

```ts
const { record, key } = await apiKeys.rotate(id)                          // old secret dies now
const next = await apiKeys.rotate(id, { graceMs: 24 * 60 * 60 * 1000 })   // old secret works one more day
```

- **`graceMs` defaults to 0**, so the answer to a leaked key is a plain
  `rotate()`. A grace window gives a fleet time to pick up the new secret. It is
  capped at `MAX_API_KEY_ROTATION_GRACE_MS` (30 days, the same cap as
  [webhook secret rotation](/guide/webhooks)) and never outlives the key's own
  `expiresAt` or a revocation.
- **At most two secrets are live.** Rotating again during a grace window drops
  the oldest secret at once.
- **Compare-and-set.** Two concurrent rotations cannot both return a key: the
  loser gets `409 AUTH_APIKEY_CONFLICT` (re-read the key and retry).
- A revoked or expired key cannot be rotated back to life
  (`404 AUTH_APIKEY_NOT_FOUND`): issue a new one.

Over HTTP, `POST /apikeys/:id/rotate` with an optional `{ "graceMs": 3600000 }`
answers `201` with the key info plus the new `key`. The event is
`auth:apikey_rotated` (with `graceUntil` when a window was given), which
`auditPlugin`'s defaults record.

### API keys and idempotency {#apikeys-idempotency}

Two consequences of how [`idempotencyPlugin`](/guide/security#idempotent-mutations-—-idempotencyplugin)
scopes a key, worth knowing before you rotate:

- **The scope is the raw credential, not the key's id.** A replay is found by
  the exact bytes of the credential headers (`authorization`, `x-api-key`,
  `cookie`, `x-session-id`). A client that retries a `POST` after its key was
  rotated — or that switches carrier, from `x-api-key: mk_…` to
  `Authorization: Bearer mk_…` — presents different bytes, finds no record, and
  **the operation runs again**. Never a replay to the wrong caller; a possible
  duplicate. Finish (or abandon) in-flight retries before switching a client to
  the new secret, and keep each client on one carrier.
- **The new plaintext is stored for the idempotency window.** When the client
  sends `Idempotency-Key`, the `201` of `POST /apikeys` and of
  `POST /apikeys/:id/rotate` — whose body carries the plaintext `key` — is
  recorded in the idempotency store for its `ttlMs` (24 h by default), so a
  retry by the same session gets the same key back. In `MemoryIdempotencyStore`
  that is process memory; in `RedisIdempotencyStore` it is Redis. Treat that
  store as secret material (private network, auth, no persistence you do not
  need), or have the dashboard that mints keys send no `Idempotency-Key`. A
  replay goes only to the same session in the same tenant, and since
  `@basaltkit/http` 3 only after the guards, so a revoked session gets `401`,
  not the key.

### Expiry and expired keys {#apikeys-expiry}

`update()` changes `name`, `scopes`, `expiresAt`, `allowedIps` and `meta` in a
single store write, after validating all of it; `null` clears a field.
`setExpiry(id, expiresAt | null)` is the shorthand for expiry:

```ts
await apiKeys.setExpiry(id, Date.now() + 90 * 24 * 60 * 60 * 1000) // a future integer (ms)
await apiKeys.setExpiry(id, null)                                    // never expires
await apiKeys.update(id, { name: 'CI (prod)', scopes: ['reports:read'] })
```

**An expired key is dead**, like a revoked one: `rotate`, `update` and
`setExpiry` all answer `404 AUTH_APIKEY_NOT_FOUND`, so nobody can renew a key
past its expiry policy. Issue a new one instead. A past or non-integer
`expiresAt` is `400 AUTH_APIKEY_EXPIRATION_INVALID`; to kill a key now, revoke it.

`list()` omits expired keys unless you ask for them with
`apiKeys.list({ userId, includeExpired: true })` or
`GET /apikeys?includeExpired=true`, so a UI can show "expired yesterday".
Revoked keys are never listed. `list()` re-applies the `tenantId` / `userId` /
`serviceId` filter itself, so a custom store that ignores one never widens the
result. Over HTTP, `PATCH /apikeys/:id` takes
`{ name?, scopes?, expiresAt?: number | null, allowedIps?: string[] | null, meta?: object | null }`
and emits `auth:apikey_updated` with the changed field **names** (never their values).

### Service keys {#apikeys-service}

A key acts either as a user (`userId`) or as a non-human service
(`serviceId`), never both (`400 AUTH_APIKEY_INPUT_INVALID`). The `serviceId` is
your own opaque id (1–128 printable characters, no spaces) and is immutable:

```ts
const { key } = await apiKeys.issue({
  name: 'ERP sync',
  serviceId: 'erp-sync',
  tenantId: tenant.id,
  scopes: ['invoices:read'],
})

route({
  method: 'GET',
  url: '/invoices',
  meta: { scopes: ['invoices:read'] },
  async handler() {
    ctx().apiKey?.serviceId // 'erp-sync'; ctx().user is never set for a service key
  },
})
```

A service key is authorized by its **scopes and tenant binding only**. It never
sets `ctx().user`, so routes gated by `meta.auth` or `meta.can` refuse it (they
fail closed); give service routes a `meta.scopes`. Its id survives rotation,
and `list({ serviceId })` finds the keys of one service. `apiKeyRoutes()` never
creates or manages service keys (they have no user, so they are outside every
caller's scope): mint them with `ApiKeys` behind your own permission check.

By default the audit trail records no actor for a service key. To attribute
one, give `auditPlugin` an [`actor` resolver](/guide/persistence#attributing-non-human-callers)
that returns your own id format:

```ts
auditPlugin({
  store,
  actor: (c) => c?.user?.id ?? (c?.apiKey?.serviceId ? `svc:${c.apiKey.serviceId}` : undefined),
})
```

### IP allowlist and metadata {#apikeys-allowlist}

`allowedIps` restricts where a key works: IPv4/IPv6 addresses or CIDR
networks, at most 32 (`API_KEY_ALLOWED_IPS_MAX`). Absent or empty means any
address.

```ts
await apiKeys.issue({ name: 'Office', scopes: ['*'], allowedIps: ['203.0.113.0/24', '2001:db8::/64'] })
await apiKeys.update(id, { allowedIps: null }) // lift the restriction
```

- Entries are validated and canonicalised at issue and update. IPv6 is
  lower-cased and `::ffff:a.b.c.d` becomes IPv4. A CIDR that is not a network
  address (`10.0.0.5/8`, usually a typo) or that carries a zone id is refused
  (`400 AUTH_APIKEY_INPUT_INVALID`).
- The request IP is normalised the same way (brackets and `%zone` stripped,
  IPv4-mapped to IPv4), so Express's `::ffff:127.0.0.1` and Fastify's
  `127.0.0.1` both match `127.0.0.0/8`.
- A genuine key used from an address outside its list is **always** refused
  with `403 AUTH_APIKEY_IP_NOT_ALLOWED`, whatever `rejectInvalid` says, and
  emits `auth:apikey_rejected` and `auth:apikey_refused` with
  `reason: 'ip_not_allowed'`. Nothing is set
  on `ctx()` and `lastUsedAt` is not touched.
- **Fail closed:** a key with an allowlist is refused on a request without a
  resolvable IP. The allowlist sees the IP your adapter resolved. Behind a
  proxy, configure the [trusted proxy](/guide/adapters#trust-proxy) (the adapters'
  `trustProxy`, `'loopback'` by default; Hono `getClientIp` on an edge runtime),
  or every request appears to come from the proxy. On a Hono runtime that exposes no socket address and has no
  `getClientIp` (some edge runtimes), allowlisted keys are refused even though
  they work on Node.

`meta` is flat app metadata, such as who asked for the key, a ticket or a
service account label. It holds at most 20 entries (`API_KEY_META_LIMITS`), with
keys of `A-Z a-z 0-9 _ . -` up to 40 characters (never `__proto__`,
`constructor` or `prototype`) and string values up to 500 characters. It is
returned in listings, and it is never used for authorization nor copied into hooks.

### Writing your own `ApiKeyStore` {#apikeys-custom-store}

The memory store, `auth-sqlite` and `auth-prisma` implement everything above.
A custom `ApiKeyStore` keeps working unchanged; the lifecycle calls (`rotate`,
`update`, `setExpiry`, and the `PATCH` and rotate routes) then answer
`501 AUTH_APIKEY_STORE_UNSUPPORTED`. To support them, implement the optional
`update(id, patch, { ifHash? })`:

- apply the patch atomically, and only to a **non-revoked** record (`null`
  clears a field; ignore identity fields);
- when `ifHash` is given, apply it only if the record's current `hash` still
  equals it;
- return the updated record, or `null` when nothing matched.

Implementing `update` also commits the store to rotation grace: `findByHash`
must return the record whose `previousHash` matches, too. `ApiKeys` re-checks
the grace window, revocation, expiry and the list filters itself, so a store is
never trusted with them.

## Brute-force lockout

Active by default: 5 failed attempts per email within 15 minutes → `AccountLockedError`
(429 `AUTH_LOCKED`); a successful login clears the counter. Each attempt is
*reserved* before the password (or MFA code) is verified, so a burst of parallel
requests cannot run more guesses than the budget. The throttle keeps SHA-256
digests of the identifiers, never the raw email, and at most `maxEntries`
(100 000) of them.

**Per tenant.** When the request has a tenant (`ctx().tenant`), the account key
is the tenant plus the email. With a schema or database per tenant the same
address is a different account in each tenant, so failures against
`bob@x.test` in one tenant never lock `bob@x.test` out of another. The central
plane, with no tenant, keeps the bare email. The per-IP budget stays global.

**`AUTH_MFA_REQUIRED` is counted too.** On an MFA account that answer only comes
back for the *right* password, so it is a password oracle — the same one every
two-step MFA login has. It therefore spends the per-account and per-IP budgets
exactly like a wrong password, and cannot be used for unthrottled guessing. The
legitimate flow is unaffected: signing in with the code clears the account
counter; the first step's IP slot simply expires with the window.

Tune or disable it:

```ts
import { authPlugin, LoginThrottle } from '@basaltkit/auth'

authPlugin({
  users,
  secret: process.env.AUTH_SECRET!,
  loginThrottle: new LoginThrottle({ maxAttempts: 3, windowMs: 10 * 60_000 }),
  // loginThrottle: false // disables it — not recommended (use in tests)
})
```

### Reading and clearing a lockout {#unlock-login}

A support or platform console reads and clears locks through `auth`, never by
building the throttle key itself:

```ts
const lock = await auth.loginLockout('bob@x.test')
// { locked: true, attempts: 5, retryAfterMs: 412_000 }
await auth.unlockLogin('bob@x.test') // emits auth:login_unlocked
```

- **App without tenancy:** call them as above. The key is the email; there is
  nothing else to pass.
- **With tenancy:** inside a tenant's request they act on that tenant's account,
  as login does. A console in the central plane names the tenant —
  `{ tenantId: 'acme' }` — or passes `{ tenantId: null }` for a central account.

`loginThrottleKey(email, { tenantId? })` returns the same key, for code that
drives a `LoginThrottle` directly. Since 5.14 (BK-004) the key carries the
tenant, so calling `throttle.reset(email)` or `throttle.assertAllowed(email)`
with the bare email misses a tenant's lock; use these instead.

### Across replicas: a shared `ThrottleStore` {#across-replicas-a-shared-throttlestore}

The counters live in memory per process by default, so N replicas grant N
budgets and a lockout on one is invisible to the others. Pass a shared
`throttleStore` — `RedisThrottleStore` takes any ioredis-compatible client
(only `eval` and `del`; no Redis dependency) and counts each attempt in one
atomic script, so a burst spread over every replica still runs at most
`maxAttempts` checks:

```ts
import Redis from 'ioredis'
import { authPlugin, RedisThrottleStore } from '@basaltkit/auth'

authPlugin({ users, secret, throttleStore: new RedisThrottleStore(new Redis(process.env.REDIS_URL!)) })
```

It backs the login (and MFA-code), per-IP and email-request throttles, each in
its own namespace (`basalt:throttle:login:…`, `login-ip`, `email-request`); keys
are SHA-256 digests. A throttle you pass explicitly takes its own
`new LoginThrottle({ store })`. Implement `ThrottleStore` (`hit` / `peek` /
`release` / `reset`, `hit` atomic) for another backend.

## Options reference

`authPlugin(options)` — every option of the `Auth` service except `hooks`, which
the plugin supplies:

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `users` | `UserSource` | — (required) | Where accounts live. `MemoryUserSource` in dev; `auth-sqlite`/`auth-prisma`, or your own four methods over your tables. The optional fifth, `findByIds`, adds batched contact lookups |
| `secret` | `string` | — (required) | HS256 signing key for access tokens. Rejected empty, and rejected under 32 chars unless `NODE_ENV` is explicitly `development`/`test` — unset counts as production (`AUTH_WEAK_SECRET`) |
| `hasher` | `PasswordHasher` | `new ScryptPasswordHasher()` | Password hashing. Swap for an argon2id implementation without touching call sites. A login re-hashes a password whose hash `needsRehash()` says is outdated ([details](#rehash)) |
| `legacyVerifiers` | `PasswordVerifier[]` | `[]` | Verify hashes from a previous scheme (`bcryptVerifier(bcrypt.compare)`); such a login moves the account to `hasher` ([details](#rehash)) |
| `sessions` | `SessionStore` | in-memory | Cookie/`x-session-id` sessions — swap for durability |
| `refreshTokens` | `RefreshTokenStore` | in-memory | Refresh-token families; in-memory means every redeploy logs everyone out |
| `tokens` | `AuthTokenStore` | in-memory | Email-verification and password-reset tokens |
| `mfa` | `MfaStore` | in-memory | TOTP enrollment state and recovery codes |
| `accessTtl` | `DurationInput` | `'15m'` | Access-token lifetime. Short by design — the refresh token is what carries the session |
| `refreshTtl` | `DurationInput` | `'30d'` | Refresh-token lifetime — effectively "how long until a user must log in again" |
| `sessionProfiles` | `Record<string, { accessTtl?, refreshTtl? }>` | — | Named lifetimes a password login can pick (`login(..., { profile })`, `authRoutes({ sessionProfile })`); kept across refreshes. See [Session profiles](#session-profiles) |
| `sessionTtl` | `DurationInput` | `'30d'` | Server-side session lifetime (absolute) |
| `sessionIdleTtl` | `DurationInput` | — (no idle timeout) | Refuse and delete a session unused for longer; needs a store with `touch` ([details](#session-hardening)) |
| `sessionCookie` | `SessionCookieOptions` | default `basalt_session`, `HttpOnly`, `SameSite=Lax`, `Path=/` | Browser session cookie attributes; `Secure` defaults on unless `NODE_ENV` is explicitly `development`/`test`. A `__Host-`/`__Secure-` name implies `Secure` (and `Path=/` for `__Host-`); a contradicting `secure: false` or `__Host-` path refuses the boot (`AUTH_SESSION_COOKIE_INVALID`) |
| `verificationTtl` | `DurationInput` | `'24h'` | Email-verification link lifetime |
| `resetTtl` | `DurationInput` | `'1h'` | Password-reset link lifetime; keep it short |
| `loginThrottle` | `LoginThrottle \| false` | `new LoginThrottle()` (5 per 15m, per email, per tenant) | Brute-force lockout per account (the email, scoped by the request's tenant). `false` disables it — tests only |
| `emailRequestThrottle` | `LoginThrottle \| false` | 3 per 15m, per account and purpose | Caps reset/verification emails; over budget a request is silently dropped and the live link stays valid |
| `throttleStore` | `ThrottleStore` | in-memory, per process | Where the **default** throttles keep their counters — `RedisThrottleStore` for one budget across replicas. See [Across replicas](#across-replicas-a-shared-throttlestore) |
| `requireMfa` (plugin) | `boolean \| (user, context) => boolean \| Promise<boolean>` | — (off) | Require a sign-in with MFA on every authenticated route except `meta.mfa: false` ones — see [Requiring MFA by policy](#requiring-mfa-by-policy) |
| `csrf` (plugin) | `{ trustedOrigins?: string[] } \| false` | on | Cookie-session CSRF check on unsafe methods — see [Cookie sessions and CSRF](#cookie-sessions-and-csrf) |
| `verifyClaims` (plugin) | `(claims, context) => boolean \| Promise<boolean>` | — (none) | Checks a bearer token's claims before the user lookup; `false` → `401 AUTH_TOKEN_CLAIMS_REJECTED`. `tenantBoundTokens()` supplies it with `tokenClaims` — see [Binding tokens to the tenant](#tenant-bound-tokens) |
| `ipLoginThrottle` | `LoginThrottle \| false` | `new LoginThrottle({ maxAttempts: 50, windowMs: 900_000 })` | Per-IP budget that catches password *spraying* (one attempt across many accounts), which a per-email counter misses. Only applies when the caller passes the client ip — `authRoutes()` does |
| `enumerationSafeRegister` | `boolean` | `true` | Keeps `POST /auth/register` from revealing that an email already has an account. `false` restores `409 AUTH_EMAIL_TAKEN` |
| `registerPolicy` | `({ email, tenantId? }) => boolean \| Promise<boolean>` | — (open) | Who may create a **new** account through `POST /auth/register` and a first social / SSO login. See [Registration policy](#registration-policy) |
| `register` (`authRoutes`) | `'open' \| 'closed' \| RegisterPolicy` | `registerPolicy` above | Per-route override for `POST /auth/register` |
| `tokenVersions` | `TokenVersionStore` | — (off) | Opt-in access-token **revocation**: tokens carry a `tv` claim that `resetPassword`/`revokeAllTokens` bump, killing outstanding tokens before their TTL. Costs one store read per authenticated request |
| `accountLinks` | `AccountLinkStore` | in-memory | OAuth/OIDC account links (provider + subject → account) — durable in production, or links are forgotten on restart |
| `mfaEncryption` | `{ keys: SecretBoxKey[]; legacy?: { v1Keys?, plaintext? } }` | — (plaintext) | Encrypts TOTP secrets at rest (AES-256-GCM, HKDF keys with ids, bound to the user); non-envelope values are refused unless `legacy` opts in. See [Encrypting TOTP secrets at rest](#mfa-encryption) |
| `mfaEncryptionKey` | `string \| Buffer` | — (plaintext) | Shorthand for `mfaEncryption: { keys: [{ id: 'default', key }] }` (≥ 32 bytes). Does not read the old `v1:` envelopes — migrate with `mfaEncryption.legacy` |
| `mfaIssuer` | `string` | `'Basalt'` | Issuer name shown in the authenticator app |
| `tokenClaims` | `(user, { reason, amr?, request? }) => Record<string, unknown> \| Promise<…>` | — (none) | Extra claims on every access token (login, MFA, social, each refresh — re-derived). Reserved names → `AUTH_TOKEN_CLAIM_RESERVED`. See [Custom token claims](#token-claims) |

`new LoginThrottle(options)`:

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `maxAttempts` | `number` | `5` | Failed attempts allowed inside the window |
| `windowMs` | `number` | `900_000` (15m) | Fixed window opened by the first attempt; a successful login clears the counter |
| `store` | `ThrottleStore` | a private `MemoryThrottleStore` | Where counters live — `RedisThrottleStore` to share them across replicas |
| `namespace` | `string` | — | Key prefix separating throttles that share one store |
| `maxEntries` | `number` | `100_000` | Cap on tracked identifiers (in-memory store); expired entries are swept, then the oldest unlocked ones evicted — a locked identifier is kept (it is only evicted when every tracked entry is locked) |
| `clock` | `() => number` | `Date.now` | Injectable clock for the in-memory store (tests) |

With a synchronous store (the default) every `LoginThrottle` method stays
synchronous; with an async one they return promises — `Auth` awaits both.

`apiKeysPlugin(options)`:

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `store` | `ApiKeyStore` | in-memory | Where key hashes live — durable in production, or keys die on redeploy |
| `header` | `string` | `'x-api-key'` | Alternative header to `Authorization: Bearer mk_…`. Two **different** keys (one in each) → `400 AUTH_APIKEY_AMBIGUOUS`, never one silently winning |
| `users` | `UserSource` | — | When set, a key carrying a `userId` also populates `ctx().user`, so scope-guarded routes can read the acting user. A service key (`serviceId`) never does |
| `allowTenantlessKeys` | `boolean` | `false` | Let keys issued without a tenant act on tenant-scoped requests (trusted platform keys only) |
| `allowNarrowKeysOnUnscopedRoutes` | `boolean` | `false` | Let a key without `*` reach `meta.auth`/`can`/`teamRole`/`audience` routes that declare no `meta.scopes` |
| `rejectInvalid` | `boolean` | `false` | A presented key that does not verify → `401 AUTH_APIKEY_INVALID` + `WWW-Authenticate: Bearer error="invalid_token"`, instead of continuing as anonymous |
| `touchEveryMs` | `number` | `60_000` | Minimum interval between two `lastUsedAt` writes for one key; `0` writes on every request |
| `now` | `() => number` | `Date.now` | Injectable clock (tests) |

`webauthnPlugin(options)` and its `config`:

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `verifier` | `WebAuthnVerifier` | — (required) | The crypto boundary you implement over `@simplewebauthn/server`, so the framework carries no WebAuthn dependency |
| `credentials` | `PasskeyStore` | `new MemoryPasskeyStore()` | Registered passkeys — swap for a durable store (`s.passkeys`). Must implement `compareAndSetCounter` |
| `challenges` | `WebAuthnChallengeStore` | `new MemoryWebAuthnChallengeStore()` | Single-use ceremony challenges |
| `config.rpId` | `string` | — (required) | Relying Party ID — your registrable domain, e.g. `'example.com'` |
| `config.rpName` | `string` | — (required) | Human-readable name shown in the OS prompt |
| `config.origin` | `string \| string[]` | — (required) | Expected origin(s), e.g. `'https://example.com'` |
| `config.challengeTtlMs` | `number` | `300_000` (5m) | How long a challenge stays usable |
| `config.userVerification` | `'required' \| 'preferred' \| 'discouraged'` | `'preferred'` | Whether the authenticator must verify the user (PIN/biometric) — `'required'` for passwordless login |
| `config.timeoutMs` | `number` | `60_000` | Ceremony timeout advertised to the browser |
| `config.pubKeyCredParams` | `PublicKeyParam[]` | ES256 + RS256 | Override the accepted signature algorithms |

`oauthPlugin(options)` and `oauthRoutes(options)`:

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `providers` | `OAuthProvider[]` | — (required) | `googleProvider()`, `githubProvider()`, `oidcProvider()` / `discoverOidcProvider()` — one entry per IdP |
| `secret` | `string` | — (required) | HMAC key that signs the CSRF `state`; typically the same `APP_SECRET` |
| `stateTtlMs` | `number` | `600_000` (10m) | How long a signed `state` stays valid — the window for completing the redirect |
| `fetch` | `typeof fetch` | global `fetch` | Injected HTTP client (tests) |
| `now` | `() => number` | `Date.now` | Injectable clock (tests) |
| `mfa` | `'required' \| 'skip' \| 'provider'` | `'required'` | An existing account with MFA enabled is refused (`AUTH_MFA_REQUIRED`); `'provider'` counts the IdP's own second factor as the session's (`amr: ['fed', 'mfa']`), `'skip'` asks for no code without that — either only for an IdP that enforces its own MFA |
| `timeoutMs` | `number` | `10_000` | Deadline for every request to a provider (token endpoint, userinfo) |
| `subjectConflict` | `'refuse' \| 'link'` | `'refuse'` | A different subject of a provider asserting the email of an account already linked to that provider: refused (`AUTH_ACCOUNT_LINK_CONFLICT`), or also linked (`'link'`, only for an IdP that re-issues subjects) |
| `callbackBaseUrl` (routes) | `string \| ({ host, tenantId }) => string \| undefined` | — (required) | Public base URL of your app; the redirect URI is `${callbackBaseUrl}/auth/oauth/:provider/callback` and must be registered with each provider. A function serves tenants on their own domains ([details](#sso-domains-handoff)) |
| `successRedirect` (routes) | `string` | — (JSON response) | Bounce the browser here (a URL, or a path on the callback's host) instead of returning JSON — the SPA flow |
| `delivery` (routes) | `'fragment' \| 'code'` | `'fragment'` | `'fragment'`: `#access_token=…&refresh_token=…`. `'code'`: a single-use, browser-bound `#login_code=…` traded at `POST /auth/login/redeem` |
| `errorRedirect` (routes) | `string` | — (JSON error) | Send the browser here on a 4xx failure, with `#error=<code>` (and `provider_error` for a denial) — [details](#sso-errors) |
| `onFailure` (routes) | `(err, { request, provider, tenantId }) => string \| void` | — | Sees each 4xx failure in the request's context; a returned string is the code `errorRedirect` sends — [details](#sso-errors) |
| `bindingCookie` (routes) | `{ secure?, maxAgeSeconds? }` | secure unless `NODE_ENV` is `development`/`test`, 15 min | The HttpOnly cookie binding the flow to the browser (`__Host-basalt_oauth` when secure) |
| `rateLimit` (routes) | `{ limit, windowMs } \| false` | 10 / min per ip and route | `meta.rateLimit` on both routes (enforced by the http `securityPlugin`) |

Register `oauthPlugin` **after** `authPlugin`: the service resolves `AUTH` to log
users in.

## Failure modes & troubleshooting

| Error | Code | HTTP | When |
| --- | --- | --- | --- |
| `InvalidCredentialsError` | `AUTH_INVALID_CREDENTIALS` | 401 | Unknown email or wrong password — deliberately indistinguishable, and equal-cost |
| `EmailTakenError` | `AUTH_EMAIL_TAKEN` | 409 | `auth.register()` on an existing email (the *route* stays enumeration-safe unless you set `enumerationSafeRegister: false`) |
| `AuthRequiredError` | `AUTH_REQUIRED` | 401 | A `meta.auth` route (or an MFA route) ran with no `ctx().user` |
| `TokenInvalidError` / `TokenExpiredError` | `AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED` | 401 | The presented **access token** is malformed/wrongly signed, or past its TTL |
| `AuthTokenInvalidError` | `AUTH_TOKEN_INVALID` | 400 | A verification or reset **link** token is unknown, already used, or expired |
| `PasswordPolicyError` | `AUTH_PASSWORD_POLICY` | 400 | `auth.setPassword()` was given a password the policy refuses; the reasons are in `details.issues` |
| `AuthAccountNotFoundError` | `AUTH_ACCOUNT_NOT_FOUND` | 404 | `auth.setPassword()` named an account that does not exist (not `AUTH_TOKEN_INVALID`, so the administrator is not signed out) |
| `UnknownSessionProfileError` | `AUTH_UNKNOWN_SESSION_PROFILE` | 400 | A login named a session profile that `sessionProfiles` does not configure |
| `RefreshInvalidError` | `AUTH_REFRESH_INVALID` | 401 | Refresh token unknown, revoked or expired |
| `RefreshReusedError` | `AUTH_REFRESH_REUSED` | 401 | A **consumed** refresh token came back — theft indicator; the whole family is revoked |
| `MfaRequiredError` | `AUTH_MFA_REQUIRED` | 401 | Password correct, MFA enabled, no `mfaCode` supplied. Counted against the login and per-IP budgets like a failure (it reveals the password was right) |
| `MfaStepUpRequiredError` | `AUTH_MFA_REQUIRED` | 403 | `requireMfa` / `meta.mfa: true`: MFA is on, but this token or session was obtained without a code — sign in again with one |
| `MfaEnrollmentRequiredError` | `AUTH_MFA_ENROLLMENT_REQUIRED` | 403 | `requireMfa` / `meta.mfa: true`: the account has no MFA — enrol, then sign in again with a code |
| `MfaInvalidCodeError` | `AUTH_MFA_INVALID` | 401 | Wrong TOTP or recovery code — this **does** count toward the throttle |
| `MfaNotEnrolledError` | `AUTH_MFA_NOT_ENROLLED` | 400 | Activating/disabling MFA with no enrollment in progress |
| `MfaAlreadyEnabledError` | `AUTH_MFA_ALREADY_ENABLED` | 409 | `enrollMfa` on an account whose MFA is on — disable it with a code first |
| `CsrfRejectedError` | `AUTH_CSRF_REJECTED` | 403 | A `meta.auth` route got a cross-site, cookie-only state-changing request |
| `TokenClaimsRejectedError` | `AUTH_TOKEN_CLAIMS_REJECTED` | 401 | `verifyClaims` refused a valid access token — with `tenantBoundTokens()`, a token issued on another tenant, on the other plane, or before the binding |
| `ReservedTokenClaimError` | `AUTH_TOKEN_CLAIM_RESERVED` | 500 | `tokenClaims` returned `sub`, `tv`, `amr`, `iat`, `exp`, `nbf`, `iss`, `aud` or `jti` |
| `AccountLockedError` | `AUTH_LOCKED` | 429 | The per-email or per-IP failed-login budget is spent; carries `retryAfterMs` |
| `UserUpdateUnsupportedError` | `AUTH_UPDATE_UNSUPPORTED` | 500 | Your `UserSource` has no `update()` — required for verification and reset, and for `register(…, { emailVerified: true })` (refused before anything is written) |
| `RegistrationClosedError` | `AUTH_REGISTRATION_CLOSED` | 404 | `authRoutes({ register: 'closed' })`, or a `registerPolicy` refused the first social / SSO login of an address |
| `WeakJwtSecretError` | `AUTH_WEAK_SECRET` | boot | `secret` missing, or shorter than 32 chars outside an explicit `NODE_ENV=development`/`test` |
| `ScopeRequiredError` | `AUTH_SCOPE_REQUIRED` | 403 | A `meta.scopes` route was called without an API key holding that scope (or `*`), or a key without `*` hit an identity-gated route that declares no `meta.scopes` |
| `ApiKeyTenantMismatchError` | `AUTH_APIKEY_TENANT_MISMATCH` | 403 | A key used outside the tenant it was issued in (or a tenantless key on a tenant-scoped request) |
| `ApiKeyNotAllowedError` | `AUTH_APIKEY_NOT_ALLOWED` | 403 | A key used on a session-only route (`meta.apiKey: false`: key management, MFA) |
| `ApiKeyAmbiguousError` | `AUTH_APIKEY_AMBIGUOUS` | 400 | Two different keys on one request (`Authorization: Bearer mk_…` and the key header) |
| `ApiKeyNotFoundError` | `AUTH_APIKEY_NOT_FOUND` | 404 | `PATCH`, `DELETE` or `POST …/rotate` on `/apikeys/:id` for a key outside the caller's tenant/user scope — a 404, never a 403, so key ids can't be probed. Also `rotate` / `update` / `setExpiry` on an unknown, revoked or expired key |
| `ApiKeyExpirationError` | `AUTH_APIKEY_EXPIRATION_INVALID` | 400 | `expiresAt` in the past or not an integer (ms), at issue or update |
| `ApiKeyInputError` | `AUTH_APIKEY_INPUT_INVALID` | 400 | A bad `allowedIps` entry, `meta` over its limits, `userId` together with `serviceId`, a malformed `serviceId`, or `graceMs` outside 0–30 days |
| `ApiKeyConflictError` | `AUTH_APIKEY_CONFLICT` | 409 | A concurrent rotation or revocation changed the key first — re-read and retry |
| `ApiKeyStoreUnsupportedError` | `AUTH_APIKEY_STORE_UNSUPPORTED` | 501 | Rotate, update or set expiry on a custom `ApiKeyStore` without `update` — see [your own store](#apikeys-custom-store) |
| `ApiKeyIpNotAllowedError` | `AUTH_APIKEY_IP_NOT_ALLOWED` | 403 | A valid key used from an address outside its `allowedIps`, or with no resolvable client IP |
| `ApiKeySchemaOutdatedError` | `AUTH_API_KEY_SCHEMA_OUTDATED` | 500 | `@basaltkit/auth-prisma`: the database's `auth_api_keys` is missing a column (`expiresAt`, added in 1.5.0, or the lifecycle columns of 3.0.0) — migrate it, in every tenant schema with schema-per-tenant |
| `WebAuthnChallengeError` | `WEBAUTHN_CHALLENGE_INVALID` | 400 | The passkey challenge expired or was already used (they are single-use) |
| `WebAuthnVerificationError` | `WEBAUTHN_VERIFICATION_FAILED` | 400 | The verifier rejected the browser's response |
| `WebAuthnSubjectMismatchError` | `WEBAUTHN_SUBJECT_MISMATCH` | 403 | `finishRegistration` got a different `userId` than the challenge was issued for, or an authentication started for a user was answered with another user's passkey |
| `PasskeyNotFoundError` | `PASSKEY_NOT_FOUND` | 404 | No stored credential matches the presented id, or `remove(userId, id)` named a passkey `userId` does not own |
| `PasskeyClonedError` | `PASSKEY_CLONED` | 401 | The signature counter did not increase, or a concurrent assertion moved it first — the authenticator may be cloned |
| `PasskeyStoreOutdatedError` | `PASSKEY_STORE_OUTDATED` | boot | The `PasskeyStore` has no `compareAndSetCounter()` |
| `PasskeyExistsError` | `PASSKEY_EXISTS` | 409 | That credential is already registered |
| `OAuthProviderUnknownError` | `AUTH_OAUTH_UNKNOWN_PROVIDER` | 404 | `:provider` isn't in the `providers` array |
| `OAuthStateInvalidError` | `AUTH_OAUTH_STATE_INVALID` | 400 | The CSRF `state` is missing, tampered with, older than `stateTtlMs`, already used, or arrived without the browser's binding cookie |
| `SocialLinkRefusedError` | `AUTH_SOCIAL_LINK_REFUSED` | 403 | A social login matched an existing account by an email the provider did not verify |
| `AccountLinkConflictError` | `AUTH_ACCOUNT_LINK_CONFLICT` | 409 | The account is linked to a different subject of that provider (or the subject was just linked to another account) |
| `AccountEmailAmbiguousError` | `AUTH_EMAIL_AMBIGUOUS` | 500 | The user store holds several rows whose email differs only in case — merge them (`normalizeAuthUserEmails()` lists them) |
| `SecretUnreadableError` | `AUTH_SECRET_UNREADABLE` | 500 | A stored TOTP secret is not an envelope sealed for that user with a key in the ring (plaintext / `v1:` without the `legacy` opt-in, tampering, a removed key) |
| `SecretBoxKeyError` | `AUTH_SECRET_BOX_KEY_INVALID` | boot | `mfaEncryption` key shorter than 32 bytes, an invalid or duplicate key id, or both `mfaEncryption` and `mfaEncryptionKey` set |
| `AuthModelMissingError` | `AUTH_PRISMA_MODEL_MISSING` | 500 | `@basaltkit/auth-prisma`: the client was generated without `AuthAccountLink` / `AuthPasskey` |
| `OAuthExchangeError` | `AUTH_OAUTH_EXCHANGE_FAILED` | 502 | The provider rejected the code exchange, the profile fetch failed or timed out, the profile lacks a usable `sub`/`email`, the email is outside the provider's `allowedEmailDomains`, or the `id_token` is missing or for another nonce/audience/issuer or expired. The provider's reply stays in the log; the client gets `Bad gateway.` |
| `OAuthProviderConfigError` | `AUTH_OAUTH_PROVIDER_CONFIG` | boot | Several providers with an enterprise (OIDC) IdP lacking `allowedEmailDomains`, an invalid domain entry, or a duplicate provider name |
| `SamlResponseInvalidError` | `AUTH_SAML_RESPONSE_INVALID` | 400 | The response is not bound to this browser, or the assertion failed validation — malformed, bad signature, expired, missing/unknown `InResponseTo`, already used, encrypted (unsupported), a signature/digest algorithm outside the allowlist (SHA-1 by default), a DOCTYPE, or an email outside the provider's `allowedEmailDomains` |
| `SamlProviderConfigError` | `AUTH_SAML_PROVIDER_CONFIG` | boot | Several SAML providers without `allowedEmailDomains`, an invalid domain entry, an empty/invalid `signatureAlgorithms` / `digestAlgorithms` list, an `acceptedClockSkewMs` outside 0..5 min, or `@node-saml/node-saml` < 5.1.0 |
| `UnguardedRouteMetaError` | `HTTP_UNGUARDED_ROUTE_META` | boot | A route declares `meta.auth` and `authPlugin` isn't registered |

- **Every request is anonymous even with a valid `Authorization` header** — check
  the bearer isn't `mk_`-prefixed (those belong to `apiKeysPlugin`), and that
  `authPlugin` is registered *before* the adapter plugin so its enricher is in the
  pipeline.
- **`401 AUTH_REQUIRED` on a route you thought was public** — `meta.auth` was left
  on it. And if the app refuses to *boot* with `HTTP_UNGUARDED_ROUTE_META`, it is
  the opposite problem: the meta is there, the plugin isn't.
- **`AUTH_REFRESH_REUSED` right after a normal-looking login** — two clients (or a
  retried request) refreshed with the same token. Rotation is single-use per
  token; serialize refreshes on the client, don't retry them blindly.
- **Everyone is logged out after a redeploy** — the `Memory*` stores are per
  process. Move `refreshTokens`/`sessions` to `auth-sqlite` or `auth-prisma`.
- **`AUTH_UPDATE_UNSUPPORTED` on verification or reset** — your custom
  `UserSource` omits `update()`. It is optional for login, required for these.
- **`AUTH_LOCKED` for a user who typed the right password** — the *IP* budget can
  trip first under shared NAT or a load test (each MFA login's first, code-less step spends one IP slot). Tune `ipLoginThrottle`, and remember
  both throttles are in-process: with several replicas the effective budget is
  per replica.
- **`AUTH_WEAK_SECRET` only in production** — the length floor is enforced unless
  `NODE_ENV` is explicitly `development` or `test` (an unset `NODE_ENV` counts as
  production); a dev-length secret boots locally and fails on deploy.

## Events

| Hook | Payload | Typical use |
| --- | --- | --- |
| `auth:registered` | `{ user }` | Welcome email, provisioning |
| `auth:register_existing_email` | `{ email }` | The out-of-band "you already have an account" email — the signal the HTTP response deliberately withholds |
| `auth:register_refused` | `{ email, tenantId?, source }` | A [registration policy](#registration-policy) refused a new account (`source`: `'register'` or `'social'`); nothing was created |
| `auth:login` · `auth:login_failed` | `{ user }` · `{ email }` | Audit trail, alerting |
| `auth:logout` | `{ user }` | Audit trail |
| `auth:verify_requested` · `auth:email_verified` | `{ user, token }` · `{ user }` | **Email the token** — it is never returned over HTTP |
| `auth:password_reset_requested` · `auth:password_reset` | `{ user, token }` · `{ user }` | **Email the token**; the second confirms the change |
| `auth:password_set` | `{ user, revokedSessions }` | An administrator set the password with `auth.setPassword()` |
| `auth:login_unlocked` | `{ email, tenantId }` | `auth.unlockLogin()` cleared an account's failed logins (`tenantId` null without a tenant) |
| `auth:password_rehashed` | `{ userId }` | A login replaced an outdated hash ([details](#rehash)) |
| `auth:mfa_enabled` · `auth:mfa_disabled` | `{ user }` | Security notification |
| `auth:apikey_issued` · `auth:apikey_revoked` | `{ id, tenantId?, userId?, serviceId? }` · `{ id }` | Audit trail |
| `auth:apikey_rotated` | `{ id, tenantId?, userId?, serviceId?, graceUntil? }` | Audit trail — `graceUntil` is when the replaced secret stops working |
| `auth:apikey_updated` | `{ id, tenantId?, userId?, serviceId?, changes }` | Audit trail — `changes` names the fields (`name`, `scopes`, `expiresAt`, `allowedIps`, `meta`), never their values |
| `auth:apikey_rejected` | `{ id?, reason, tenantId?, prefix?, ip? }` | Alerting — `reason` is `invalid`, `ip_not_allowed`, `tenant_mismatch`, `not_allowed` or `scope`; `prefix` is the display prefix of an invalid key, never the key. Not audited by default |
| `auth:apikey_refused` | `{ id, reason, tenantId? }` | A key that verified was refused (`ip_not_allowed`, `tenant_mismatch`, `not_allowed`, `scope`); emitted right after `auth:apikey_rejected`. Audited by default |
| `auth:mfa_failed` · `auth:locked_out` | `{ userId }` · `{ email, ip? }` | MFA brute-force and lockout alerting |
| `auth:refresh_reused` | `{ userId, familyId }` | Token-theft alerting — a consumed refresh token came back |
| `auth:social_account_adopted` | `{ user }` | A verified social login took over an unverified account; its old credentials and account links were revoked |
| `auth:account_linked` | `{ user, provider }` | A provider account was linked to this account on its first social login — security notification |

They are consumed for free by audit and notifications (see
[Packages](/reference/packages)). For the full end-to-end wiring — email
plumbing, teams and billing — see the
[account lifecycle cookbook](/cookbook/account-lifecycle).
