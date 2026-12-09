---
'@basaltkit/mailer': minor
'@basaltkit/mailer-smtp': minor
---

Attachments. `Envelope` gains `attachments?: { filename, content: Uint8Array | string, contentType? }[]`; on `ResolvedMail` they arrive as base64 (`ResolvedAttachment`), so a message sent through `useQueue()` survives the job payload's JSON. Every built-in driver forwards them — Resend and SES v2 (`Message.Attachments`) as base64, Mailgun as `multipart/form-data`, SMTP as bytes — and the `log` driver prints name, type and size only. The header-injection guard now also checks attachment filenames (no line breaks, no path separators) and content types (`MailHeaderInjectionError`, `field: 'attachment'`). New export `attachmentSize()`. Messages without attachments are unchanged: `attachments` is omitted, not `[]`.
