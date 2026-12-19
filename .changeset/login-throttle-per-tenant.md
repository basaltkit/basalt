---
"@basaltkit/auth": minor
---

**The login lockout is per tenant (BK-004).** The per-account throttle used the canonical email as its only key. With a schema or database per tenant the same address is a different account in each tenant, so failed logins in one tenant locked the same address out of every other tenant (a cross-tenant DoS). When the request has a tenant (`ctx().tenant?.id`), the key is now the tenant plus the email, for password logins and for MFA codes. The central plane keeps the bare email; the per-IP budget stays global.

**A disabled account's held credentials answer 401.** `canSignIn` refusing a bearer token, a session or a refresh token now answers `401 AUTH_ACCOUNT_DISABLED` instead of 403, so clients treat it as a session that ended and go back to login rather than showing "forbidden". Login, social login and `createSession()` still answer 403. `AccountDisabledError` takes the status (`new AccountDisabledError(401)`), and `auth.assertCanSignIn(user, { status: 401 })` checks a held credential from your own code.

**Breaking in a minor, by decision:** a client that matched `403 AUTH_ACCOUNT_DISABLED` on authenticated requests should match the code, not the status. An app that remapped that 403 to 401 can drop the mapping.
