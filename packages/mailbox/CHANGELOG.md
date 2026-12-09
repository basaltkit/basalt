# @basaltkit/mailbox

## 0.1.0

### Minor Changes

- dc96b0e: New package: read a mailbox from a Basalt app. `syncMailbox()` reads new mail from the inbox and sent folder (or folders you choose) into your handler, keeping a cursor per folder in a two-method store: at-least-once, bounded per batch and per run, read-only on the server. `@basaltkit/mailbox/imap` provides `imapDriver()` on `imapflow` (optional peer): IMAP with a password or an OAuth2 access token (Gmail, Microsoft 365), TLS required unless `allowInsecure`. Messages are parsed on demand with `@basaltkit/inbound-mail`'s bounded parser.
