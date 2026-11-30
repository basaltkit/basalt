---
'@basaltkit/deploy': minor
---

An audit you can prove (RFC 0011 phase 3): every release and hold is appended to `<state dir>/audit.log`, each line hashed and chained to the one before; `basalt-deploy audit [--verify] [--format=csv|json] [--since=<date>]` lists, verifies and exports it (CSV cells neutralised against formulas). With `ExposeAuthInfo yes` in sshd, the SSH key fingerprint that opened the session is recorded as the release's `key`. With `audit.syslog`, each syslog line carries `chain=<16 hex>`, the log's head, as an anchor off the server.
