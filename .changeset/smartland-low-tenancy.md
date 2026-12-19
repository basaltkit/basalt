---
'@basaltkit/tenancy': minor
---

Tenant record dates (SmartLand BK-016): `tenancy.create()` stamps `createdAt` (a value passed in is kept, for imports) and every write tenancy makes stamps `updatedAt`, as ISO 8601 strings. New `tenancy.update(id, patch)` merges a patch into the stored record, keeps `id` and `createdAt`, refuses an unknown status, and emits `tenancy:updated`; a source without `save` throws `TenantUpdateUnsupportedError`.
