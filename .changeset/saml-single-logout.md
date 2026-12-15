---
'@basaltkit/auth-saml': minor
'@basaltkit/auth': minor
---

SAML single logout (SLO). A provider with `logoutUrl` and `logoutCallbackUrl` (and usually `privateKey`, to sign this app's logout messages) gets:

- `POST /auth/saml/:provider/logout`: the signed-in user's sessions and refresh tokens end here, then a 302 to the IdP with a signed LogoutRequest.
- `GET|POST /auth/saml/:provider/slo`:
  - an IdP LogoutRequest ends every session of the account it names, then sends the browser back with the LogoutResponse;
  - the IdP's LogoutResponse to our request goes to `logoutRedirect`, or answers 204.
- Every logout message must be signed. A Redirect-binding message without a signature is refused, although node-saml alone accepts it. The `allowedEmailDomains` check applies.
- `Saml.logoutUrl()`, `Saml.singleLogout()`, `SamlSingleLogoutUnavailableError` (404 `AUTH_SAML_SLO_UNAVAILABLE`).
- `@basaltkit/auth`: `auth.revokeAllTokensForEmail(email)`.
