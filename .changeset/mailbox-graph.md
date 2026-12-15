---
'@basaltkit/mailbox': minor
---

Beyond IMAP (LexFirma E19). `@basaltkit/mailbox/graph`: `graphDriver({ getAccessToken, user?, baseUrl? })` reads Microsoft 365 over the Graph API — a delta query per folder, each message's MIME as is, folders keyed by id with their roles, cursors that resume mid-page, an expired delta re-read with `reset`, links outside the Graph host refused. `MailboxAuthRequiredError` (`MAILBOX_AUTH_REQUIRED`) is thrown by both drivers when the account must be reconnected (IMAP authentication failure, Graph 401/403). Entries carry `serverId`. `syncMailbox` follows empty pages while the cursor moves (`maxEmptyPages`, default 20) instead of stopping at the first one.
