# @basaltkit/auth

## 5.16.0

### Minor Changes

- 2ad5d3c: `auth.loginLockout(email, { tenantId? })` and `auth.unlockLogin(email, { tenantId? })` read and clear an account's login lock, `loginThrottleKey()` returns the key the login uses, and `LoginThrottle.status(key)` reports a key's window without counting (LexFirma). Since 5.14 (BK-004) the lockout key carries the request's tenant, so a console calling `throttle.reset(email)` / `assertAllowed(email)` with the bare email no longer reached a tenant's lock. In an app without tenancy only the email is passed; with tenancy the current tenant applies unless `tenantId` names one (`null` = the central plane). `auth.unlockLogin()` emits `auth:login_unlocked`.

## 5.15.0

### Minor Changes

- 55b98cf: `auth.setPassword()` for an account that does not exist throws `AuthAccountNotFoundError` (404 `AUTH_ACCOUNT_NOT_FOUND`) instead of `AUTH_TOKEN_INVALID`, which reads as the caller's own credentials being bad and could sign the administrator out.

## 5.14.0

### Minor Changes

- c70a5f9: **Password hashes are upgraded at login (BK-001).** `PasswordHasher` gains an optional `needsRehash(hash)`, and `ScryptPasswordHasher` implements it: it is `true` for a hash made with other parameters or by another scheme. When a login's password checks out and the hash is outdated, `Auth` stores a fresh hash (`users.update`) and emits `auth:password_rehashed`; a failing write never fails the login. The new `legacyVerifiers` option verifies hashes from a previous stack: `bcryptVerifier(bcrypt.compare)` takes the app's own bcrypt library (Basalt ships none). Such a login moves the account to the main hasher. `auth.needsRehash(hash)` exposes the check.
  
  **Choose which auth routes to serve, and where (BK-007).** `authRoutes({ only })` keeps some groups — `'register' | 'login' | 'session' | 'verify' | 'password'` — so an app no longer filters the list by URL. `authRoutes({ basePath: '/api/auth' })` and `mfaRoutes({ basePath })` serve the routes under another path than `/auth`.
  
  **An administrator can set a password (BK-009).** `auth.setPassword(userId, password, { revokeSessions?, policy? })` checks the password against the policy (default `min(8)`, or the `policy` you pass), throws `PasswordPolicyError` (`400 AUTH_PASSWORD_POLICY`) when the policy refuses it, revokes the account's sessions and tokens unless `revokeSessions: false`, and emits `auth:password_set`. `passwordSchema(policy)` is exported.
- 387a286: **The login lockout is per tenant (BK-004).** The per-account throttle used the canonical email as its only key. With a schema or database per tenant the same address is a different account in each tenant, so failed logins in one tenant locked the same address out of every other tenant (a cross-tenant DoS). When the request has a tenant (`ctx().tenant?.id`), the key is now the tenant plus the email, for password logins and for MFA codes. The central plane keeps the bare email; the per-IP budget stays global.

  **Migration note (added later):** code that called a `LoginThrottle` directly with the bare email — `reset(email)`, `assertAllowed(email)` — no longer reaches a tenant's lock. Use `auth.loginLockout()` / `auth.unlockLogin()` or `loginThrottleKey()` (auth 5.16).
  
  **A disabled account's held credentials answer 401.** `canSignIn` refusing a bearer token, a session or a refresh token now answers `401 AUTH_ACCOUNT_DISABLED` instead of 403, so clients treat it as a session that ended and go back to login rather than showing "forbidden". Login, social login and `createSession()` still answer 403. `AccountDisabledError` takes the status (`new AccountDisabledError(401)`), and `auth.assertCanSignIn(user, { status: 401 })` checks a held credential from your own code.
  
  **Breaking in a minor, by decision:** a client that matched `403 AUTH_ACCOUNT_DISABLED` on authenticated requests should match the code, not the status. An app that remapped that 403 to 401 can drop the mapping.
- d19ac17: Session profiles (SmartLand BK-002): `sessionProfiles: { mobile: { accessTtl, refreshTtl } }` names token lifetimes that a password login picks, with `auth.login(email, password, { profile })` or `authRoutes({ sessionProfile: (request) => name })`. The profile is recorded in the refresh-token family, so rotations keep the login's lifetimes, and no store schema changes. An unknown profile is refused with `UnknownSessionProfileError` (400) before the password is checked; a bad profile name or duration fails at boot.

### Patch Changes

- Updated dependencies [d19ac17]
  - @basaltkit/http@3.6.0

## 5.13.0

### Minor Changes

- 3e0bbf8: `onFailure` that throws, or returns something that is not a code, no longer fails the request with a 500: it is logged (`console.error`, with the provider, tenant and failure code) and the failure is answered as if there were no hook — `errorRedirect` with the package's `AUTH_*` code, or the JSON error. The browser came from the IdP; a bug in the app's trail must not leave the person on a JSON page.
- dce7fca: `oauthRoutes({ onFailure })` / `samlRoutes({ onFailure })` (LexFirma): a `FederatedFailureHook` called with the error and `{ request, provider, tenantId }` for every 4xx failure of the OAuth callback or the SAML ACS, in the request's context — for the app's own trail — before `errorRedirect` answers. A returned string (letters, digits, `_ . : -`, at most 64) is the code the browser gets instead of the package's `AUTH_*`. Without `errorRedirect` it still runs and the JSON error is unchanged; a 5xx never reaches it; a hook that throws or returns a non-code is a 500. New exports `handleFederatedFailure`, `FederatedFailureHook`, `FederatedFailureInfo`.

## 5.12.0

### Minor Changes

