---
'@basaltkit/mailbox': minor
'@basaltkit/http': minor
'@basaltkit/exports-xlsx': minor
---

LexFirma round 4:
- `graphDriver` asks `getAccessToken({ forceRefresh: true })` once after a 401 and retries the request. Only a second refusal throws `MailboxAuthRequiredError`.
- `graphDriver` now writes spaces in `$filter` as `%20`.
- `inboundWebhookRoutes({ challenge: { verifyToken } })` accepts a function, so each tenant can have its own token.
- `readXlsx` reads cells with a time-only format (`h:mm`, `[h]:mm:ss`) as `HH:MM:SS` instead of a date.
