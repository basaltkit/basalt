---
'@basaltkit/deploy': minor
---

A release or rollback re-creates a pm2 process started for another script (BK-022): pm2 keeps the command a process was created with, so after `runtime.pm2.script` changed, `restart --update-env` kept running the old one. The process's `args` from `pm2 jlist` are compared with `run <script>`; when pm2 does not report them, a restart stays the rule. The rollback docs now say the `.env` is not rolled back.
