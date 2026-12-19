---
"@basaltkit/auth": minor
---

**Password hashes are upgraded at login (BK-001).** `PasswordHasher` gains an optional `needsRehash(hash)`, and `ScryptPasswordHasher` implements it: it is `true` for a hash made with other parameters or by another scheme. When a login's password checks out and the hash is outdated, `Auth` stores a fresh hash (`users.update`) and emits `auth:password_rehashed`; a failing write never fails the login. The new `legacyVerifiers` option verifies hashes from a previous stack: `bcryptVerifier(bcrypt.compare)` takes the app's own bcrypt library (Basalt ships none). Such a login moves the account to the main hasher. `auth.needsRehash(hash)` exposes the check.

**Choose which auth routes to serve, and where (BK-007).** `authRoutes({ only })` keeps some groups — `'register' | 'login' | 'session' | 'verify' | 'password'` — so an app no longer filters the list by URL. `authRoutes({ basePath: '/api/auth' })` and `mfaRoutes({ basePath })` serve the routes under another path than `/auth`.

**An administrator can set a password (BK-009).** `auth.setPassword(userId, password, { revokeSessions?, policy? })` checks the password against the policy (default `min(8)`, or the `policy` you pass), throws `PasswordPolicyError` (`400 AUTH_PASSWORD_POLICY`) when the policy refuses it, revokes the account's sessions and tokens unless `revokeSessions: false`, and emits `auth:password_set`. `passwordSchema(policy)` is exported.
