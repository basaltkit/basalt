# @basaltkit/mailbox

## 0.3.0

### Minor Changes

- 3f508bf: LexFirma round 4:
  - `graphDriver` asks `getAccessToken({ forceRefresh: true })` once after a 401 and retries the request. Only a second refusal throws `MailboxAuthRequiredError`.
  - `graphDriver` now writes spaces in `$filter` as `%20`.
  - `inboundWebhookRoutes({ challenge: { verifyToken } })` accepts a function, so each tenant can have its own token.
  - `readXlsx` reads cells with a time-only format (`h:mm`, `[h]:mm:ss`) as `HH:MM:SS` instead of a date.

## 0.2.0

### Minor Changes

- 7ff731e: Beyond IMAP (LexFirma E19). `@basaltkit/mailbox/graph`: `graphDriver({ getAccessToken, user?, baseUrl? })` reads Microsoft 365 over the Graph API — a delta query per folder, each message's MIME as is, folders keyed by id with their roles, cursors that resume mid-page, an expired delta re-read with `reset`, links outside the Graph host refused. `MailboxAuthRequiredError` (`MAILBOX_AUTH_REQUIRED`) is thrown by both drivers when the account must be reconnected (IMAP authentication failure, Graph 401/403). Entries carry `serverId`. `syncMailbox` follows empty pages while the cursor moves (`maxEmptyPages`, default 20) instead of stopping at the first one.

## 0.1.0

### Minor Changes

- dc96b0e: New package: read a mailbox from a Basalt app. `syncMailbox()` reads new mail from the inbox and sent folder (or folders you choose) into your handler, keeping a cursor per folder in a two-method store: at-least-once, bounded per batch and per run, read-only on the server. `@basaltkit/mailbox/imap` provides `imapDriver()` on `imapflow` (optional peer): IMAP with a password or an OAuth2 access token (Gmail, Microsoft 365), TLS required unless `allowInsecure`. Messages are parsed on demand with `@basaltkit/inbound-mail`'s bounded parser.
