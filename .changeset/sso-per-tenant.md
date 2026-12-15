---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': minor
---

SSO configured per tenant (LexFirma E12). `oauthPlugin({ providers })` and `samlPlugin({ providers })` take a function `({ tenantId }) => providers`, called for the current request's tenant and cached (`providersTtlMs`, default 60 s; `invalidate(tenantId)`); the new `OAUTH_SERVICES` / `SAML_SERVICES` tokens give `await current()` for fixed and per-tenant providers alike, and the routes use them. A per-tenant OAuth `state` is bound to its tenant (`OAuthOptions.stateScope`), and consumed states, SAML request ids and consumed assertions are shared across tenant instances. `discoverOidcConfig()` returns the checked endpoints to store (`oidcProvider(stored)`), with extra accepted `issuers`. SAML providers take `idpIssuer` and `audience`; `samlSpMetadata({ issuer, callbackUrl })` writes SP metadata before the IdP exists. `PerTenant` is exported for other per-tenant services.