- 5c8a08a: `mfa: 'provider'` (LexFirma E29): a federated login (OAuth/OIDC per provider or on `oauthPlugin`, `SamlProvider.mfa`, `socialLogin`) can declare that the IdP enforces its own second factor and have it count as the session's — no local code is asked and `amr` is `['fed', 'mfa']`, so `requireMfa` guards and step-up checks accept it (and it survives refresh). `mfa: 'skip'` is unchanged: no code asked, `amr` stays `['fed']`. New exported type `SocialMfa`.
- e8a5af6: SSO gaps found adopting the package routes (LexFirma E26–E28, E30):
  - `oauthRoutes({ errorRedirect })` / `samlRoutes({ errorRedirect })` (E27): a 4xx failure of the OAuth callback or the SAML ACS sends the browser back to the app with `#error=<code>` (a hash-router target such as `/#/sso` gets `?error=…`), instead of a JSON error; a 5xx still answers JSON.
  - The OAuth callback accepts the provider's `?error=…` (E28): the `state` is checked and spent exactly as for a code, then `401 AUTH_OAUTH_DENIED` with `details.error` (`OAuthDeniedError`; `&provider_error=…` with `errorRedirect`). A callback with neither code nor error is `400 AUTH_OAUTH_CALLBACK_INVALID`. New `OAuth.denied()`.
  - `POST /auth/saml/:provider/logout` answers `200 { url }` to a request that accepts `application/json` and not `text/html` (a SPA's `fetch`), instead of a cross-origin 302 it cannot follow (E26); `SamlProvider.logoutUrl` docs now say POST.
  - `authRoutes({ session: false })` (E30): `/auth/login`, `/auth/login/mfa` and `/auth/login/redeem` hand out tokens only — no server session row nor cookie that a bearer-only client would never present. Default unchanged.

## 5.11.0

### Minor Changes

- bc52161: Auth events in the operation's transaction (BK-U23). `authPlugin({ transaction })` and `apiKeysPlugin({ transaction })` take a runner (`(fn) => prisma.$transaction((tx) => txs.run(tx, fn))`) that wraps the writes of each successful operation together with the hook that reports it: register, login, social login, account link and adoption, logout, email verification, password reset, MFA enable/disable, API key issue/update/rotate/revoke. With `auditPlugin({ chaining: 'deferred', ambientTransaction })` the captured `auth:*` entry commits or rolls back with the change. Failure events stay outside, so a refused attempt is still recorded; passwords are hashed before the transaction opens. `@basaltkit/auth-prisma`: every store and `prismaAuthStores` also accept a client resolver (`() => txs.getStore() ?? prisma`), read at each call. Without the option nothing changes.

## 5.10.0

### Minor Changes

- c3986a8: SAML single logout (SLO). A provider with `logoutUrl` and `logoutCallbackUrl` (and usually `privateKey`, to sign this app's logout messages) gets:
  
  - `POST /auth/saml/:provider/logout`: the signed-in user's sessions and refresh tokens end here, then a 302 to the IdP with a signed LogoutRequest.
  - `GET|POST /auth/saml/:provider/slo`:
    - an IdP LogoutRequest ends every session of the account it names, then sends the browser back with the LogoutResponse;
    - the IdP's LogoutResponse to our request goes to `logoutRedirect`, or answers 204.
  - Every logout message must be signed. A Redirect-binding message without a signature is refused, although node-saml alone accepts it. The `allowedEmailDomains` check applies.
  - `Saml.logoutUrl()`, `Saml.singleLogout()`, `SamlSingleLogoutUnavailableError` (404 `AUTH_SAML_SLO_UNAVAILABLE`).
  - `@basaltkit/auth`: `auth.revokeAllTokensForEmail(email)`.

## 5.9.0

### Minor Changes

- b01b437: SSO for tenants on their own domains, without tokens in a URL.
  
  - **Callback per domain.** `oauthRoutes({ callbackBaseUrl })` also accepts a function of `{ host, tenantId }`. It returns the base for this request, after the app checks the host against that tenant's domains, or `undefined` to refuse with 400 `AUTH_CALLBACK_HOST_REFUSED`. Both legs of the login resolve it the same way, so the redirect_uri matches.
  - **Redirect paths.** `successRedirect` and `mfaRedirect` (OAuth and SAML) may be paths such as `/sso/done`, which stay on the host the login came back to.
  - **`delivery: 'code'` (OAuth and SAML).** The browser lands on `successRedirect` with `#login_code=…` instead of `#access_token=…&refresh_token=…`:
    - the code is single-use, lives 60 s, is sealed with AES-256-GCM and is bound to the browser by an HttpOnly cookie;
    - the new `POST /auth/login/redeem` in `authRoutes()` trades it once for `{ user, accessToken, refreshToken }` and a session;
    - a code without its cookie, spent or forged gets 400 `AUTH_TOKEN_INVALID`;
    - in code: `auth.createLoginHandoff()` / `auth.redeemLoginHandoff()`.
  - The new token purpose `login_handoff` is a plain string in the existing token stores. No migration is needed.

## 5.8.0

### Minor Changes

- f73b2e1: On a route with `meta.apiKey: 'required'`, a key that does not verify (unknown, revoked or expired) is now answered `401 AUTH_APIKEY_INVALID` with `WWW-Authenticate: Bearer error="invalid_token"`. Before, it got `AUTH_APIKEY_REQUIRED`, the same as a request with no key, so an identity provider could not tell "my key is dead" from "I sent none".
  
  This applies to those routes only. Elsewhere such a request still continues as anonymous, so `rejectInvalid: true` is no longer needed for SCIM and the like; it still turns this behaviour on for every route.

## 5.7.0

### Minor Changes

- 3f508bf: LexFirma round 4:
  - `OAuthProvider.mfa` / `oidcProvider({ mfa })` sets MFA per provider, over the plugin's `mfa`.
  - `discoverOidcEndpoints({ issuer })` checks an issuer without client credentials.
  - `PerTenant({ key })` and `oauthPlugin` / `samlPlugin({ providersKey })` add the host or a settings version to the per-tenant cache key. `invalidate(tenantId)` drops every variant.
  - A new route meta, `apiKey: 'required'`, answers a request without a valid API key with 401 `AUTH_APIKEY_REQUIRED` and `WWW-Authenticate: Bearer`.
  - `scimRoutes` declares `apiKey: 'required'`, so a request without a key now gets 401 instead of 403. It also takes `baseUrl`, a string or a function of the request, for `meta.location` behind a proxy.

### Patch Changes

- Updated dependencies [3f508bf]
  - @basaltkit/http@3.5.0

## 5.6.0

### Minor Changes

- 6fdc0fa: MFA after an SSO login (LexFirma round 3). When an OAuth or SAML login reaches an account that has MFA, `MfaRequiredError` now carries a single-use, five-minute `challenge` (also in `details.challenge`), because the callback cannot ask for a code and the provider's answer cannot be replayed. Exchange it with `auth.completeMfaChallenge(challenge, code)` or the new `POST /auth/login/mfa` route in `authRoutes()`. A wrong code keeps the challenge, with the password-login throttle; a right one spends it and links the identity. `oauthRoutes` and `samlRoutes` take `mfaRedirect`, which sends the browser to a code page with `#mfa_challenge=…`. `SamlProvider` gets `mfa: 'required' | 'skip'` per IdP. A password login still answers with no challenge.

### Patch Changes

- Updated dependencies [6fdc0fa]
  - @basaltkit/http@3.4.1

## 5.5.0

### Minor Changes

- b0226cd: `signInMethod` policy (LexFirma E14a): `createAuth({ signInMethod: (user, { method, provider }) => … })` is asked once at login, after the credentials checked out, whether this account may sign in this way — `password`, `social` (with the provider) or `saml`. A refusal is `403 AUTH_METHOD_NOT_ALLOWED` (`SignInMethodNotAllowedError`) and emits `auth:method_refused`, so a tenant that requires SSO can refuse passwords. `socialLogin` takes `via: { method, provider }`; the SAML plugin passes `{ method: 'saml' }`.
- 0c88a29: One-time codes for non-users (LexFirma E14b). `@basaltkit/auth`: `new OneTimeCodes({ store?, secret?, ttl?, length?, maxAttempts? })` — `issue(subject)` / `verify(subject, code)`, keyed hash only, single-use (race-safe), expiring, burnt after `maxAttempts`; `MemoryOneTimeCodeStore` and the `OneTimeCodeStore` contract. `@basaltkit/signatures`: `signingRoutes({ otp: { codes, send, channel? } })` requires a code sent by `POST :token/code` before `POST :token/sign` (`400 SIGNATURE_CODE_INVALID`), records `secondFactor` in the evidence, and reports `codeRequired` on the signer's page.
- 0c88a29: SSO configured per tenant (LexFirma E12). `oauthPlugin({ providers })` and `samlPlugin({ providers })` take a function `({ tenantId }) => providers`, called for the current request's tenant and cached (`providersTtlMs`, default 60 s; `invalidate(tenantId)`); the new `OAUTH_SERVICES` / `SAML_SERVICES` tokens give `await current()` for fixed and per-tenant providers alike, and the routes use them. A per-tenant OAuth `state` is bound to its tenant (`OAuthOptions.stateScope`), and consumed states, SAML request ids and consumed assertions are shared across tenant instances. `discoverOidcConfig()` returns the checked endpoints to store (`oidcProvider(stored)`), with extra accepted `issuers`. SAML providers take `idpIssuer` and `audience`; `samlSpMetadata({ issuer, callbackUrl })` writes SP metadata before the IdP exists. `PerTenant` is exported for other per-tenant services.

### Patch Changes

- Updated dependencies [0c88a29]
  - @basaltkit/http@3.4.0

## 5.4.0

### Minor Changes

- 2d9f690: Meta on routes you did not write. `withRouteMeta(routes, meta, { override? })` in `@basaltkit/http` adds meta to a package's routes **as defaults**: a key the route declares itself is kept, so `{ tenant: false }` over `authRoutes()` cannot silently open a route the package later adds with `tenant: true` — which is what mapping the array and spreading `meta` by hand did. A function `(route) => meta | undefined` decides per route. `authRoutes`, `mfaRoutes`, `apiKeyRoutes`, `teamRoutes` and `accessRoutes` take the same thing as `{ meta }`.

### Patch Changes

- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
- Updated dependencies [2d9f690]
  - @basaltkit/core@1.7.1
  - @basaltkit/http@3.3.0

## 5.3.0

### Minor Changes

- 12e1a6b: `canSignIn` policy for disabled accounts (BK-U13). `createAuth({ canSignIn: (user) => user.status === 'active' })` is asked on password, social and SSO login, refresh, `createSession()` and every request carrying a bearer token or a session. A refused account gets `403 AUTH_ACCOUNT_DISABLED` (`AccountDisabledError`, exported); a refused refresh also revokes the token family. `auth.canSignIn(user)` / `auth.assertCanSignIn(user)` run the same check. No policy, no change.
- b0ad646: `authRoutes({ password })` no longer applies the password policy to `POST /auth/login` (only register and reset): an account whose password predates a stricter policy can sign in again, and a failed login no longer reveals the policy (BK-U17). Login keeps the 1024-character cap. A revoked access token (`revokeAllTokens`, password reset) is now `401 AUTH_TOKEN_INVALID` ("The token is invalid.") instead of the `400` of expired e-mail links (BK-U14).

### Patch Changes

- Updated dependencies [12e1a6b]
  - @basaltkit/http@3.1.0

## 5.2.0

### Minor Changes

- 827184c: **API keys need explicit scopes (#581).** `ApiKeys.issue()` used to fall back to `['*']` when `scopes` was omitted, which made the key as powerful as its owner by accident.
  
  - **`@basaltkit/auth`:** `IssueApiKeyInput.scopes` is required, in the type and at run time (`ApiKeyInputError`, 400), and the body of `POST /apikeys` requires `scopes` too. `['*']` still works, written out, and `[]` is a valid choice. `PATCH /apikeys/:id` is unchanged.
  - **`@basaltkit/api-keys-ui`:** the create form requires at least one scope and says that `*` means every permission. An empty field used to create a full-power key.
  
  **Breaking in a minor, by decision:** add `scopes: ['*']` wherever a full-power key is really intended.

## 5.1.0

### Minor Changes

- fab6766: Custom access-token claims and tenant-bound tokens (BK-017). `tokenClaims(user, { reason, amr?, request? })` adds claims to every access token `Auth` signs — login, MFA completion, social / SSO login and every refresh (re-derived, so a rotated token keeps them); reserved names (`sub`, `tv`, `amr`, `iat`, `exp`, `nbf`, `iss`, `aud`, `jti`) fail with `AUTH_TOKEN_CLAIM_RESERVED`. `authPlugin({ verifyClaims })` checks a bearer token's claims before the user lookup; `false` answers `401 AUTH_TOKEN_CLAIMS_REJECTED`. `tenantBoundTokens()` returns both for schema-per-tenant apps: tokens carry `tid` (the `ctx().tenant` id, `null` on the central plane) and are refused on any other plane, even when the same user id exists there. Opt-in: without these options tokens and verification are unchanged.

## 5.0.0

### Major Changes

- a847de8: A session cookie that breaks its name prefix's rule refuses the boot again.
  
  A `sessionCookie.name` starting with `__Host-` or `__Secure-` (matched case-insensitively) together with an explicit `secure: false`, or a `__Host-` cookie with a `path` other than `/`, now throws `SessionCookieConfigError` (`AUTH_SESSION_COOKIE_INVALID`) from `authPlugin` registration and from `new Auth()`. Browsers drop such a cookie, so every login "succeeded" without a session; 4.2 emitted it as configured and printed a boot warning. The refusal is not deduplicated: every resolution of the options throws.
  
  Unchanged: an unset `secure` on a prefixed name still implies `Secure` (and `Path=/` for `__Host-`), with its one-time warning outside production, and an unprefixed `sameSite: 'None'` cookie without `Secure` still only warns.
  
  **Migrating.** Remove the contradicting `secure`/`path`, or switch the name with the environment so test clients over plain `http` keep working:
  
  ```ts
  authPlugin({ sessionCookie: { name: isProd ? '__Host-sid' : 'sid' } })
  ```
  
  A common trigger is `secure: process.env.NODE_ENV === 'production'` next to a `__Host-` name: in dev and test it is `false` and the app no longer boots.

### Minor Changes

- 51fd60c: BK-083 (c)/(e)/(f): API key lifecycle, service keys, and per-key IP allowlist and metadata.
  
  - **Rotation with grace.** `ApiKeys.rotate(id, { graceMs })` replaces a key's secret and keeps its id, owner, scopes and audit trail. With `graceMs` the replaced secret keeps working that long. It is capped at `MAX_API_KEY_ROTATION_GRACE_MS` (30 days, the webhooks secret-rotation cap), never outlives the key's own expiry or revocation, and only two secrets are ever live. The default `0` kills the old secret now. Rotation is a compare-and-set: a concurrent rotation or revocation makes it throw `409 AUTH_APIKEY_CONFLICT`.
  - **Expiry and edits.** `ApiKeys.update(id, { name, scopes, expiresAt, allowedIps, meta })` validates everything and then writes once. `null` clears a field; `expiresAt: null` means the key never expires. `setExpiry(id, expiresAt | null)` is a thin wrapper over it. An expired key is dead for `rotate`, `update` and `setExpiry` alike (`404 AUTH_APIKEY_NOT_FOUND`), so it cannot be renewed: issue a new one.
  - **Listing.** `list({ includeExpired: true })` also returns keys past their expiry; revoked keys are never listed. `ApiKeys.list` now re-applies `tenantId`, `userId` and `serviceId` itself, so a custom store that ignores a filter field never widens a result.
  - **Service keys.** `issue({ serviceId })` mints a key that acts as a non-human actor. `serviceId` is opaque, 1-128 printable characters, immutable, and mutually exclusive with `userId`. It shows up as `ctx().apiKey.serviceId` and never sets `ctx().user`, so a service key is authorized by its scopes and tenant binding only, and identity-gated routes (`meta.auth`, `meta.can`) stay closed to it. Service keys are programmatic only: `apiKeyRoutes()` neither mints nor manages them.
  - **IP allowlist.** `allowedIps` holds up to 32 addresses or CIDR networks. They are validated and canonicalised: IPv4-mapped IPv6 becomes IPv4, and a CIDR with host bits set or a zone id is refused. The enricher checks the address the adapter resolved. A key used from outside its list, or with no resolvable address, is always refused with `403 AUTH_APIKEY_IP_NOT_ALLOWED`, whatever `rejectInvalid` says; `ctx().apiKey` is not set and `lastUsedAt` is not touched. Only the key holder can cause it, so besides `auth:apikey_rejected` it is emitted as `auth:apikey_refused` (`reason: 'ip_not_allowed'`), which `@basaltkit/audit` records by default.
  - **Metadata.** `meta` is a flat string map (at most 20 keys of 40 characters and values of 500; `__proto__`, `constructor` and `prototype` are refused). It is never used for authorization.
  - **New API.**
    - `ApiKeys.authenticate(presented, { ip })` returns `{ ok, record }` or a `reason` (`invalid` / `ip_not_allowed`). `verify(presented, { ip })` keeps its signature.
    - Routes: `PATCH /apikeys/:id`, `POST /apikeys/:id/rotate` and `GET /apikeys?includeExpired=true`. They are session-only and scoped like the existing ones, on every adapter. `POST /apikeys` also accepts `allowedIps` and `meta`.
    - Hooks: `auth:apikey_rotated` and `auth:apikey_updated` (field names only, never values). `auth:apikey_issued` gains `serviceId`.
    - Errors, all exported: `ApiKeyNotFoundError` (`AUTH_APIKEY_NOT_FOUND`, the same code the routes already answered with), `ApiKeyInputError` (400 `AUTH_APIKEY_INPUT_INVALID`), `ApiKeyConflictError` (409), `ApiKeyStoreUnsupportedError` (501) and `ApiKeyIpNotAllowedError` (403).
    - Constants: `MAX_API_KEY_ROTATION_GRACE_MS`, `API_KEY_ALLOWED_IPS_MAX` and `API_KEY_META_LIMITS`.
  - **Store contract (additive).**
    - `ApiKeyRecord` gains `serviceId`, `previousHash`, `previousHashExpiresAt`, `rotatedAt`, `allowedIps` and `meta`. `ApiKeyFilter` gains `serviceId`. There are new `ApiKeyPatch` and `ApiKeyUpdateOptions` types.
    - A new OPTIONAL `ApiKeyStore.update(id, patch, { ifHash })`. A store that implements it must also find a record by its `previousHash` in `findByHash`. A store without it keeps working, and lifecycle calls answer `501 AUTH_APIKEY_STORE_UNSUPPORTED`.
    - `MemoryApiKeyStore` implements `update` and now returns detached copies, as a database does.
  
  Watch for:
  
  - The `auth:apikey_rejected` and `auth:apikey_refused` `reason` unions gain `'ip_not_allowed'`. An exhaustive `switch` with a `never` check needs a new case.
  - `ApiKeyInfo` now also omits `previousHash`, so no hash ever reaches a listing or a response.

### Patch Changes

- Updated dependencies [0d6e137]
- Updated dependencies [14181b0]
- Updated dependencies [24c317b]
  - @basaltkit/http@3.0.0

## 4.2.0

### Minor Changes

- cdc20f6: Registration policy per plane (BK-044).
  
  - `authRoutes({ register: 'open' | 'closed' | RegisterPolicy })` controls `POST /auth/register`. `'closed'` answers a static `404 AUTH_REGISTRATION_CLOSED` to every request. A `RegisterPolicy` predicate (`({ email, tenantId? }) => boolean | Promise<boolean>`, `tenantId` read from `ctx().tenant`) that refuses answers the same `202` as a success, creates nothing and emits the new `auth:register_refused` hook, so the route cannot be used to learn who was invited.
  - `authPlugin({ registerPolicy })` sets the default for the route and also gates the create branch of `socialLogin` (refused with the new `RegistrationClosedError`, `404 AUTH_REGISTRATION_CLOSED`). Logins into existing accounts and the trusted `auth.register()` are never gated.
  - Default is unchanged (open). `@basaltkit/teams`' `teamsInviteGate(teams)` provides "invite-only on tenant hosts".
- cdc20f6: Create already-verified accounts from trusted flows (BK-045).
  
  - `auth.register(email, password, { emailVerified: true })` creates the account verified; the flag is persisted at create time through `UserSource.create({ email, passwordHash, emailVerified? })` (new exported `NewUser` type), so `auth:registered` reports the final state.
  - Fix: `socialLogin` emitted `auth:registered` before marking a provider-verified account verified, so mail hooks saw `emailVerified: false`. The account is now created verified and the hook fires afterwards.
  - `socialLogin` passes the provider's verification to `create()`, and a `UserSource` that drops the flag is patched through `update()`. A custom source that can do neither (no `update()`, a `create()` that ignores `emailVerified`) cannot record verification at all: the account is created unverified, linked to the provider identity and logged in, exactly as before — never a `500` after the row exists, which would leave an unlinked account every later login refuses (`AUTH_SOCIAL_LINK_REFUSED`). `auth:registered` and the result report `emailVerified: false` truthfully; to get verified social accounts, persist `emailVerified` in `create()` or implement `update()`. A first login that fails after the row exists (e.g. `update()` throws) is recovered by the retry, which adopts the passwordless account.
  - `register(…, { emailVerified: true })` requires a `UserSource` with `update()` (the same requirement as email verification). Without it the call throws `UserUpdateUnsupportedError` (`AUTH_UPDATE_UNSUPPORTED`, 500) **before anything is written**: whether `create()` persists the flag can only be learnt by writing the row, and a row that could not be fixed afterwards would leave an unverified account that a retry reports as `EmailTakenError`. The option is new in this release, so no existing call is affected.
  - `SqliteUserSource` and `PrismaUserSource` persist `emailVerified` on create (no schema change).
  - The public `POST /auth/register` never creates a verified account.
- dcaeaca: Side-effect-free route-visibility checks for `meta.scopes` and `meta.mfa` (BK-061).
  
  Listing surfaces such as the MCP `tools/list` (`mcpRoutes({ listVisibleOnly })`) now hide tools the caller statically cannot pass:
  
  - `apiKeysPlugin`: hides a `meta.scopes` route when the caller's API key does not hold every scope (or the caller has no key). It also hides a `meta.apiKey: false` route from a caller who holds a key, and an identity-gated route without `meta.scopes` from a narrow key (no `*`, unless `allowNarrowKeysOnUnscopedRoutes`), exactly as the guard refuses them. The check reads only `ctx().apiKey` and never emits `auth:apikey_rejected`.
  - `authPlugin`: hides a `meta.mfa: true` route, and every non-exempt authenticated route under `requireMfa: true`, from a signed-in session without `'mfa'` in `ctx().amr`. The check reads only `ctx()`. A `requireMfa` function policy is never called for a listing, so those routes stay listed.
  
  `tools/call` still runs every guard. `subscribed`/`feature` are still not filtered.
- 19fb4c6: BK-076: session hardening.
  
  - `@basaltkit/auth`: `sessionIdleTtl` adds an idle timeout to server-side sessions — a session unused for longer is refused and deleted, on top of the absolute `sessionTtl`. Activity is recorded through the new optional `SessionStore.touch(id, at)`, throttled to once per `min(60s, sessionIdleTtl / 4)`; `SessionRecord` gains optional `lastSeenAt`. `sessionIdleTtl` is a new opt-in option and is validated fail-closed: a value that is not a positive duration, or a session store without `touch`, makes `authPlugin` fail at boot (`SessionIdleConfigError`, `AUTH_SESSION_IDLE_CONFIG_INVALID`) rather than configuring an idle timeout that would silently never expire a session. Configurations without `sessionIdleTtl` are unaffected.
  - `@basaltkit/auth`: a session cookie named `__Host-…` or `__Secure-…` now implies `Secure` (and `Path=/` for `__Host-`) when `secure` / `path` are unset, in every environment — before, outside production such a cookie was emitted without `Secure` and browsers silently dropped it. **Test-client caveat:** cookie jars that honour `Secure` (supertest/superagent, tough-cookie) do not send a `Secure` cookie back over plain `http`, so a suite that relied on the old non-`Secure` emission now gets 401s; outside production this case logs a one-time boot warning. Use an unprefixed name outside production (e.g. `name: isProd ? '__Host-sid' : 'sid'`), or set `secure` explicitly (`secure: true` silences the warning).
  - **Upgrade — warns at boot (refused in the next major).** A prefixed `sessionCookie.name` with an explicit `secure: false` — including the common `secure: process.env.NODE_ENV === 'production'`, which is `false` in dev and test — or a `__Host-` cookie with a `path` other than `/`, still boots and the cookie is emitted exactly as configured, as before; it logs one `[basalt] sessionCookie …` warning per configuration, because browsers drop such a cookie. The next major refuses it with `SessionCookieConfigError` (`AUTH_SESSION_COOKIE_INVALID`), which is already exported. Fix now: drop `secure` (the prefix implies it) and `path`, or use an unprefixed name outside production.
  - `@basaltkit/auth`: cookie prefixes are matched case-insensitively, as browsers do (`__host-sid` is a `__Host-` cookie and implies `Secure`). The boot warnings are independent and each is logged once per `sessionCookie` object — a `__Host-` cookie with a sub-path and `secure` unset outside production now gets both the path warning and the implied-`Secure` one (before, only the path warning). An unprefixed cookie with `sameSite: 'None'` and no `Secure` now warns too (emitted unchanged; browsers drop it).
  - `@basaltkit/auth-sqlite`: `SqliteSessionStore` records `last_seen_at` and implements `touch`; `migrate()` adds the column to existing databases.
  - `@basaltkit/auth-prisma`: `trackSessionActivity: true` makes `PrismaSessionStore` write `AuthSession.lastSeenAt` and implement `touch`. Off by default, so an unmigrated database keeps working; the column is in the reference schemas — migrate before enabling.
- e74b21b: BK-083: API keys for machine clients.
  
  - `apiKeysPlugin({ rejectInvalid: true })` refuses a presented key that does not verify (unknown, revoked, expired, malformed) with `401 AUTH_APIKEY_INVALID` and `WWW-Authenticate: Bearer error="invalid_token"`, before any guard, on every adapter. Default `false` keeps the request anonymous, as before. New `ApiKeyInvalidError`.
  - `touchEveryMs` (default `60_000`) throttles `lastUsedAt` writes to one per key per window instead of one per request; `0` restores a write per verification. New `ApiKeyOptionsError` for an invalid value and `DEFAULT_API_KEY_TOUCH_EVERY_MS`.
  - `auth:apikey_rejected` for an invalid key now carries the presented key's display `prefix` (`mk_live_` + 6 characters, never the secret; omitted for anything not shaped like a Basalt key) and the client `ip`.
- e74b21b: BK-083: `auditPlugin` no longer records `auth:apikey_rejected` by default. The hook fires for every request that presents an API key which does not verify, before anyone is authenticated, so under the default `auth:**` pattern any anonymous client could append to the audit trail (and its serialized per-tenant hash chain) at will.
  
  Refusals of a key that DID verify (`tenant_mismatch`, `not_allowed`, `scope`) are still audited by default: `apiKeysPlugin` (`@basaltkit/auth`) now emits them a second time as the new `auth:apikey_refused` hook (`{ id, reason, tenantId? }`), right after `auth:apikey_rejected`, and `auth:**` records it. Only an unknown/revoked/expired key (`reason: 'invalid'`) — the anonymous, unattributable noise — leaves the default capture. Listeners of `auth:apikey_rejected` see every refusal exactly as before.
  
  `hooks` now also accepts `{ include, exclude }`. A hook is recorded when it matches `include` and not `exclude`; without `exclude` the new `DEFAULT_AUDIT_HOOK_EXCLUDES` (`['auth:apikey_rejected']`) apply, and a hook named exactly in `include` is always recorded. A custom `hooks` list applies the excludes too (a wildcard does not re-include them). To keep the previous behaviour, list it: `auditPlugin({ hooks: ['auth:**', 'billing:**', 'tenancy:created', 'permission:**', 'auth:apikey_rejected'] })` — a valid-key refusal is then recorded twice, under both names. For a bounded signal on invalid-key bursts instead, see the throttled listener in the persistence guide ("Which hooks are audited").

### Patch Changes

- 7a3fd88: BK-027: one AEAD for secrets at rest. `@basaltkit/core/secret-box` (a new subpath, not re-exported from the main entry) exports `createSecretBox({ keys, info, version, aadFields })` — AES-256-GCM with HKDF-SHA256 keys from a key ring, AAD binding to ordered context fields, no plaintext path — and `SecretBoxError`.
  
  `@basaltkit/auth`'s `SecretBox` (`bka2`) and `@basaltkit/drives`' `DriveSecretBox` (`bkd1`) are now thin wrappers over it. Their public APIs, error classes and codes are unchanged, and existing ciphertexts stay byte-compatible (pinned by golden vectors sealed with the previous implementations). One hardening in drives: `DriveSecretBox.reseal` now authenticates an envelope already on the active key before returning `null`, as auth's box always did, so a tampered current blob is reported instead of vouched for.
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

## 4.1.0

### Minor Changes

- b7171e5: `login()` now counts an `AUTH_MFA_REQUIRED` answer against the per-account and per-IP login throttles, exactly like a wrong password. That answer is only returned for a correct password, so on MFA accounts it is a password oracle; before, it released both reservations and allowed unthrottled password guessing through it. The legitimate two-step flow is unaffected — the successful sign-in with the code clears the account counter — but each MFA login's first, code-less step now spends one per-IP slot until the window expires, so size `ipLoginThrottle` for large shared-NAT populations. Documented in the README and guide security notes.

### Patch Changes

- Updated dependencies [b7171e5]
  - @basaltkit/http@2.7.0

## 4.0.0

### Major Changes

- b69ea05: Framework audit — the open auth items (FA-058 account linking, FA-059 clone detection, FA-070/D9 legacy emails, FA-H16/BK-027 secret box).
  
  - **OAuth/OIDC logins are bound to the provider subject (FA-058).** A login used to be matched by email alone and the provider's `sub` was ignored. `Auth` now keeps account links (provider + subject → user) in a new `AccountLinkStore` (`authPlugin({ accountLinks })`; `MemoryAccountLinkStore` by default, `PrismaAccountLinkStore` / `SqliteAccountLinkStore` for production, both in `prismaAuthStores()` / `sqliteAuthStores()` as `accountLinks`). `socialLogin(email, { identity: { provider, subject } })` — which `OAuth.callback` now always passes — looks the link up first: a linked provider account reaches its account even after the email changes at the IdP. Without a link the first login matches by email under the existing rules (an existing account only through a provider-verified email, after `allowedEmailDomains`) and records the link (`auth:account_linked`). A **different** subject of the same provider asserting the email of an account already linked to that provider is refused with the new `AccountLinkConflictError` (`409 AUTH_ACCOUNT_LINK_CONFLICT`) unless `oauthPlugin({ subjectConflict: 'link' })`. Adopting a never-verified account also drops the account links its first registrant made.
  - **WebAuthn clone detection is atomic (FA-059).** `PasskeyStore` gains `compareAndSetCounter(id, expected, next, lastUsedAt): Promise<boolean>`, and `finishAuthentication` writes the counter only through it: two concurrent assertions presenting the same counter (a cloned authenticator racing the genuine one) can no longer both pass — the loser gets `PASSKEY_CLONED`. `MemoryPasskeyStore`, the new `PrismaPasskeyStore` and `SqlitePasskeyStore` implement it as a conditional update. `updateCounter` is deprecated and optional; a store without `compareAndSetCounter` is refused when `WebAuthnService` is built (`PasskeyStoreOutdatedError`, `PASSKEY_STORE_OUTDATED`).
  - **Legacy mixed-case emails (FA-070/D9).** `PrismaUserSource.findByEmail` matches case-insensitively on PostgreSQL and **refuses ambiguity**: two rows differing only in letter case throw the new `AccountEmailAmbiguousError` (`AUTH_EMAIL_AMBIGUOUS`, not exposed) instead of the canonical row winning; `create` refuses a case variant of an existing row (`EmailTakenError`, also for a `P2002` from a concurrent insert). `SqliteUserSource.findByEmail` refuses the same ambiguity instead of returning the oldest row. Both packages export `normalizeAuthUserEmails()` — lowercases lone mixed-case rows and reports the twins (`{ normalized, conflicts }`, `dryRun`); the SQLite one then builds the `NOCASE` unique index. On MySQL the insensitive probe is attempted once, then the exact (collation-insensitive) lookup is used.
  - **TOTP secret box (FA-H16 / BK-027).** Secrets are sealed as `bka2.<keyId>.<iv>.<tag>.<ct>`: AES-256-GCM with HKDF-SHA256 keys (was a bare SHA-256 of the key), a key id, and the user id bound as associated data (a ciphertext copied into another user's row does not open). `authPlugin({ mfaEncryption: { keys: [{ id, key }, …] } })` is a key ring — the first key seals, the others stay readable — and `auth.reencryptMfaSecret(userId)` re-seals a row under the active key. A stored value that is not an envelope is **refused** (`SecretUnreadableError`, `AUTH_SECRET_UNREADABLE`): a database write can no longer downgrade an encrypted TOTP secret to a plaintext one the writer knows. `SecretBox` is exported.
  - **auth-prisma schema:** new models `AuthAccountLink` (`auth_account_links`) and `AuthPasskey` (`auth_passkeys`), MySQL-safe (hashed primary keys, `BigInt` counter, JSON-text transports). The delegates are optional in `PrismaAuthClient`; a client without them throws `AuthModelMissingError` (`AUTH_PRISMA_MODEL_MISSING`) at first use of those stores. `authUser.findFirst` is no longer used. auth-sqlite's `migrate()` creates `auth_account_links` and `auth_passkeys` on existing databases.
  - **create-basalt:** the `--prisma` scaffold's schema includes the two new auth models.
  
  **Why major, and how to migrate:**
  
  - **MFA encryption.** Keys must be at least 32 bytes (`AUTH_SECRET_BOX_KEY_INVALID` otherwise), and rows written before (`v1:` envelopes, or plaintext) are refused. Upgrade with a temporary opt-in, re-encrypt, then remove it:
    ```ts
    authPlugin({ …, mfaEncryption: { keys: [{ id: '2026-09', key: NEW_KEY_32_BYTES }], legacy: { v1Keys: [OLD_MFA_ENCRYPTION_KEY], plaintext: true } } })
    for (const userId of usersWithMfa) await auth.reencryptMfaSecret(userId)
    // then drop `legacy`
    ```
    Setting both `mfaEncryption` and `mfaEncryptionKey` throws. Apps without MFA encryption are unaffected.
  - **Custom `PasskeyStore`s** must implement `compareAndSetCounter` (one `UPDATE … WHERE id = ? AND counter = ?` returning whether a row changed).
  - **OAuth:** configure a durable `accountLinks` store (`s.accountLinks`). Existing users are linked on their next login by verified email, as before; from then on a second IdP account claiming the same email gets `409 AUTH_ACCOUNT_LINK_CONFLICT`. Custom `Auth.socialLogin` callers should pass `identity: { provider, subject }`.
  - **auth-prisma:** add the `AuthAccountLink` and `AuthPasskey` models (copy from `@basaltkit/auth-prisma/schema.prisma` or `basalt prisma:sync`), then `prisma migrate dev --name auth_account_links_passkeys` — in every tenant schema with schema-per-tenant; on MySQL copy them from `@basaltkit/auth-prisma/schema.mysql.prisma` instead (`subject`, `credentialId` and `publicKey` are `@db.Text` there). Run `normalizeAuthUserEmails(prisma, { dryRun: true })`, then without `dryRun`, and merge any reported `conflicts` — until then those emails throw `AUTH_EMAIL_AMBIGUOUS`. Hand-written `PrismaAuthClient` stubs: `authUser.findMany` must honour `where.email` (`equals`/`mode`), `orderBy` and `take`.
  - **auth-sqlite:** run `normalizeAuthUserEmails(db)` on a legacy database with case-variant duplicates and merge the reported `conflicts`.
- e53db52: Security fixes from the framework audit, pass 2 (FA-051, FA-056, FA-058, FA-059, FA-H22, scrypt cost ceiling).
  
  - **`WebAuthnService.remove()` checks the owner (FA-051).** `remove(credentialId)` deleted any user's passkey by id. It is now `remove(userId, credentialId)` and throws `PASSKEY_NOT_FOUND` for an unknown id or one `userId` does not own (the same error for both).
  - **OIDC providers can be restricted to their email domains (FA-056).** A customer's IdP could assert `victim@other.com` with `email_verified` and log into that account. `oidcProvider` / `discoverOidcProvider` (and any `OAuthProvider`) accept `allowedEmailDomains` (and `allowAnyEmailDomain: true`); a login for another domain fails with `AUTH_OAUTH_EXCHANGE_FAILED` before an account is looked up. With more than one provider configured, every enterprise (OIDC) provider must declare one or the other — `OAuth` otherwise refuses to start with the new `OAuthProviderConfigError` (`AUTH_OAUTH_PROVIDER_CONFIG`), which also rejects duplicate provider names and malformed domains.
  - **Provider replies are validated (FA-058).** A profile without a string `sub`/`email` no longer logs into an account literally named `"undefined"`; the email must be a single-`@` address. An `openid` flow must return an `id_token`, whose `aud` (client id), `exp` and — when the provider declares an `issuer` — `iss` are now checked alongside the nonce (`googleProvider` declares Google's issuer; `discoverOidcProvider` uses the discovered one). Discovery refuses a document for another issuer or with non-`https:` endpoints (plain `http:` only to loopback). A non-JSON token-endpoint reply is `AUTH_OAUTH_EXCHANGE_FAILED` instead of a 500 `SyntaxError`, and every provider call has a deadline (`oauthPlugin({ timeoutMs })`, default 10 s). `oauthRoutes` carry `meta.rateLimit` (10/min per ip and route by default; `rateLimit: false` removes it).
  - **WebAuthn authentication hardening (FA-059).** `startAuthentication(sessionKey, userId)` now binds the challenge to `userId`: another user's passkey throws `WEBAUTHN_SUBJECT_MISMATCH` (step-up could be satisfied by any account). A non-integer `newCounter` from the verifier is refused instead of disabling clone detection for good. `MemoryWebAuthnChallengeStore.save()` purges expired entries in amortized O(1) instead of scanning the whole store.
  - **Two different API keys on one request are ambiguous (FA-H22).** A forged `Authorization: Bearer mk_…` used to shadow a valid `x-api-key` (→ 403). When both carriers are present and differ, `apiKeysPlugin` now answers `400 AUTH_APIKEY_AMBIGUOUS` (new `ApiKeyAmbiguousError`); the same key in both is accepted.
  - **The scrypt cost read from a stored hash is capped.** `ScryptPasswordHasher.verify()` returns `false` for a hash declaring more than N=2^20, r=32, p=16 or 512 MiB, or malformed parameters (it used to run — or throw — at whatever cost the row declared). The constructor refuses such parameters.
  
  **Why major, and how to migrate:**
  - `passkeys.remove(id)` → `passkeys.remove(userId, id)`, with `userId` from the authenticated session.
  - An `OAuth` setup with **several providers** that includes an `oidcProvider` / `discoverOidcProvider` without `allowedEmailDomains` now fails at startup: add `allowedEmailDomains: ['customer.com']` per IdP, or `allowAnyEmailDomain: true` for an IdP you fully control.
  - `discoverOidcProvider` now requires the discovery document's `issuer` to equal the configured one and `https:` endpoints; an `openid`-scoped provider must return an `id_token` with a matching `aud` and a future `exp`.
  - A step-up `startAuthentication(sessionKey, userId)` answered with another user's passkey now throws instead of returning that user.
  - Clients sending two different API keys get 400; send exactly one.
  - A `ScryptPasswordHasher` configured beyond the ceilings throws at construction.
- e54b7b1: Security fixes from the framework audit (FA-012, FA-013, FA-014, FA-042).
  
  - **An unset `NODE_ENV` is production (FA-013).** `Auth` used to apply its production defaults only on `NODE_ENV === 'production'`, while `@basaltkit/env` (and the docs) treat an unset `NODE_ENV` as production — so a deploy that forgot `NODE_ENV` booted with a short signing secret and minted session cookies without `Secure`. The 32-character secret floor (`AUTH_WEAK_SECRET`), the session cookie's `Secure` default and the OAuth binding cookie's `Secure`/`__Host-` default now use `isProductionEnvironment()` from `@basaltkit/core`: anything but an explicit `NODE_ENV=development` or `test` is production.
  - **An unreadable session cookie is anonymous, not a 500 (FA-012).** `sessionIdFromCookie()` threw a `URIError` on a malformed percent-encoding (`basalt_session=%E0%A4%A`); the enricher runs on every route, so any request carrying such a cookie — e.g. one tossed by a sibling subdomain — got `500` on public routes too. It now returns `null`.
  - **Throttle eviction no longer unlocks a locked account (FA-014).** When the in-memory `MemoryThrottleStore` is full it evicts the oldest *unlocked* entries; a locked identifier is only evicted when every tracked entry is locked (the memory bound stays absolute). `ThrottleStore.hit()` gains an optional third parameter, `limit` (the caller's budget), which `LoginThrottle` now passes; existing custom stores that ignore it keep working.
  - **JWT strings are no longer malleable (FA-042).** `verifyJwt()` rejects segments with characters outside the base64url alphabet and non-canonical signature encodings — `token + '!!!'` or a tweaked final character used to verify, defeating denylists or idempotency keyed on the exact token string.
  
  **Why major:** an app that runs without `NODE_ENV` (or with `staging`, etc.) and a secret shorter than 32 characters now fails to boot with `AUTH_WEAK_SECRET`, and its session / OAuth binding cookies now carry `Secure` (they are not sent over plain HTTP). Set `NODE_ENV=development` locally, use a secret of at least 32 characters (`secret({ minLength: 32 })` from `@basaltkit/env`), or pass `sessionCookie: { secure: false }` / `bindingCookie: { secure: false }` explicitly. Vitest sets `NODE_ENV=test`, so test suites are unaffected.

### Patch Changes

- e54b7b1: 502 errors no longer echo upstream detail to HTTP clients (framework audit, FA-041 follow-up).
  
  - `OAuthExchangeError` (`AUTH_OAUTH_EXCHANGE_FAILED`) quoted the provider's reply — `error_description`, an HTTP status, the discovery URL. It now sets `expose = false`: the client gets the code and `Bad gateway.`, the log keeps the full message.
  - `DriveHostNotAllowedError` (`DRIVE_HOST_NOT_ALLOWED`) named the host it refused to reach and why, which made every download route an oracle for internal host names. Same treatment; the message and `details` still reach the log, `drive:sync_failed` and the audit trail unchanged.
  
  Requires `@basaltkit/http` with `expose = false` support (same release).
- Updated dependencies [e54b7b1]
- Updated dependencies [e54b7b1]
- Updated dependencies [b69ea05]
- Updated dependencies [e53db52]
  - @basaltkit/core@1.5.0
  - @basaltkit/http@2.6.0

## 3.2.0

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

## 3.1.0

### Minor Changes

- b0cc59f: **auth** — MFA by policy, shared throttles, cookie-only logout, account routes.
  
  - `authPlugin({ requireMfa: true | (user, context) => boolean | Promise<boolean> })` refuses authenticated requests whose credential was not obtained with a second factor: `403 AUTH_MFA_ENROLLMENT_REQUIRED` (`MfaEnrollmentRequiredError`) or `403 AUTH_MFA_REQUIRED` (`MfaStepUpRequiredError`). Routes declaring `meta.mfa: false` are exempt (all `authRoutes()`, MFA enroll/activate/status); `meta.mfa: true` requires MFA on a single route (step-up). Off by default.
  - Access tokens carry an `amr` claim (`['pwd']`, `['pwd', 'mfa']`, `['fed', …]`), refresh rotation keeps it, cookie sessions carry it HMAC-signed in the session id (no store schema change), and the enricher exposes it as `ctx().amr`. `login()` / `socialLogin()` also return `amr`; `createSession(userId, { amr })` and `sessionAuth(id)` are new.
  - `ThrottleStore` interface with `MemoryThrottleStore` (default) and `RedisThrottleStore` (any ioredis-compatible client: `eval` + `del`; atomic Lua per attempt). `authPlugin({ throttleStore })` backs the default login/MFA, per-IP and email-request throttles across replicas; `new LoginThrottle({ store, namespace })` for explicit ones. With the default store `LoginThrottle` stays synchronous.
  - `POST /auth/logout` no longer requires `refreshToken`: an empty body ends the cookie (or `x-session-id`) session and expires the cookie. A cross-site cookie-only logout is refused with `403 AUTH_CSRF_REJECTED` (previously a cross-site request with a refresh token could also end the cookie session).
  - `authRoutes()`, `mfaRoutes()` and `oauthRoutes()` declare `meta.account: true` (+ `mfa: false`, except MFA disable); `ACCOUNT_META` is exported.
  
  **teams** — fix: `tenantMembershipPlugin` blocked invite acceptance and sign-in. It now skips routes declaring `meta.account: true` (the neutral account-route key): the auth account routes and `POST /team/invites/accept`, which now declares it. A non-member can sign in and accept an invitation on the company's tenant; tenant data routes stay members-only.

### Patch Changes

- Updated dependencies [b0cc59f]
- Updated dependencies [b0cc59f]
  - @basaltkit/core@1.3.2
  - @basaltkit/http@2.2.0

## 3.0.0

### Major Changes

- fb85c40: Security hardening (secure-by-default changes):
  
  - **API keys are bound to their tenant.** A key issued inside a tenant is refused (`403 AUTH_APIKEY_TENANT_MISMATCH`) on any request that resolves a different tenant, or none. Keys issued without a tenant are refused on tenant-scoped requests unless `apiKeysPlugin({ allowTenantlessKeys: true })`.
  - **API-key scopes are an upper bound.** A key without `*` can no longer act as its owner on `meta.auth`/`can`/`teamRole`/`audience` routes that declare no `meta.scopes` (opt-out: `allowNarrowKeysOnUnscopedRoutes: true`). New `meta.apiKey: false` makes a route session-only; `apiKeyRoutes()` and `mfaRoutes()` declare it, so a key can no longer mint, list or revoke keys, or change MFA.
  - **Social/SSO login** links to an existing account only when the provider verified the email (`SocialLinkRefusedError`). It honours the account's MFA (`MfaRequiredError`; explicit `mfa: 'skip'` opt-out on `socialLogin` / `oauthPlugin`). When it adopts an account whose email was never verified, it revokes that account's password, sessions, refresh tokens and MFA (`auth:social_account_adopted`).
  - **OAuth flows are browser-bound and single-use.** `oauthRoutes` sets an HttpOnly binding cookie, the signed `state` carries its hash, and the code exchange uses PKCE (S256) plus an OIDC nonce. `OAuth.authorizeUrl` now takes a `binding` (use the new `OAuth.authorize()`), and `OAuth.callback` requires it.
  - **Cookie-session CSRF check** in `authPlugin`: a cross-site/same-site, cookie-only, state-changing request is not authenticated (`403 AUTH_CSRF_REJECTED`). Configure it with `csrf: { trustedOrigins }`, or turn it off with `csrf: false`.
  - `enrollMfa` refuses an account whose MFA is already on (`MfaAlreadyEnabledError`), so re-enrolling can no longer switch MFA off without a code.
  - TOTP anti-replay and recovery-code consumption are atomic. `MfaStore` gains optional `consumeTotpStep` / `consumeRecoveryCode`, which the memory, SQLite and Prisma stores implement.
  - Login throttling reserves the attempt before verifying it, so parallel bursts cannot exceed the budget. `LoginThrottle` stores hashed keys and is bounded (`maxEntries`).
  - Auth route inputs are size-capped (email 254, password 1024, tokens 512). The public auth routes declare a default `meta.rateLimit` (`authRoutes({ rateLimit })` to tune or turn off). Reset and verification emails are throttled per account (`emailRequestThrottle`).
  - Emails are case-insensitive identities: `Auth` canonicalises them, and the memory, SQLite (NOCASE lookup and unique index) and Prisma (canonical storage and case-insensitive fallback lookup) stores match them case-insensitively.
  - `revokeAllTokens` also revokes refresh tokens and sessions. `refresh()` refuses tokens of deleted users, and a rotated token can no longer outlive a concurrent family revocation.
  - New security events: `auth:mfa_failed`, `auth:locked_out`, `auth:refresh_reused` and `auth:apikey_rejected`.

### Patch Changes

- Updated dependencies [fb85c40]
  - @basaltkit/http@2.1.0

## 2.2.0

### Minor Changes

- ad40683: Add optional API key expiration dates across the auth stores, routes, and management UI.

## 2.1.0

### Minor Changes

- Use HttpOnly session cookies for browser auth and keep the API-keys management page on same-origin session credentials instead of reading JWTs from localStorage. This keeps the browser flow aligned with the package security model and improves the UI error handling.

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

- 36ab1a1: `authRoutes()` accepts a password policy.
  
  The rule was `min(8)`, fixed, with no way to change it. Eight characters is the
  2012 minimum, and an application holding case files or medical records has every
  reason to ask for more — but the only way was to stop using these routes.
  
  One application instead reached into the route's Zod object and swapped the
  `password` field while preserving the rest. That works, and depends on the
  internal shape of a body it does not own: any change here breaks it silently,
  with no compile error.
  
  ```ts
  authRoutes({ password: { minLength: 12 } })
  
  // or the schema itself, for rules a length cannot express
  authRoutes({
    password: z.string().min(10).refine((p) => /[^a-zA-Z0-9]/.test(p), 'needs a symbol'),
  })
  ```
  
  It applies to `/auth/password/reset` as well as `/auth/register`. Covering
  register and leaving reset behind would let anyone walk a strong password back
  down to eight characters through "forgot password" — a loophole worse than
  having no option at all.
  
  The default stays `min(8)`: raising it would start rejecting passwords that
  already work.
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

## 1.8.0

### Minor Changes

- 104cfb3: Refresh-token reuse detection is now atomic — a compare-and-swap, not a read-then-write.
  
  **Advisory — this changes a store contract.** `Auth.refresh()` reads the record, checks `usedAt`, then calls `markUsed()`. The database stores implemented `markUsed` as an unconditional `UPDATE … WHERE token = ?`, so the check and the write were not one operation: two concurrent refreshes of the same token — the legitimate client and a thief racing it — could both read `usedAt = null` and both succeed. Rotation-reuse detection, the whole point of the family, never fired. Verified live: `Promise.allSettled([auth.refresh(t), auth.refresh(t)])` returned **two** valid token pairs.
  
  `AuthTokenStore.markUsed` and `RefreshTokenStore.markUsed` now return `Promise<boolean | void>`: `true` when *this* call consumed the token, `false` when someone else already had. The shipped stores do a conditional update (`WHERE token = ? AND used_at IS NULL`, `where: { token, usedAt: null }`) and report the row count. `Auth.refresh()` treats `false` as reuse — it revokes the family and throws `AUTH_REFRESH_REUSED`; `consumeToken()` (email verification, password reset) treats it as a spent token and throws `AUTH_TOKEN_INVALID`. The same race now resolves to exactly one winner and one `RefreshReusedError`.
  
  Returning `void` keeps the pre-CAS behaviour, so a **third-party store written against the old contract keeps compiling and working** — without the race protection. If you maintain one, make `markUsed` conditional and return whether it consumed the token.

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

## 1.7.0

### Minor Changes

- 59cf29c: `apiKeysPlugin` claims `meta.scopes` in the adapters' guarded-meta boot check.
  
  The plugin registered a guard enforcing `meta.scopes` but never claimed the key, so a scope-gated route in an app without `apiKeysPlugin` served with no scope check at all. It now claims it: the same route fails loud at boot when the plugin is missing. Requires `@basaltkit/http` with the extended key set.

### Patch Changes

- Updated dependencies [59cf29c]
  - @basaltkit/http@1.13.0

## 1.6.4

### Patch Changes

- a76d591: `authPlugin` claims `'auth'` in the `http:guarded-meta` bucket so the adapters' new boot check knows `meta.auth` is enforced. No API or behavior change in this package itself; apps that mount `meta.auth` routes *without* `authPlugin` now fail loud at boot (see the adapter releases).
- Updated dependencies [a76d591]
  - @basaltkit/http@1.12.0

## 1.6.3

### Patch Changes

- 3d09275: Depend on the neutral HTTP contract, not the Fastify adapter.
  
  The package imported `route`/`BasaltRoute`/`RouteGuard`/`RequestEnricher` through `@basaltkit/fastify`, which merely re-exports them from `@basaltkit/http` — but carries a hard `fastify` dependency. Imports now come straight from `@basaltkit/http`, and the runtime dependency swaps `@basaltkit/fastify` → `@basaltkit/http` (`@basaltkit/fastify` stays as a devDependency for the test suite). Express and Hono apps no longer install Fastify transitively through this package. No public API change — the symbols are byte-identical re-exports.

## 1.6.0

### Minor Changes

- c305a67: Security hardening from a deep adversarial audit of this release's new components.

  - **dashboard (CRITICAL):** `brandingStyleSheet`/`brandingCssVars` now strictly validate custom-property names and values and drop anything that could break out of the `<style>` element — closes a tenant-controlled stored-XSS/CSS-injection vector in the white-label shell. Analytics `subscriptionMrr` uses `Number.isFinite` so `NaN`/`Infinity` prices can't poison MRR.
  - **auth:** the WebAuthn registration challenge is now bound to its subject — `finishRegistration` throws `WEBAUTHN_SUBJECT_MISMATCH` unless the `userId` matches the one `startRegistration` was called with (prevents binding a passkey to another account), rejects a duplicate credential id (`PASSKEY_EXISTS`) instead of overwriting, namespaces registration vs authentication challenges, validates the credential id type, and the in-memory challenge store now purges expired entries + caps size. **`WebAuthnChallengeStore` now stores/returns `StoredChallenge` objects** (was a bare string).
  - **tenancy:** custom-domain `verify`/`instructions`/`remove` are now tenant-scoped (`DomainForbiddenError`); a shared `normalizeDomain` (lowercase/port/trailing-dot/IDNA) is used by registration, lookup AND the Host resolver; `MemoryDomainStore.add` rejects duplicates atomically; `verify(tenantId, domain, { force })` re-checks DNS and **revokes** on failure (dangling-domain defence); new `findByVerifiedDomain` helper wires only verified domains into `TenantSource.findByDomain`.
  - **prisma:** `readReplica` gains `extend` (apply the same extension to primary AND every replica — prevents an un-scoped replica leaking all tenants) and routes `$queryRaw`/`$queryRawUnsafe` to the **primary by default** (opt back in with `rawReadsOnReplica`). `ShardRouter` defensively copies its shards.
  - **http:** SSE `encodeSseEvent` strips CR/LF/NUL from `id`/`event` (event-stream injection) and splits `data` on all line terminators; `send()` now returns a boolean backpressure signal.
  - **core:** `renderDependencyGraph` escapes token descriptions so a label can't break out of / inject HTML into the Mermaid node.

### Patch Changes

- Updated dependencies [c305a67]
  - @basaltkit/core@1.1.1

## 1.5.0

### Minor Changes

- bad5a6a: WebAuthn / passkeys. `WebAuthnService` drives the full registration and
  authentication ceremonies — issuing challenges, assembling the browser options,
  storing credentials, single-use challenges and the signature-counter clone
  check — while delegating the actual cryptographic verification to a pluggable
  `WebAuthnVerifier` (implement it over `@simplewebauthn/server`, so the framework
  stays crypto-dependency-free). Ships `PasskeyStore` + `WebAuthnChallengeStore`
  (in-memory defaults), discoverable (usernameless) login, and `webauthnPlugin`
  binding the service under the `WEBAUTHN` token.

## 1.4.1

### Patch Changes

- 0dd7584: Document social login (OAuth/OIDC) in the package README: `oauthPlugin`,
  `oauthRoutes`, `googleProvider`/`githubProvider`/`oidcProvider`, the two routes
  per provider, the `OAUTH` token, `Auth.socialLogin`, the OAuth error codes, and a
  FAQ entry for the "redirect_uri is not associated" mismatch (callbackBaseUrl must
  be the app's base URL, not the full callback path).

## 1.4.0

### Minor Changes

- 6354c41: Add **OAuth / social login** (Google, GitHub) — OAuth 2.0 authorization-code flow, no SDK, cookieless.

  - `oauthPlugin({ secret, providers })` + `oauthRoutes({ callbackBaseUrl, successRedirect? })` register `GET /auth/oauth/:provider` (→ authorize redirect) and `GET /auth/oauth/:provider/callback` (verify state → exchange code → log in).
  - `googleProvider(...)` and `githubProvider(...)` prebuilt (GitHub reads the primary _verified_ email); bring your own via the `OAuthProvider` contract.
  - The CSRF `state` is HMAC-signed and stateless (no server storage). New accounts are created passwordless and matched by email; a verified email flips `emailVerified`.
  - New `Auth.socialLogin(email, { emailVerified })` primitive (find-or-create + issue tokens). Injectable `fetch`/clock for testing.

- edbf998: Add generic **OIDC** SSO on top of the OAuth flow: `oidcProvider({ authorizeUrl, tokenUrl, userInfoUrl, clientId, clientSecret })` for any OpenID Connect IdP (Okta, Azure AD / Entra ID, Auth0, Google Workspace, Keycloak), and `discoverOidcProvider({ issuer, clientId, clientSecret })` which resolves the endpoints from the IdP's `.well-known/openid-configuration`. Maps the standard `sub`/`email`/`email_verified`/`name` claims. (SAML 2.0 remains a separate, future integration.)

### Patch Changes

- Updated dependencies [2fb6c59]
  - @basaltkit/fastify@1.4.0

## 1.3.1

### Patch Changes

- MFA recovery codes now carry 80 bits of entropy (was 40) — a leaked recovery-code hash is no longer brute-forceable offline.

## 1.3.0

### Minor Changes

- TOTP anti-replay + per-IP login throttle, weak JWT-secret guard, opt-in access-token revocation (TokenVersionStore) and TOTP secret encryption at rest, and enumeration-safe registration.

## 1.2.0

### Minor Changes

- Security: **refresh tokens and session ids are now hashed at rest.** Both were persisted in plaintext, so a read of the refresh-token or session table could be replayed to hijack a live session. Only `sha256(value)` is now stored and looked up — the raw value exists solely in the client's cookie/token. Refresh tokens are hashed in the core (stores need no change); session stores hash the id they mint (see `@basaltkit/auth-sqlite` / `-prisma` 1.2.0), returning the raw id to the caller and echoing it back from `find`.

  **Upgrade note:** tokens and sessions issued before upgrading stop validating — every user is logged out once and must re-authenticate. No schema change (the same `token`/`id` columns now hold a 64-char hex hash).

## 1.1.0

### Minor Changes

- Security hardening (password reset, one-time tokens, login, hashing):
  - **A password reset now invalidates active server-side sessions**, not just refresh tokens. Previously a reset revoked refresh-token clients but left cookie/session logins alive, so a stolen session survived the reset. `SessionStore` gains an optional `deleteAllForUser(userId)` (implemented by the in-memory, sqlite and prisma stores) and `resetPassword` calls it. Custom stores should implement it to close the gap.
  - **One-time tokens (email verification, password reset) are stored hashed.** The token was persisted in plaintext, so a read of the token table let an attacker reset or verify any account with a live token. Only `sha256(token)` is now stored and looked up; the raw token exists solely in the user's emailed link. Any tokens issued before upgrading stop validating (they're short-lived — re-request).
  - **Login no longer leaks account existence via timing.** `attempt()` returned immediately for an unknown email while a real one paid the full hash cost — a timing oracle for enumeration. A miss now runs a dummy verify so both paths cost the same.
  - **Default scrypt cost raised** from N=2^14 to N=2^16 (r=8, p=1, ~64 MiB/hash), with `maxmem` set so higher-cost hashes derive and verify without hitting Node's default memory ceiling. Cost parameters are embedded per hash, so existing hashes keep verifying at their stored cost.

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

- f86b32d: Add API keys for programmatic, tenant-scoped access.

  - New `ApiKeys` service: `issue`, `verify`, `list`, `revoke`, `get`. The plaintext key (`mk_live_…`) is returned exactly once; only its SHA-256 hash and a short display prefix are stored.
  - New `apiKeysPlugin({ store?, header?, users? })`: an enricher that authenticates `Authorization: Bearer mk_…` (or the `x-api-key` header) onto `ctx().apiKey`, and a guard enforcing `meta.scopes` on routes (`*` grants all). Emits `auth:apikey_issued` / `auth:apikey_revoked` for audit.
  - New `apiKeyRoutes()`: `POST /apikeys`, `GET /apikeys`, `DELETE /apikeys/:id`, all requiring a logged-in user and scoped to the caller's tenant + user.
  - New store contract `ApiKeyStore` with `MemoryApiKeyStore`; `scopesSatisfy()` helper and `ScopeRequiredError` (403).
  - The existing JWT enricher now ignores `mk_`-prefixed bearers so keys and JWTs coexist on the same header.

- 43d3d4b: Add multi-factor authentication (TOTP) with recovery codes.

  - Self-contained RFC 6238 TOTP implementation (no dependencies): `generateTotpSecret`, `totp`, `verifyTotp` (constant-time, drift window), `otpauthUri` for QR codes, plus `base32Encode`/`base32Decode`. Verified against the RFC test vectors.
  - `Auth` methods: `enrollMfa` (returns secret + `otpauth://` URI), `activateMfa` (verifies a code, enables MFA, returns 10 single-use recovery codes shown once), `disableMfa`, `verifyMfaCode`, `isMfaEnabled`, `mfaStatus`.
  - Login integration is backward compatible: `login(email, password, mfaCode?)` gains an optional third argument. A correct password on an MFA account with no code throws `MfaRequiredError` (401 `AUTH_MFA_REQUIRED`) without counting as a failed attempt; a wrong code throws `MfaInvalidCodeError`. Recovery codes are single-use and stored only as SHA-256 hashes.
  - `mfaRoutes()`: `POST /auth/mfa/enroll`, `POST /auth/mfa/activate`, `GET /auth/mfa/status`, `POST /auth/mfa/disable` (all require a logged-in user). `POST /auth/login` accepts an optional `mfaCode`.
  - New `MfaStore` contract with `MemoryMfaStore`; emits `auth:mfa_enabled` / `auth:mfa_disabled`.

- 6c85cc8: Add email verification and password reset flows.

  - New `Auth` methods: `requestEmailVerification`, `verifyEmail`, `requestPasswordReset`, `resetPassword`, backed by a single-use `AuthTokenStore` (in-memory by default, pluggable).
  - New routes in `authRoutes()`: `POST /auth/verify/request`, `POST /auth/verify`, `POST /auth/password/forgot`, `POST /auth/password/reset`. The request/forgot routes always return `200` to prevent account enumeration.
  - Tokens are delivered out-of-band: `auth:verify_requested` and `auth:password_reset_requested` hooks carry the token so the app emails the link; it is never returned over HTTP.
  - A successful password reset revokes every refresh token for the user (logs all sessions out).
  - `PublicUser` now carries `emailVerified`. `UserSource` gains an optional `update()` and `RefreshTokenStore` an optional `revokeAllForUser()`; `MemoryUserSource`/`MemoryRefreshTokenStore` implement both.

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

### Minor Changes

- 94a01eb: Production hardening (M1 — secure by default):

  - `@basaltkit/fastify`: new `securityPlugin` (rate limiting with a pluggable store, CORS with allow-listing + preflight, and secure response headers — HSTS, nosniff, frame-deny, referrer-policy, COOP), and `healthPlugin` with distinct `/livez` (liveness) and `/readyz` (readiness, runs dependency checks → 503 when any fails).
  - `@basaltkit/env`: new `secret()` schema — fail-closed in production (required, rejects placeholder-looking values, enforces a minimum length) while keeping a `devDefault` for local runs.
  - `@basaltkit/auth`: brute-force lockout on `login()` via `LoginThrottle` (enabled by default, per-email rolling window, cleared on success; `loginThrottle: false` to disable).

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
