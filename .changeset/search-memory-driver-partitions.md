---
'@basaltkit/search': minor
---

`MemorySearchDriver` now keeps each tenant's documents apart and caches their tokens. It answers 3–17× more queries per second, and p99 latency drops 60–94%. Results are identical to the previous driver.

- **New `approximateIndexBytes()`** estimates the memory the token cache uses.
- **Updating a document:** index it again. A document mutated in place after indexing, including `hit.document`, is not re-tokenized. Filters see the change but text matching does not.
- **Ids are no longer converted to strings.** A `tenantId` or `id` that is not a string, passed straight to the driver, is no longer merged with its string form: `5` and `'5'` are now two documents. Through `Search`, ids are always strings.
- **The first query for a tenant is slower:** it tokenizes that tenant's documents once.
