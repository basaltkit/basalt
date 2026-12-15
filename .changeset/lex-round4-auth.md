---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': minor
'@basaltkit/scim': minor
---

LexFirma round 4:
- `OAuthProvider.mfa` / `oidcProvider({ mfa })` sets MFA per provider, over the plugin's `mfa`.
- `discoverOidcEndpoints({ issuer })` checks an issuer without client credentials.
- `PerTenant({ key })` and `oauthPlugin` / `samlPlugin({ providersKey })` add the host or a settings version to the per-tenant cache key. `invalidate(tenantId)` drops every variant.
- A new route meta, `apiKey: 'required'`, answers a request without a valid API key with 401 `AUTH_APIKEY_REQUIRED` and `WWW-Authenticate: Bearer`.
- `scimRoutes` declares `apiKey: 'required'`, so a request without a key now gets 401 instead of 403. It also takes `baseUrl`, a string or a function of the request, for `meta.location` behind a proxy.
