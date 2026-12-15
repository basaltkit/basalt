---
'@basaltkit/auth': minor
'@basaltkit/auth-saml': patch
---

`signInMethod` policy (LexFirma E14a): `createAuth({ signInMethod: (user, { method, provider }) => … })` is asked once at login, after the credentials checked out, whether this account may sign in this way — `password`, `social` (with the provider) or `saml`. A refusal is `403 AUTH_METHOD_NOT_ALLOWED` (`SignInMethodNotAllowedError`) and emits `auth:method_refused`, so a tenant that requires SSO can refuse passwords. `socialLogin` takes `via: { method, provider }`; the SAML plugin passes `{ method: 'saml' }`.
