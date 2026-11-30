---
'@basaltkit/deploy': patch
---

A `run`, `env` or `rollback` started from a terminal (by hand, cron or CI) now writes its run log too, with its runId in the lock — the deploy UI follows it like its own runs (Active run, Attach, Show its log). The terminal prints exactly what it did; the log holds what the deploy reports, the `.env`'s values redacted. A tool's streamed output stays on the terminal.
