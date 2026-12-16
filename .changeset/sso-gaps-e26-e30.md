---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': minor
---

SSO gaps found adopting the package routes (LexFirma E26–E28, E30):
- `oauthRoutes({ errorRedirect })` / `samlRoutes({ errorRedirect })` (E27): a 4xx failure of the OAuth callback or the SAML ACS sends the browser back to the app with `#error=<code>` (a hash-router target such as `/#/sso` gets `?error=…`), instead of a JSON error; a 5xx still answers JSON.
- The OAuth callback accepts the provider's `?error=…` (E28): the `state` is checked and spent exactly as for a code, then `401 AUTH_OAUTH_DENIED` with `details.error` (`OAuthDeniedError`; `&provider_error=…` with `errorRedirect`). A callback with neither code nor error is `400 AUTH_OAUTH_CALLBACK_INVALID`. New `OAuth.denied()`.
- `POST /auth/saml/:provider/logout` answers `200 { url }` to a request that accepts `application/json` and not `text/html` (a SPA's `fetch`), instead of a cross-origin 302 it cannot follow (E26); `SamlProvider.logoutUrl` docs now say POST.
- `authRoutes({ session: false })` (E30): `/auth/login`, `/auth/login/mfa` and `/auth/login/redeem` hand out tokens only — no server session row nor cookie that a bearer-only client would never present. Default unchanged.
