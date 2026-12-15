# @basaltkit/scim

## 0.2.0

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

## 0.1.0

### Minor Changes

- 596da41: New package: SCIM 2.0 provisioning (LexFirma L06). `scimPlugin({ directory })` + `scimRoutes()` serve `/Users`, `/Groups`, `/ServiceProviderConfig`, `/ResourceTypes` and `/Schemas` for an identity provider (Entra ID, Okta, Google) to create, update and deactivate the people of a tenant: filters (`parseScimFilter`, `matchesScimFilter`, `equalityOf`), PATCH as identity providers send it (`applyScimPatch`), paging capped at `maxResults`, `application/scim+json`, SCIM error bodies. Guarded by default by an API key with the `scim:provision` scope; passwords are never stored. Your storage behind a five-method `ScimDirectory` (`MemoryScimDirectory` for tests). Hooks `scim:user_created|updated|deleted` (with `deactivated`) and `scim:group_*`. Same routes on Fastify, Express and Hono.
