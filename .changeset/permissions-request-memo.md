---
'@basaltkit/permissions': minor
---

Within one HTTP request, `Gate` reads each user's grants from the store once per scope, instead of on every check. A `meta.can` guard plus five `gate.can()` calls used to cost about 30 store reads; now it costs 5.

- **Only for the current request.** Results are never shared between requests, users, scopes, tenants or Gates.
- **Outside an HTTP request it is off.** Queue jobs, CLI commands and `tenancy.run()` blocks read the store on every check, as before.
- **Writes through any Gate are seen at once.** `assignRole`, `removeRole`, `grantToRole`, `revokeFromRole`, `syncRole`, `grantToUser`, `grantTemporarily` and `delegate` clear it, even when they fail.
- **What is still evaluated on every check:** super-admin, policies, temporary grants and delegations. A failed read is never remembered.
- **Limit on reuse:** a remembered read is kept for at most 5 seconds, which matters for long requests such as SSE.
- **New `gate.clearRequestCache()`.** A write made straight on the store, or through your own repository, is now seen from the next request. Before, it was seen at the next check. Call `clearRequestCache()` after such a write if the same request must see it.
- **New `GateOptions.requestMemo`** (default `true`). Set it to `false` to read the store on every check, as before.
