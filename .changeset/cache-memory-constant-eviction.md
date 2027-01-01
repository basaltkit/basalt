---
'@basaltkit/cache': patch
---

`MemoryCacheDriver` no longer slows down once it is full. A `set` at the cap used to walk every entry; it now costs the same at any size.

- At the default cap of 10,000 entries, a write at the cap went from about 55 µs to under 1 µs. At 100,000 entries with TTLs, it went from 3.7 ms to about 1 µs.
- `get`, `set` and `delete` are O(1), plus O(log n) for a `set` with a TTL once the cache is full. `flushPrefix` and `flushTags` still visit every entry.
- Behaviour is unchanged:
  - the same cap;
  - expired entries are still evicted before live ones;
  - otherwise the least recently used entry goes, and `get` counts as a use;
  - TTL and tags work as before.
- Memory use grows slightly: up to about 10 MB more at 100,000 entries with TTLs.
