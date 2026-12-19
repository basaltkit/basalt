---
'@basaltkit/auth': minor
---

`auth.setPassword()` for an account that does not exist throws `AuthAccountNotFoundError` (404 `AUTH_ACCOUNT_NOT_FOUND`) instead of `AUTH_TOKEN_INVALID`, which reads as the caller's own credentials being bad and could sign the administrator out.
