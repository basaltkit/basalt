---
'@basaltkit/auth': minor
'@basaltkit/signatures': minor
---

One-time codes for non-users (LexFirma E14b). `@basaltkit/auth`: `new OneTimeCodes({ store?, secret?, ttl?, length?, maxAttempts? })` — `issue(subject)` / `verify(subject, code)`, keyed hash only, single-use (race-safe), expiring, burnt after `maxAttempts`; `MemoryOneTimeCodeStore` and the `OneTimeCodeStore` contract. `@basaltkit/signatures`: `signingRoutes({ otp: { codes, send, channel? } })` requires a code sent by `POST :token/code` before `POST :token/sign` (`400 SIGNATURE_CODE_INVALID`), records `secondFactor` in the evidence, and reports `codeRequired` on the signer's page.
