# @basaltkit/auth-saml

## 4.7.0

### Minor Changes

- 3e0bbf8: `onFailure` that throws, or returns something that is not a code, no longer fails the request with a 500: it is logged (`console.error`, with the provider, tenant and failure code) and the failure is answered as if there were no hook — `errorRedirect` with the package's `AUTH_*` code, or the JSON error. The browser came from the IdP; a bug in the app's trail must not leave the person on a JSON page.
- dce7fca: `oauthRoutes({ onFailure })` / `samlRoutes({ onFailure })` (LexFirma): a `FederatedFailureHook` called with the error and `{ request, provider, tenantId }` for every 4xx failure of the OAuth callback or the SAML ACS, in the request's context — for the app's own trail — before `errorRedirect` answers. A returned string (letters, digits, `_ . : -`, at most 64) is the code the browser gets instead of the package's `AUTH_*`. Without `errorRedirect` it still runs and the JSON error is unchanged; a 5xx never reaches it; a hook that throws or returns a non-code is a 500. New exports `handleFederatedFailure`, `FederatedFailureHook`, `FederatedFailureInfo`.

## 4.6.0

### Minor Changes

- 5c8a08a: `mfa: 'provider'` (LexFirma E29): a federated login (OAuth/OIDC per provider or on `oauthPlugin`, `SamlProvider.mfa`, `socialLogin`) can declare that the IdP enforces its own second factor and have it count as the session's — no local code is asked and `amr` is `['fed', 'mfa']`, so `requireMfa` guards and step-up checks accept it (and it survives refresh). `mfa: 'skip'` is unchanged: no code asked, `amr` stays `['fed']`. New exported type `SocialMfa`.
- e8a5af6: SSO gaps found adopting the package routes (LexFirma E26–E28, E30):
  - `oauthRoutes({ errorRedirect })` / `samlRoutes({ errorRedirect })` (E27): a 4xx failure of the OAuth callback or the SAML ACS sends the browser back to the app with `#error=<code>` (a hash-router target such as `/#/sso` gets `?error=…`), instead of a JSON error; a 5xx still answers JSON.
  - The OAuth callback accepts the provider's `?error=…` (E28): the `state` is checked and spent exactly as for a code, then `401 AUTH_OAUTH_DENIED` with `details.error` (`OAuthDeniedError`; `&provider_error=…` with `errorRedirect`). A callback with neither code nor error is `400 AUTH_OAUTH_CALLBACK_INVALID`. New `OAuth.denied()`.
  - `POST /auth/saml/:provider/logout` answers `200 { url }` to a request that accepts `application/json` and not `text/html` (a SPA's `fetch`), instead of a cross-origin 302 it cannot follow (E26); `SamlProvider.logoutUrl` docs now say POST.
  - `authRoutes({ session: false })` (E30): `/auth/login`, `/auth/login/mfa` and `/auth/login/redeem` hand out tokens only — no server session row nor cookie that a bearer-only client would never present. Default unchanged.

## 4.5.0

### Minor Changes

- c3986a8: SAML single logout (SLO). A provider with `logoutUrl` and `logoutCallbackUrl` (and usually `privateKey`, to sign this app's logout messages) gets:
  
  - `POST /auth/saml/:provider/logout`: the signed-in user's sessions and refresh tokens end here, then a 302 to the IdP with a signed LogoutRequest.
  - `GET|POST /auth/saml/:provider/slo`:
    - an IdP LogoutRequest ends every session of the account it names, then sends the browser back with the LogoutResponse;
    - the IdP's LogoutResponse to our request goes to `logoutRedirect`, or answers 204.
  - Every logout message must be signed. A Redirect-binding message without a signature is refused, although node-saml alone accepts it. The `allowedEmailDomains` check applies.
  - `Saml.logoutUrl()`, `Saml.singleLogout()`, `SamlSingleLogoutUnavailableError` (404 `AUTH_SAML_SLO_UNAVAILABLE`).
  - `@basaltkit/auth`: `auth.revokeAllTokensForEmail(email)`.

## 4.4.0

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

## 4.3.0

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

## 4.2.0

### Minor Changes

- 6fdc0fa: MFA after an SSO login (LexFirma round 3). When an OAuth or SAML login reaches an account that has MFA, `MfaRequiredError` now carries a single-use, five-minute `challenge` (also in `details.challenge`), because the callback cannot ask for a code and the provider's answer cannot be replayed. Exchange it with `auth.completeMfaChallenge(challenge, code)` or the new `POST /auth/login/mfa` route in `authRoutes()`. A wrong code keeps the challenge, with the password-login throttle; a right one spends it and links the identity. `oauthRoutes` and `samlRoutes` take `mfaRedirect`, which sends the browser to a code page with `#mfa_challenge=…`. `SamlProvider` gets `mfa: 'required' | 'skip'` per IdP. A password login still answers with no challenge.

### Patch Changes

- Updated dependencies [6fdc0fa]
  - @basaltkit/http@3.4.1

## 4.1.0

### Minor Changes

- 0c88a29: SSO configured per tenant (LexFirma E12). `oauthPlugin({ providers })` and `samlPlugin({ providers })` take a function `({ tenantId }) => providers`, called for the current request's tenant and cached (`providersTtlMs`, default 60 s; `invalidate(tenantId)`); the new `OAUTH_SERVICES` / `SAML_SERVICES` tokens give `await current()` for fixed and per-tenant providers alike, and the routes use them. A per-tenant OAuth `state` is bound to its tenant (`OAuthOptions.stateScope`), and consumed states, SAML request ids and consumed assertions are shared across tenant instances. `discoverOidcConfig()` returns the checked endpoints to store (`oidcProvider(stored)`), with extra accepted `issuers`. SAML providers take `idpIssuer` and `audience`; `samlSpMetadata({ issuer, callbackUrl })` writes SP metadata before the IdP exists. `PerTenant` is exported for other per-tenant services.

### Patch Changes

- b0226cd: `signInMethod` policy (LexFirma E14a): `createAuth({ signInMethod: (user, { method, provider }) => … })` is asked once at login, after the credentials checked out, whether this account may sign in this way — `password`, `social` (with the provider) or `saml`. A refusal is `403 AUTH_METHOD_NOT_ALLOWED` (`SignInMethodNotAllowedError`) and emits `auth:method_refused`, so a tenant that requires SSO can refuse passwords. `socialLogin` takes `via: { method, provider }`; the SAML plugin passes `{ method: 'saml' }`.
- Updated dependencies [0c88a29]
  - @basaltkit/http@3.4.0

## 4.0.0

### Major Changes

- 86fea74: `@basaltkit/auth` becomes a **peer dependency** (`^5`), and `@basaltkit/http` moves to `^3`. `samlPlugin` resolves the app's `AUTH` binding from the container; a token is a module-local symbol, so a second copy of `@basaltkit/auth` (what a plain dependency allowed when the app sat on another major) fails the boot with a missing binding. Install `@basaltkit/auth` 5 in the app (you already have it) and upgrade together with `@basaltkit/http` 3. No API change.

### Patch Changes

- Updated dependencies [a847de8]
- Updated dependencies [51fd60c]
- Updated dependencies [0d6e137]
- Updated dependencies [14181b0]
- Updated dependencies [24c317b]
  - @basaltkit/auth@5.0.0
  - @basaltkit/http@3.0.0

## 3.0.0

### Major Changes

- e53db52: Security fixes from the framework audit, pass 2 (FA-057, FA-060).
  
  - **SAML logins are bound to the browser that started them (FA-057, login CSRF).** The ACS consumed any valid `SAMLResponse`, so an attacker could start a login in their own browser and auto-POST the resulting response from a victim's browser, logging the victim into the attacker's account. New `Saml.authorize(name)` returns `{ url, binding }` and sends `samlRelayStateFor(binding)` (its SHA-256) as the `RelayState`; `Saml.consume(name, body, { binding })` refuses a response whose `RelayState` does not match. `samlRoutes` keep the binding in an HttpOnly `__Host-basalt_saml` cookie (`SameSite=None; Secure`, as the IdP returns with a cross-site POST; `bindingCookie: { secure?, maxAgeSeconds? }`). Enforced with `validateInResponseTo: 'always'` (the default); `bindToBrowser: false` opts out.
  - **node-saml errors are a 400 (FA-057).** Every error `validatePostResponseAsync` throws (malformed XML, bad signature, unknown `InResponseTo`, encrypted assertion…) is now `AUTH_SAML_RESPONSE_INVALID` instead of a 500.
  - **Hardening (FA-060).** A configured `emailAttribute` is now the only email source (no silent fallback to other claims or the NameID). New per-provider `wantAuthnResponseSigned` (default `true`; `false` for IdPs that sign only the assertion) and `acceptedClockSkewMs` (at most 5 min). `RelayState` is capped at 1024 characters, and the login and ACS routes carry `meta.rateLimit` (10/min per ip and route by default; `samlRoutes({ rateLimit: false })` removes it).
  
  **Why major, and how to migrate:** with the default options, `Saml.consume()` now requires the browser binding. `samlRoutes()` handle it for you. Custom routes must start the login with `saml.authorize(name)`, keep `binding` where only that browser can present it (an HttpOnly cookie that survives a cross-site POST), and pass it to `saml.consume(name, body, { binding })` — or set `bindToBrowser: false` to keep the old behaviour. The login route no longer forwards a caller-supplied `RelayState` while binding is on (the slot carries the binding). A provider with `emailAttribute` whose assertions lack that attribute (and used to fall back to `email`/NameID) is now refused — fix the attribute name.
- b69ea05: SAML responses signed with SHA-1 are refused by default (framework audit FA-060).
  
  node-saml 5 verifies XML-DSig with any algorithm xml-crypto supports, SHA-1 included, and has no verification-side option to restrict it. `Saml.consume()` now parses the `SAMLResponse` (with the same `@xmldom/xmldom` parser node-saml uses) before handing it to node-saml and requires every `SignatureMethod` and `DigestMethod` — the envelope signature and the nested assertion signature, in any namespace prefix — to use an allowlisted algorithm. Default: RSA-SHA256/384/512 and ECDSA-SHA256/384/512 signatures over SHA-256/384/512 digests (exported as `DEFAULT_SAML_SIGNATURE_ALGORITHMS` / `DEFAULT_SAML_DIGEST_ALGORITHMS`). Anything else, a `SignatureMethod`/`DigestMethod` without an `Algorithm`, or a response carrying a DOCTYPE / entity declarations is a `400 AUTH_SAML_RESPONSE_INVALID`.
  
  New per-provider options: `allowSha1: true` (legacy opt-in, adds `rsa-sha1` / `ecdsa-sha1` and the `sha1` digest), `signatureAlgorithms` and `digestAlgorithms` (algorithm URI lists replacing the defaults; an empty or invalid list fails at boot with `AUTH_SAML_PROVIDER_CONFIG`). New exports `samlAlgorithmPolicy(provider)` and `assertSamlResponseAlgorithms(samlResponse, policy)` (for a custom `createClient`). The node-saml client is now configured with `signatureAlgorithm: 'sha256'` and `digestAlgorithm: 'sha256'` for what this SP signs (node-saml's default is SHA-1).
  
  **Why major, and how to migrate:** an IdP that still signs with SHA-1 (older AD FS / Shibboleth configurations) now fails every login with `AUTH_SAML_RESPONSE_INVALID`. Switch the IdP to SHA-256 (recommended), or set `allowSha1: true` on that provider until it can. The check also runs in front of an injected `createClient`, so test stubs must post a well-formed (base64) XML `SAMLResponse`.

### Patch Changes

- Updated dependencies [e54b7b1]
- Updated dependencies [b69ea05]
- Updated dependencies [e53db52]
- Updated dependencies [e54b7b1]
- Updated dependencies [e54b7b1]
- Updated dependencies [e54b7b1]
- Updated dependencies [b69ea05]
- Updated dependencies [e53db52]
  - @basaltkit/auth@4.0.0
  - @basaltkit/core@1.5.0
  - @basaltkit/http@2.6.0

## 2.0.0

### Major Changes

- fb85c40: Security hardening (secure-by-default changes):
  
  - Each SAML provider can be restricted to the email domains it may assert (`allowedEmailDomains`); with more than one provider the list is required at boot (explicit opt-out: `allowAnyEmailDomain: true`), so one customer's IdP can no longer log in as another customer's users.
  - `validateInResponseTo` now defaults to `'always'` (unsolicited / IdP-initiated responses are refused unless you opt in with `'ifPresent'`), and consumed assertion ids are kept in a single-use `assertionReplayCache` so a captured response cannot be re-posted.
  - The `@node-saml/node-saml` peer range is raised to `^5.1.0`, and the plugin refuses to boot on older releases with known signature-bypass vulnerabilities.

### Patch Changes

- Updated dependencies [fb85c40]
- Updated dependencies [fb85c40]
  - @basaltkit/auth@3.0.0
  - @basaltkit/http@2.1.0

## 1.2.1

### Patch Changes

- Updated dependencies [36ab1a1]
- Updated dependencies [36ab1a1]
- Updated dependencies [d5ca076]
  - @basaltkit/auth@2.0.0
  - @basaltkit/http@2.0.0

## 1.2.0

### Minor Changes

- 104cfb3: SAML responses are now bound to an AuthnRequest this SP issued — assertion replay is rejected by default.
  
  **Advisory — this tightens a default.** `defaultCreateClient` set `wantAssertionsSigned: true` but left node-saml's `validateInResponseTo` at its library default of `never`. With no request-id cache, a captured `SAMLResponse` can be replayed for as long as its `NotOnOrAfter` window lasts, and nothing binds the response to the login the user actually started. The default is now `'ifPresent'`: a response carrying an `InResponseTo` must match an outstanding, not-yet-consumed AuthnRequest.
  
  The request ids live in `cacheProvider` — node-saml's **in-process** cache unless you supply one. On a multi-replica deployment without sticky sessions, a login started on one replica and returning to another will now fail with `AUTH_SAML_RESPONSE_INVALID`. Two remedies: pass a shared `cacheProvider` (Redis, your database — the `SamlCacheProvider` interface is exported), or opt out explicitly with `validateInResponseTo: 'never'` and accept the replay window.
  
  `samlClientConfig(provider, options)` is exported so the security-relevant defaults can be asserted without constructing a real client.

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
- Updated dependencies [104cfb3]
- Updated dependencies [104cfb3]
  - @basaltkit/auth@1.8.0
  - @basaltkit/http@1.14.0
  - @basaltkit/core@1.3.1

## 1.1.0

### Minor Changes

- 2fb6c59: **SAML 2.0 SSO** + cross-adapter form-body support.

  - New **`@basaltkit/auth-saml`** package: SP-initiated SAML 2.0 login built on the vetted `@node-saml/node-saml` XML-DSig library (no hand-rolled crypto), plugging validated assertions into `Auth.socialLogin`. `samlPlugin({ providers })` + `samlRoutes()` add `/auth/saml/:provider/login`, `…/acs` and `…/metadata`. Adapter-agnostic.
  - **Fastify and Express adapters now parse `application/x-www-form-urlencoded`** into the request body (Hono already did), so the SAML ACS POST — and HTML form submissions in general — work on any adapter.

### Patch Changes

- Updated dependencies [6354c41]
- Updated dependencies [edbf998]
- Updated dependencies [90e48fe]
  - @basaltkit/auth@1.4.0
  - @basaltkit/http@1.5.0
