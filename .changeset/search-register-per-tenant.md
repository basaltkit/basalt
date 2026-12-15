---
'@basaltkit/search': minor
---

`searchPlugin({ registerIndexes: 'per-tenant' })` is for an index that lives in each tenant's own schema or database, such as `search-postgres` over a schema-per-tenant client.

- Nothing is registered at boot.
- Each tenant's indexes are registered inside its own context the first time that tenant uses search in the process. A failure is retried on the next call.
- `search.registerIndexes()` registers them on demand, in the current context, for example from a provisioning hook.
- The default, `'boot'`, is unchanged.
