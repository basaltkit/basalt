---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': minor
---

`oauthRoutes({ onFailure })` / `samlRoutes({ onFailure })` (LexFirma): a `FederatedFailureHook` called with the error and `{ request, provider, tenantId }` for every 4xx failure of the OAuth callback or the SAML ACS, in the request's context — for the app's own trail — before `errorRedirect` answers. A returned string (letters, digits, `_ . : -`, at most 64) is the code the browser gets instead of the package's `AUTH_*`. Without `errorRedirect` it still runs and the JSON error is unchanged; a 5xx never reaches it; a hook that throws or returns a non-code is a 500. New exports `handleFederatedFailure`, `FederatedFailureHook`, `FederatedFailureInfo`.
