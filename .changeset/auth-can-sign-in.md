---
'@basaltkit/auth': minor
---

`canSignIn` policy for disabled accounts (BK-U13). `createAuth({ canSignIn: (user) => user.status === 'active' })` is asked on password, social and SSO login, refresh, `createSession()` and every request carrying a bearer token or a session. A refused account gets `403 AUTH_ACCOUNT_DISABLED` (`AccountDisabledError`, exported); a refused refresh also revokes the token family. `auth.canSignIn(user)` / `auth.assertCanSignIn(user)` run the same check. No policy, no change.
