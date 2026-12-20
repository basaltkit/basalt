---
'@basaltkit/auth-prisma': patch
---

`PrismaUserSource.update()` returns `null` for a user that does not exist, as the `UserSource` contract says, instead of letting Prisma's P2025 through (BK-024). `auth.setPassword()` on a missing account now answers 404 `AUTH_ACCOUNT_NOT_FOUND`, and a verification or reset whose account vanished answers `AUTH_TOKEN_INVALID`, instead of `DB_RECORD_NOT_FOUND`.
