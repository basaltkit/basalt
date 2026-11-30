---
'@basaltkit/deploy': minor
---

`notify` (RFC 0011 phase 1): Slack, Teams or a signed webhook hear when a run starts and how every release ends (ok, failed, rolled back, …). The config names keys of `<state dir>/deploy.env` (or the environment), never URLs; a notification is best effort and never fails a deploy. `basalt-deploy notify [--event=<e>]` sends a test to every target.
