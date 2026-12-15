---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': minor
---

SSO for tenants on their own domains, without tokens in a URL.

- **Callback per domain.** `oauthRoutes({ callbackBaseUrl })` also accepts a function of `{ host, tenantId }`. It returns the base for this request, after the app checks the host against that tenant's domains, or `undefined` to refuse with 400 `AUTH_CALLBACK_HOST_REFUSED`. Both legs of the login resolve it the same way, so the redirect_uri matches.
- **Redirect paths.** `successRedirect` and `mfaRedirect` (OAuth and SAML) may be paths such as `/sso/done`, which stay on the host the login came back to.
- **`delivery: 'code'` (OAuth and SAML).** The browser lands on `successRedirect` with `#login_code=…` instead of `#access_token=…&refresh_token=…`:
  - the code is single-use, lives 60 s, is sealed with AES-256-GCM and is bound to the browser by an HttpOnly cookie;
  - the new `POST /auth/login/redeem` in `authRoutes()` trades it once for `{ user, accessToken, refreshToken }` and a session;
  - a code without its cookie, spent or forged gets 400 `AUTH_TOKEN_INVALID`;
  - in code: `auth.createLoginHandoff()` / `auth.redeemLoginHandoff()`.
- The new token purpose `login_handoff` is a plain string in the existing token stores. No migration is needed.
