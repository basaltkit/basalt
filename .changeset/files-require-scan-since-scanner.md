---
'@basaltkit/files': minor
---

`requireScan: { since: 'scanner' }` gates every upload made while a `scanner` is configured, without the app having to store the date the antivirus was switched on.

- Each such upload is marked `metadata.scan: { pending: true }` until its verdict.
- A file stored before there was a scanner carries no mark, so it is served until a scan reports it not clean.
- This mode needs a `scanner`.
