---
'@basaltkit/deploy': minor
---

`policy` (RFC 0011 phase 2): freeze periods and deploy windows (preflight), the incoming commit green on GitHub (`requireChecks`) or signed (`requireSigned`, checked before the merge), and a typed confirmation (`confirm`, `--yes=<app>` without a terminal). A refusal is a `policy.*` preflight error and changes nothing; `run --override="<reason>"` goes through, recorded as the release's `override` and notified. A rollback is never stopped by time. `plan` reports the same, and its result carries `confirm` for the UI.
