---
'@basaltkit/auth': minor
---

`auth.loginLockout(email, { tenantId? })` and `auth.unlockLogin(email, { tenantId? })` read and clear an account's login lock, `loginThrottleKey()` returns the key the login uses, and `LoginThrottle.status(key)` reports a key's window without counting (LexFirma). Since 5.14 (BK-004) the lockout key carries the request's tenant, so a console calling `throttle.reset(email)` / `assertAllowed(email)` with the bare email no longer reached a tenant's lock. In an app without tenancy only the email is passed; with tenancy the current tenant applies unless `tenantId` names one (`null` = the central plane). `auth.unlockLogin()` emits `auth:login_unlocked`.
