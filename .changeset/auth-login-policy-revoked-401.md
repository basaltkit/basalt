---
'@basaltkit/auth': minor
---

`authRoutes({ password })` no longer applies the password policy to `POST /auth/login` (only register and reset): an account whose password predates a stricter policy can sign in again, and a failed login no longer reveals the policy (BK-U17). Login keeps the 1024-character cap. A revoked access token (`revokeAllTokens`, password reset) is now `401 AUTH_TOKEN_INVALID` ("The token is invalid.") instead of the `400` of expired e-mail links (BK-U14).
