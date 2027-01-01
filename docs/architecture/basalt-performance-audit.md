# Basalt performance audit

Status: **audit + four implemented optimizations**: `MemorySearchDriver`
(round 1), then `MemoryCacheDriver`, a per-request grant memo in `Gate` and
the Hono adapter's request path (round 2, §12).
Date: 2027-01-01. Scope: the `@basaltkit/*` runtime packages on `main` at
`c3986a88`. Companion documents:
[basalt-native-feasibility.md](./basalt-native-feasibility.md) (why not a
native core) and [basalt-native-poc-results.md](./basalt-native-poc-results.md)
(the TypeScript / Rust / Blood proof of concept this work builds on).

Rules this work followed: no public API removal or break, no new dependency
(native or otherwise), no version change, no change to apps built on Basalt,
nothing committed or published. Round 1 changed only `@basaltkit/search`'s
`MemorySearchDriver`. Round 2 (§12) changed `@basaltkit/cache`,
`@basaltkit/permissions` and `@basaltkit/hono`, adding two additive APIs
(`GateOptions.requestMemo`, `gate.clearRequestCache()`).

---

## 1. Executive summary

- **The framework's request path has a constant cost, not a growing one.**
  Per-request work (context, DI scope, request id, validation) is small and
  does not depend on data size. This session's HTTP measurements were taken on
  a heavily loaded machine (load average ≈ 20 on 8 cores from unrelated
  processes), so they are indicative only: Basalt on Fastify measured 63–84% of
  raw Fastify (the published guide says 83–88%), and **Basalt on Hono measured
  42–52% of raw Hono**. That last gap is the largest in the HTTP layer; round 2 measured it on a quieter
  machine, located it (§12.3) and closed most of it: **Basalt on Hono went
  from 43% to 64% of raw Hono on GET and from 33% to 68% on POST**. Nothing there justifies a rewrite, native or
  otherwise.
- **The real costs were data structures in in-process drivers,** where cost
  grew with the size of *all* data instead of the data a call needs:
  1. `MemorySearchDriver` scanned and re-tokenized every document of every
     tenant on every query. **Fixed** (§5): per-tenant partitions and cached,
     interned tokens. **3–17× more queries per second, P99 −60% to −94%,
     event-loop lag −50% to −90%**, at a cost of about 400 B of heap per indexed
     document. Results are identical to the old driver over 20,000 randomized
     operation sequences.
  2. `MemoryCacheDriver` did an O(n) scan on **every `set` once it was full**.
     **Fixed in round 2** (§12.1): a write at capacity costs the same at any
     size, 0.4–1.0 µs, against 55 µs (10,000 entries) to 3.7 ms (100,000 with
     TTLs) before.
  3. `Gate.can` (`@basaltkit/permissions`) re-read user permissions, roles and
     each role's permissions from the store on every check. **Fixed in round
     2** (§12.2) with a per-request memo: a guard plus five checks drops from
     26–30 store reads to 5, and 2.2–6× more requests per second.
- **Workers are not a default.** A worker pool keeps the event loop free
  (lag 30–190 ms → 3–7 ms) but costs 2.2–3× the memory and 10–20× the median
  latency, and its throughput gain ranged from none to 3.3×. Use an external
  engine (Meilisearch, Postgres, Elasticsearch) for large search workloads
  instead (§4.2).
- **Native code is still not indicated anywhere.** The data-layout fix gave
  more than a native port did in the PoC, with no build matrix, no FFI boundary
  and no new failure modes (§11).

---

## 2. Current performance baseline

### 2.1 Method

- Machine: Apple M1 Pro (8 cores), macOS, Node v24.17.0.
- Search: `packages/search/bench/` (new, not published: `files` is `dist`
  only). Drives the **public `Search` API**, one process per measurement, the
  two drivers alternating inside each iteration, median of 5 iterations.
  The baseline driver is a frozen copy of the compiled pre-change driver
  (`bench/baseline-memory-driver.js`), so before and after run in identical
  conditions in the same session.
- Corpus: deterministic SaaS-shaped records (title + body of 20–200 words, a
  `status`, an `ownerId`) over 20 tenants of Zipf-skewed size (the largest
  tenant holds about 23% of documents, the smallest about 2%). Vocabulary of
  5,000 words with accents and digits; queries of 1–3 terms, 40% prefixes.
- Scenarios: `startup`; `build` (bulk index + first query); `query`;
  `filtered` (exact-match filter); `authorize` (a hook hiding half the hits,
  which makes `Search` page through the driver); `mixed` (one document
  re-indexed every 5 queries); `concurrency` (1 and 16 in-flight searches with
  an event-loop heartbeat and `monitorEventLoopDelay`).
- Steady-state memory: a separate script that indexes, queries every tenant
  once, forces GC twice and measures `heapUsed` against an empty baseline.
- Raw data: `basalt-native/results/search-before-after.{md,json}` (first run),
  `search-before-after-final.{md,json}` (run on the final code),
  `search-baseline-aa.md` (A/A run: the old driver against itself, to size the
  noise), `http-baseline.md`.

**Noise.** The A/A run (same code on both sides) moved single cells by up to
±47% for tail metrics (P99, max) and ±10% for medians and throughput at the
smaller sizes. Differences below that are not claimed as results. The two
before/after runs differ in absolute numbers (the machine was busier during the
second); the ratios agree. The machine was shared with unrelated workloads
throughout (§2.3). Both drivers alternate inside every iteration, so they
share the same conditions, which keeps the ratios fair while widening the
spread.

### 2.2 `MemorySearchDriver` before the change

From the final run (old driver), per query through `Search.search`:

| documents | qps | mean | P99 | notes |
|---:|---:|---:|---:|---|
| 1,000 | 692 | 1.4 ms | 13 ms | |
| 10,000 | 65 | 15 ms | 112 ms | |
| 50,000 | 16 | 62 ms | 294 ms | a 16-wide burst blocked the loop for 381 ms |
| 50,000 + `authorize` | 4.9 | — | 981 ms | the hook pages through the driver several times |

Cost was linear in the **whole index**, not in the calling tenant, because
`search()` iterated every document and skipped other tenants one by one, then
re-tokenized each matching document with a regular expression.

### 2.3 HTTP layer

The existing `apps/bench` (autocannon, 50 connections, 3 × 5 s runs, median)
compares each Basalt adapter with raw Fastify on a trivial GET and a
Zod-validated POST. It has no raw Hono or raw Express row, so a throwaway
script added raw Hono with the same routes and Zod validation. Results are in
§6.3. **Caveat:** the machine was shared with unrelated workloads (a Docker VM
at ~200% CPU, a Playwright suite; load average ≈ 20 on 8 cores), and
repeated runs of the same server varied up to 3×. Treat these numbers as
indicative and re-measure on a quiet machine before acting on them.

---

## 3. Module-by-module analysis

Classification: **OK** (no action), **Watch** (fine now, note the limit),
**Fix** (measured problem with a clear remedy).

| Module | Verdict | What was checked | Finding |
|---|---|---|---|
| Core / DI (`@basaltkit/core`) | OK | `Container.resolve`, `createScope`, `ctx()` | A scope is one object with three empty `Map`s; resolution is a `Map` lookup walking at most a couple of parents. Graph recording is off unless devtools ask for it. |
| Plugin system | OK | boot-time only | Runs once at startup; not on the request path. |
| HTTP / routing (`@basaltkit/http` + adapters) | OK (core) / **Watch** (Hono adapter) | `runRoute`, ETag, headers, route table | Per request: one `randomUUID` (unless an id is supplied), one context object, one DI scope, one `defineProperty`. ETag hashing is SHA-1 over the serialized body and only runs on routes that ask for it. Route headers are resolved once per route (`WeakMap`). Overhead is constant per request; the Hono adapter measured ≈ 50% of raw Hono (§6.3, indicative). |
| Multi-tenancy (`@basaltkit/tenancy`) | Watch | `resolveClaim`, `load`, `run` | Every request calls `TenantSource.find` (or `findByDomain`): with `@basaltkit/tenancy-prisma` that is **one `findUnique` per request**, uncached. Cheap on an indexed primary key, but it is a database round trip on every request. A short-TTL cache (§9, item 5) has to keep suspension and deletion prompt, so it is a design decision, not a quick fix. Resolver lists are re-filtered per request (two small arrays): negligible. |
| Authentication (`@basaltkit/auth`) | OK | hashing, JWT, session checks | scrypt is asynchronous (libuv pool), never `scryptSync`. JWT is HMAC, verified with `timingSafeEqual`. Session `touch` is already throttled (at most once per minute per session). The token-version check is one store read per verification, by design (revocation). |
| Authorization / RBAC (`@basaltkit/permissions`) | **Fix** | `Gate.can`, `canDirect`, `permitted` | `canDirect` reads user permissions + roles + each role's permissions (and its global-scope permissions) **per scope, on every call**; nothing memoizes them per request (only `actor()` does, for roles). With `permissions-prisma` a check is about 2 + 2·roles queries per scope. The matcher itself splits strings on every comparison: 1.6 µs for 5 grants, 12.5 µs for 50, 142 µs for 500 (§6.4). Fine at normal grant counts; the store reads are the real cost. |
| Validation (Zod via `route()`) | OK | `parsePart` | One `safeParse` per declared part. Schemas are built once at route definition. Cost is Zod's, and it shows up in the POST numbers of §6.3. |
| Cache (`@basaltkit/cache`) | **Fix** | `MemoryCacheDriver` | `evict()` walks the whole store looking for expired entries **before** evicting the LRU head, so every `set` at capacity is O(n): 92× slower at the default cap, 1,360× at 100,000 (§6.4). `flushTags` is O(n × tags), acceptable for an occasional call. Redis and tiered drivers are not affected. |
| Event bus (`@basaltkit/events`) | Watch | `emit`, `matches` | Each `emit` filters **every** registration with a pattern match that splits both names, then sorts. 0.6 µs with one listener, 59 µs with 100 registrations on other names, 341 µs with 1,000 (§6.4). Apps register tens, not thousands; cache the matched list per event name if that changes. |
| Job queue (`@basaltkit/queue`) | OK | `sync` driver, bridge | The built-in driver runs jobs inline (dev/test); production drivers delegate to BullMQ/RabbitMQ/Kafka/SQS. |
| Outbox (`@basaltkit/events` outbox) | OK | `flush`, polling | Batched (50), bounded parallel dispatch (8), concurrent flushes coalesce; timers are `unref`'d. |
| Search (`@basaltkit/search`) | **Fixed** | `MemorySearchDriver` | See §5. The `Search` service on top (validation, tenant resolution, `authorize` paging with a `maxScan` budget) was already sound. |
| Serialization / logging (`@basaltkit/logger`) | Watch | pino + recursive redaction | Every log record is deep-copied by `redactDeep` to censor secret-bearing keys at any depth, bounded by a node budget. It is a deliberate security cost; measure it before touching it (backlog item 7). |
| DB integrations (`@basaltkit/prisma`) | OK | tenant client pool | Bounded pool (`max`, `idleMs`, leases) with explicit exhaustion errors; no unbounded growth. `readFileSync` appears only in CLI commands (`sync-command.ts`), never at runtime. |
| Observability (`@basaltkit/http` tracing) | OK | flush timer | `setInterval` is `unref`'d; spans flush in batches. |

No module-level `Map` that grows without bound was found on a request path:
the module-scope caches are `WeakMap`s keyed by routes, containers or replies.

---

## 4. Identified bottlenecks

### 4.1 `MemorySearchDriver` (fixed)

| Cause | Effect |
|---|---|
| `search()` iterated the whole index and dropped other tenants one at a time | cost ∝ all tenants' documents; a big tenant slowed down every small one |
| every query re-tokenized every candidate document with a regex | the regex and the string garbage dominated the profile |
| prefix scoring compared strings per token per term | O(tokens × terms) string compares per document |
| no cache at all | repeated `authorize` paging paid the full cost on every page |

### 4.2 Event-loop blocking (measured, not changed)

In-process search is synchronous JavaScript: an `async` method that never
awaits, so a query holds the event loop for its whole duration. The fix in §5
cuts that duration 5–17×, but it does not make it zero. Options measured on
the optimized driver (16 concurrent searches, all indexes warmed; data in
`basalt-native/results/` and the scratch scripts in §6.5):

| Approach | Throughput | Loop lag (P99) | Median latency | Memory | Verdict |
|---|---|---|---|---|---|
| Main thread (current) | baseline | 30–190 ms | 0.5–2 ms | 1× | Right default for dev/test and small tenants. |
| `worker_threads` pool of 4, index replicated | 1.0–3.3× | 3–7 ms | 4–40 ms | 2.2–3× RSS | Only when the same process must keep the loop free under heavy in-process search. |
| Async chunking (yield every N documents) | ≤ 1× (yields cost time) | bounded by chunk | higher | 1× | Needs a per-query state machine; not worth it while an external engine exists. |
| Batching queries | n/a | — | — | — | Queries are independent and already cheap per document; no shared work to batch. |
| Partitioning by tenant | the §5 fix | — | — | — | Done: it is what made queries cheap. |
| Concurrency limit | 1× | lower tail only | higher | 1× | A `p-limit` in front of search does not shorten any single block; it only queues. |
| Result serialization (structured clone, 20 hits) | — | — | — | — | 15–67 µs per result: small next to a query, but paid twice with workers. |

**When workers pay off:** CPU per query above ~5 ms, a process that also
serves latency-sensitive traffic, memory to spare for one index copy per
worker, and no option to use an external engine. For search that combination
should be rare: the production answer is Meilisearch / Postgres /
Elasticsearch, which already run outside the Node process. Basalt should
**not** move work to workers automatically.

### 4.3 RBAC store reads per check (fixed in round 2, §12.2)

`Gate.can` → `canDirect` for each scope (current + global):
`getUserPermissions` + `getUserRoles` + for each role `rolePermissions`, which
reads the role's permissions in that scope and in the global scope. A route
guard plus two checks in a handler, for a user with 3 roles, is about
**several dozen store reads in one request** with a database store: each check
reads, per scope, the user's permissions, the user's roles and each role's
permissions, plus each role's global-scope permissions. A per-request memo of the resolved grant set per `(user, scope)` would
make that one batch, using the pattern `actor()` already uses. See §8 for why
it has to stay per-request and no wider.

### 4.4 `MemoryCacheDriver` eviction (fixed in round 2, §12.1)

`evict()` loops over all entries to drop expired ones first, and only then
evicts from the LRU head. When nothing has expired (the common case), each
`set` at capacity walks the whole map and evicts one entry. The fix:

- evict from the head while over the cap (O(1) amortized);
- let expired entries go when they are read (which already happens), and have
  an optional sweep on a timer, or look at a small bounded slice of the head.

The observable semantics (LRU order, TTL, tags, the cap) stay the same.

---

## 5. Implemented optimizations

### 5.1 What changed

`packages/search/src/memory.ts` only. The public class, its methods and
signatures and the `SearchDriver` contract are unchanged. One diagnostic method
was added: `approximateIndexBytes(index)`. It is additive, not part of the
driver contract, and is used by tests and benchmarks.

**Before:** `Map<index, Map<"tenant\0id", document>>`. Every query scanned the
whole inner map, and for each same-tenant document re-tokenized
`fields.join(' ')` and compared strings.

**After:**

- `IndexStore` per index, holding:
  - `tenants: Map<tenantId, TenantPartition>`: each tenant's documents in
    insertion order, **its own vocabulary** (`word ↔ id`) and per-word
    reference counts;
  - `order: Set<Entry>`: the global insertion order. It is read only to pick
    the sample document that decides the searchable fields of an unregistered
    index, exactly as before.
- Each `Entry` caches its tokens as ids (`Uint16Array` while the tenant's
  vocabulary fits in 16 bits, `Uint32Array` past 65,536 words), tagged with the
  field list they were built from. When the fields change (a late `register`,
  or a different sample document), the next query rebuilds them.
- A query:
  1. touches only its tenant's partition;
  2. filters and, where needed, tokenizes candidates in insertion order;
  3. builds one weight table per query term over the tenant's vocabulary
     (2 = equal, 1 = proper prefix);
  4. scores each candidate by table lookups. AND semantics, the stable sort,
     offset and limit are as before.
- Vocabulary compaction: a tenant's vocabulary is rebuilt once dead words
  outnumber live ones, past 1,024 words. This keeps memory bounded in
  long-running processes that keep indexing new words.
- `index()` is still a plain map update (no tokenization), so `bulk()` keeps
  its exact sequential, stop-at-the-first-failure behaviour.

### 5.2 Semantics preserved, and the one documented difference

Preserved, and pinned by tests:

- tokenization (`/[a-z0-9]+/g` after `toLowerCase`) and the text
  (`String(field ?? '')` joined by spaces);
- scoring, AND semantics, tie order (insertion order, including a replaced
  document keeping its position), `offset`/`limit` defaults, `total`;
- filters (exact match, arrays as any-of);
- searchable fields from `register`, or from the first stored document of the
  index across all tenants, evaluated at query time;
- the stored object is returned by reference in `hit.document`;
- errors: a field whose `String()` throws still fails the **search** (not the
  index call), on every search, and an empty query still never tokenizes;
- `bulk` partial application is unchanged: documents before a failing one stay
  indexed, as before. This is the PoC's partial-batch finding, checked
  deliberately: the old behaviour is kept (changing it would be a semantic
  change), and it is now pinned against the old driver;
- `remove`, `clear`, `clearTenant` (by stored `tenantId`).

**Difference (documented in the README and the EN/PT search guides):** an
indexed document is treated as immutable. Before, editing the stored object in
place, without re-indexing, changed what it matched, because every query
re-read it. Now its tokens are cached until it is re-indexed. Through the
`Search` service this can only happen by mutating a returned `hit.document`:
`Search` stores its own copy (`{ ...document, tenantId }`). Re-indexing is the
documented way to update a document on every driver; Meilisearch, Postgres and
Elasticsearch never reflected in-place edits either.

### 5.3 Isolation improvements

- A query can no longer touch another tenant's documents at all. Before, the
  scan visited them and skipped them; now they are in another partition.
- Vocabularies are per tenant, so nothing about one tenant's words (even their
  count) influences another's query work.
- Keys are now `tenant → id` nested maps, not the `${tenant}\0${id}` string.
  The old key let a document `{tenantId: 'a', id: 'b\0c'}` overwrite
  `{tenantId: 'a\0b', id: 'c'}`. With `@basaltkit/tenancy` the tenant-id
  grammar rejects `\0`, so only an app passing its own NUL-bearing tenant ids
  (no tenancy plugin) could hit it; the driver no longer depends on either. The PoC's identifier-coercion finding (a number silently
  truncated to another tenant) cannot arise here: tenant ids stay strings end
  to end and are compared by `Map` identity, never converted.

---

## 6. Before-and-after benchmarks

### 6.1 `MemorySearchDriver`, final code (median of 5)

| scenario (documents) | qps before → after | gain | P99 before → after |
|---|---|---:|---|
| query 1,000 | 692 → 8,309 | **12.0×** | 13.3 → 0.8 ms |
| query 10,000 | 65 → 1,116 | **17.2×** | 112 → 8.2 ms |
| query 50,000 | 16 → 105 | **6.5×** | 294 → 105 ms |
| filtered 1,000 | 2,808 → 9,126 | 3.3× | 2.5 → 1.0 ms |
| filtered 10,000 | 241 → 1,344 | 5.6× | 25 → 7.6 ms |
| filtered 50,000 | 33 → 81 | 2.4× | 245 → 88 ms |
| authorize 1,000 | 237 → 2,725 | 11.5× | 46 → 4.0 ms |
| authorize 10,000 | 26 → 325 | 12.6× | 226 → 40 ms |
| authorize 50,000 | 4.9 → 48 | 9.9× | 981 → 182 ms |
| mixed (writes) 1,000 | 598 → 7,634 | 12.8× | 12.7 → 1.0 ms |
| mixed (writes) 10,000 | 102 → 1,537 | 15.1× | 39 → 4.0 ms |
| mixed (writes) 50,000 | 14 → 79 | 5.6× | 514 → 376 ms |

The first run, on the code before the 16-bit-id refinement, gave the same
picture (query 10,000: 14.7×; authorize 10,000: 16.5×; mixed 10,000: 13.7×).

Gains are largest where filters keep many candidates and smallest with
selective filters (fewer documents to score in either driver). At 50,000
documents the largest tenant holds about 11,500 of them, so its queries are
still linear in its own size. That is the limit of an in-memory scan; an
inverted index would be the next step if it were ever needed (§10).

### 6.2 Concurrency and event loop (10,000 documents)

| | before | after |
|---|---:|---:|
| 1 in flight: qps | 86 | 480 (5.6×) |
| 1 in flight: loop-delay P99 | 49 ms | 26 ms |
| 16 in flight: qps | 69 | 511 (7.4×) |
| 16 in flight: loop-delay P99 | 381 ms | 39 ms (−90%) |
| 16 in flight: worst single loop block | 381 ms | 185 ms |

The remaining worst block is the **cold start**: the first query for a tenant
after boot (or after its fields change) tokenizes that tenant's documents,
roughly 25–50 µs per document on a cold JIT. It happens once per tenant and is
amortized after 2–3 queries. With all tenants warmed, the worst block at 16 in
flight is 30–60 ms at 50,000 documents and about 10–15 ms at 10,000.

### 6.3 HTTP (no change; baseline for future work)

Requests per second, median of 3 runs on the loaded machine described in
§2.3. Indicative only.

`apps/bench` (`basalt-native/results/http-baseline.md`):

| server | GET /health | POST /echo (Zod) |
|---|---:|---:|
| plain fastify | 33,643 (100%) | 22,421 (100%) |
| Basalt · express | 25,115 (75%) | 21,317 (95%) |
| Basalt · fastify | 22,570 (67%) | 18,868 (84%) |
| Basalt · hono | 10,007 (30%) | 4,159 (19%) |

Each Basalt adapter against its own raw framework (a throwaway script, same
routes, same Zod schema, 3 × 5 s):

| pair | GET | POST |
|---|---:|---:|
| Basalt · fastify / plain fastify | 14,391 / 22,910 = 63% | 11,810 / 16,534 = 71% |
| Basalt · hono / plain hono (`@hono/node-server`) | 17,682 / 34,288 = 52% | 9,198 / 21,850 = 42% |

What this says, with the noise in mind: the Fastify and Express adapters are
in the expected range; the **Hono adapter loses about half of Hono's
throughput**, more on the validated POST. Hono on Node is itself fast (it beat
raw Fastify here), so the gap is in the adapter. Profiling it is backlog
item 3. Nothing in this audit changed the HTTP path.

### 6.4 Micro-benchmarks behind the recommendations

| Operation | Small | Medium | Large |
|---|---|---|---|
| `MemoryCacheDriver.set` below cap → **at cap** | 1.2 → 6.0 µs (cap 1k, 5×) | 0.7 → **68 µs** (cap 10k, default, 92×) | 0.6 → **760 µs** (cap 100k, 1,360×) |
| `EventBus.emit`, 1 matching + N unrelated registrations | 0.6 µs (N=1) | 59 µs (N=100) | 341 µs (N=1,000) |
| `permitted(grants, p)`, a miss | 1.6 µs (5) | 12.5 µs (50) | 142 µs (500) |

### 6.5 Reproducing

```sh
pnpm --filter @basaltkit/search build
node packages/search/bench/run.mjs                 # before/after table
BENCH_ONLY=concurrency node packages/search/bench/run.mjs
SEARCH_DIFF_ROUNDS=20000 pnpm --filter @basaltkit/search exec vitest run tests/memory-driver-index.test.ts
BENCH_DURATION=5 BENCH_ITERATIONS=3 pnpm --filter @basaltkit/bench bench
```

The worker and memory experiments of §4.2 and §7 were throwaway scripts, not
kept in the repository; their method is described in those sections.

---

## 7. Memory and CPU impact

Steady state (every tenant queried once, GC forced), heap held beyond the
documents themselves:

| documents (text) | before | after | added per document |
|---:|---:|---:|---:|
| 1,000 (0.9 MB) | ≈ 0 | 2.5 MB | ≈ 2.5 KB (fixed per-tenant costs dominate) |
| 10,000 (9 MB) | 1.1 MB | 9.3 MB | ≈ 0.8 KB |
| 50,000 (45 MB) | 4.9 MB | 24.1 MB | ≈ 0.4 KB |

- The added memory is the token ids (2 bytes per token in the usual case), the
  per-tenant vocabularies and one small object per document. It is about 40–50%
  of the raw text size at scale. The 16-bit ids halved the largest component
  compared with the first version.
- In exchange, steady-state garbage per query drops sharply. The old driver
  allocated the tokenized text of every candidate document on every query. In
  the query runs, the old driver's heap fluctuated with that garbage; the new
  one holds more live data and produces far less churn.
- CPU per query is 5–17× lower. `build` (bulk index + the first query) costs
  11–66% more, because the first query tokenizes and interns the tenant's
  documents once. That is the cold start of §6.2.
- Startup (import + first query on an empty index) is unchanged within noise:
  4.2 → 4.3 ms in the first run. The second run's +65% on a ~10 ms value is
  inside that run's A/A noise.

---

## 8. Security considerations

- **Tenant isolation got stronger** (§5.3): physical partitioning, per-tenant
  vocabularies, nested keys with no separator to collide on. Tests pin
  cross-tenant invisibility with shared ids, with filters that try to name
  another tenant, and with `clearTenant`.
- **No cross-tenant side channel through shared structures.** A global
  vocabulary (the PoC's variant) would let one tenant's words change another
  tenant's query cost. Per-tenant vocabularies avoid that.
- **Errors are unchanged:** a throwing field still fails at search time; a bad
  `bulk` still stops at the failing document, with the same partial state as
  before. The PoC's partial-batch finding concerned a native engine that
  applied *some* of a batch it then reported as failed. Here the TypeScript
  behaviour is deliberately identical to the previous release and pinned by a
  test that compares both drivers.
- **Memory growth is bounded:** compaction after churn, a partition is dropped
  when its last document goes, and no per-query state is retained beyond the
  query.
- **Recommendations with security weight:**
  - RBAC memo (§4.3): must be **per request only**. A process-wide permission
    cache would keep a revoked permission alive after `revokeAllTokens` or a
    role change. Within one request this is already the accepted trade-off
    (`actor()` memoizes roles).
  - Tenant lookup cache (backlog 5): a TTL delays suspension and deletion by up
    to the TTL. Keep it opt-in, short, and invalidated by the tenancy
    lifecycle events (`tenant:suspended`, `tenant:deleted`) in-process.
  - Logger redaction (backlog 7): the deep copy is the security guarantee.
    Optimize the copy itself; never skip redaction for speed.

---

## 9. Prioritized performance backlog

Impact: how much user-visible cost it removes. Effort: S < 1 day, M 1–3 days,
L > 3 days. Risk: chance of a behaviour or security regression.

| # | Item | Module | Impact | Effort | Risk | Notes |
|---:|---|---|---|---|---|---|
| 1 | ~~O(1) eviction at capacity in `MemoryCacheDriver`~~ | cache | — | — | — | **Done, round 2** (§12.1). |
| 2 | ~~Per-request memo of resolved grants in `Gate.can`~~ | permissions | — | — | — | **Done, round 2** (§12.2). |
| 3 | ~~Re-measure and profile the Hono adapter~~ | hono | — | — | — | **Done, round 2** (§12.3). Remaining: raw Hono and raw Express rows in `apps/bench`, so each adapter is compared with its own framework in CI. |
| 4 | Pre-split granted permissions once per check set | permissions | Medium at hundreds of grants | S | Low | Split each granted string once per `canDirect`, not per comparison. |
| 5 | Opt-in short-TTL tenant lookup cache | tenancy | Medium (one DB round trip per request) | M | Medium | Opt-in; invalidated by lifecycle events; document the staleness bound. |
| 6 | Cache the matched listener list per event name | events | Low–Medium (only with many listeners) | S | Low | Invalidate on `on`/`off`/`once`. |
| 7 | Measure the logger redaction cost per record | logger | Unknown until measured | S | Low (measurement) | Then optimize the walk (fast path for flat records) without weakening redaction. |
| 8 | Explicit `warm()`, or eager tokenization on index with lazy fallback, in `MemorySearchDriver` | search | Low (cold start only; dev/test driver) | S | Low | Must keep the "throw at search time" semantics; only if cold start matters to someone. |
| 9 | Keep `packages/search/bench` in CI as a non-blocking trend | search | Low (prevents regressions) | S | None | Ratios, not absolute numbers: CI machines are noisy. |

Not recommended now: worker pools, native engines, an inverted index in the
memory driver (production search belongs in an external engine), async
chunking of search.

---

## 10. Recommended future improvements

1. **Backlog 1–3 are done (§12).** Next: the new items 10–13 (§12.6), then
   4–7.
2. **Load-test one representative app end to end** (e.g. a multi-tenant app
   with Prisma, auth, RBAC and cache) in a copy, not the app itself: HTTP
   through the adapter, a real Postgres, 50–200 connections. That is where the
   per-request store reads of §4.3 and §3 (tenancy) show up as latency. This
   audit did not modify or run the apps that use Basalt.
3. **Inverted index for the memory driver only if a real user needs
   in-process search at scale.** Today the guidance is "dev/test; use an
   external engine in production", and that stays right.
4. **Add an event-loop-lag metric to the observability package** (a
   `monitorEventLoopDelay` gauge). It makes the "is something blocking?"
   question answerable in production without a profiler.

---

## 11. Native implementation decision criteria

Unchanged from the PoC, and confirmed here. Consider a native module (Rust
N-API, never a mandatory dependency, always with a TypeScript fallback) only
when **all** of these hold:

1. **The algorithm and data layout are already fixed in TypeScript.** This
   audit's search fix gave 3–17×; the PoC's native port of the *old* layout
   gave 1.5–2.3×. Layout first, every time.
2. **The hot loop is CPU-bound, long-running and stateful**, so the Node ↔
   native boundary (15–29 ns per call, about 0.8 ns per byte of string
   transcoding) is crossed rarely relative to the work. Stateless per-call
   helpers lost 3–6× in the PoC.
3. **A measured, user-visible problem remains after step 1**, in production,
   not in a micro-benchmark.
4. **No external engine already solves it.** For search, one does.
5. **Prebuilt binaries can be shipped for every supported target** (macOS
   arm64/x64, Linux glibc/musl arm64/x64, Windows x64), with provenance, and
   the pure-TypeScript fallback passes the same conformance suite.
6. **Inputs are validated at the boundary** (no silent integer coercion: the
   PoC's tenant `2**32+5 → 5` finding) and batches are validated in full
   before any is applied.

None of Basalt's runtime modules meets criteria 1–4 today.

---

## 12. Round 2 — cache, authorization, Hono adapter, search validation

Date: 2027-01-01. Same machine and rules as §2.1: Apple M1 Pro (8 cores),
Node v24.17.0. Every figure below is **measured**: medians of 5 or more
interleaved runs, one process per measurement, after a warm-up. The load
average is printed with each table, because the machine was shared. Raw
outputs are in `basalt-native/results/round2/` (outside this repository).

### 12.1 `MemoryCacheDriver`: constant-cost eviction

**Problem (§4.4).** `evict()` walked every entry to look for expired ones
before evicting the least recently used. Once the cache was full, that
happened on every `set`, so a write cost O(n).

**A second, hidden cost.** The obvious fix, "evict `keys().next()` of the
Map", is not O(1) in V8. A deleted Map slot stays as a tombstone until the
table is rehashed, and a Map that is always full (delete one, insert one) is
rarely rehashed. `keys().next()` walks over those tombstones. A plain Map with
50,000 entries measured 27.7 µs per evict-and-insert, and the cost depended
on the table's history: 10,000 entries was slower than 50,000. The driver
therefore no longer relies on the Map's insertion order.

**Solution, with no dependency:**

| structure | role | cost |
|---|---|---|
| `Map<key, Entry>` | lookup | O(1) |
| doubly linked list through the entries (head = least recent) | LRU order; `get` and a rewrite move the entry to the tail | O(1) |
| binary min-heap of `{ at, key, entry, version }`, lazily deleted | which entry expires first, so expired entries go before live ones as before | push O(log n); stale nodes are skipped when they surface |

- **Stale heap nodes.** A node is stale once its key holds another entry
  (deleted or evicted, then re-created) or the entry was rewritten after the
  node was pushed (`version`).
  - Comparing expiry times is not enough. A test caught it: the same TTL
    written twice in one millisecond gives the same time, so duplicate nodes
    survived compaction and the heap grew.
- **The heap is bounded.** It is rebuilt when it holds more than
  `2 × size + 64` nodes, so a rewrite-heavy workload cannot grow it without
  limit. The rebuild is O(n), amortized over at least n writes.
- **Rewrites update the entry in place,** so a hot key being rewritten costs
  no allocation.

**Complexity:**
- `get`, `delete` and `set` below the cap: O(1).
- `set` at the cap: O(1) without a TTL, O(log n) with one.
- `flushPrefix` and `flushTags` are still O(n); they are invalidation
  operations.

**Semantics:** identical for every observable behaviour.
- The live set after each operation, LRU order, the TTL boundary (an entry
  is expired at `now >= expiresAt`), tags, `maxEntries` 0 and `Infinity`, and
  NaN TTLs were all checked. A differential test runs the new driver against
  a frozen copy of the old one over 20,000 random operation sequences under
  fake timers, with identical results.
- One unobservable difference: when several entries have expired, which of
  them is evicted first may differ. None of them could be read again anyway.

**Measured (ops/s, median of 5; load average 7–12).** Before = the frozen old
driver; after = the new driver.

| scenario | 100 | 1,000 | 10,000 | 50,000 | 100,000 |
|---|---:|---:|---:|---:|---:|
| `set` at the cap, no TTL | 2.6× | 13.9× | 112× | 387× | 568× |
| `set` at the cap, 70% with TTL | 8.9× | 69.6× | 450× | 2,259× | 3,012× |
| mixed (90% `get`, 10% `set`), full | 3.1× | 19.2× | 133× | 299× | 428× |
| `get` hit | 1.35× | 1.34× | 1.20× | 0.93× | 1.09× |
| `set` below the cap | 1.54× | 1.52× | 1.46× | 1.08× | **0.74×** |

- **Latency at the default cap (10,000 entries):** `set` at the cap went from
  p50 55 µs / p99 73 µs to 0.43 / 1.2 µs. With TTLs it went from 356 / 378 µs
  to 0.58 / 1.9 µs. At 100,000 entries with TTLs, 3.7 ms per write became
  1.0 µs.
- **Memory:** +0.3 MB at 10,000 entries without TTL, and +6 MB at 10,000 with
  TTL; at 100,000 entries, +3 MB without TTL and up to +10 MB with TTL. That
  is the linked-list pointers, plus the heap when TTLs are used.
- **Limitation:** `set` below the cap at 100,000 entries is 0.74× (0.43 →
  0.56 µs). That is the extra pointer writes and larger entries. It is
  sub-microsecond, and that cache fills up and then enters the regime that
  went from 529 µs to 0.77 µs.

### 12.2 `Gate.can`: per-request memo of resolved grants

**Problem (§4.3).** Every check read, per scope, the user's permissions, the
user's roles and each role's permissions. A guard plus five handler checks is
26–30 store reads per request.

**Design.** The security requirements decided every choice:

| requirement | how it is met |
|---|---|
| per request, no global cache | The memo is a `WeakMap` keyed by the request's own context object (never stored on it). It disappears with the request; nothing module-level survives one. |
| only where a request exists | It is used only when the context carries the HTTP pipeline's `onDispose` (non-enumerable, set by `runRoute`). Queue jobs, CLI commands (whose context lasts the whole command), outboxes and `tenancy.run()` copies (spread copies: no `onDispose`, different object) keep reading the store on every check. |
| isolation by tenant and user | Keyed `context → Gate → scope → user`. A `tenancy.run()` inside a request gets no memo at all. Two Gates (e.g. with different role catalogues) never share results. |
| changes within the same request | Every write through any Gate (`assignRole`, `removeRole`, `grantToRole`, `revokeFromRole`, `syncRole`, `grantToUser`, `grantTemporarily`, `delegate`) clears the current request's memo for all Gates, in a `finally`, so a failing write still clears it. |
| writes that bypass the Gate | `gate.clearRequestCache()` (new, additive). Without it, such a write is seen from the next request, which is the same visibility a write by another request already had. |
| long requests (SSE, uploads) | An entry is reused for at most 5 s (`REQUEST_MEMO_MAX_AGE_MS`), measured with the Gate's injectable clock; a clock that goes backwards invalidates it. |
| no bypass | Only the standing grants (direct permissions + roles + role permissions) are memoized, as a frozen array. Super-admin, policies, temporary grants and delegations run exactly as before on every check, so an expiring temporary grant stops counting at once. A failed read is not memoized. Concurrent checks for the same key share one read. |
| opt-out | `GateOptions.requestMemo: false` (new, additive) restores one read per check. |

**Rules preserved.** A differential test runs 500 random sequences of
checks and writes with and without the memo, and gets identical decisions.
The existing 203 permissions tests pass unchanged.

**Measured:** 400 requests × 5 interleaved runs per cell, load average
around 12.
- *Before* is `requestMemo: false` on the same code, so the memo's effect is
  isolated from anything else.
- *Checks/request* counts the guard: 1 means the guard alone.
- The store is `MemoryAccessStore`, either as is (*in-memory*) or with 1 ms
  per read, standing in for a database.

| store | roles | checks/request | concurrency | store reads/request | req/s | p99 |
|---|---:|---:|---:|---|---|---|
| 1 ms/read | 1 | 3 | 50 | 13 → 5 | 2.3× | 30.6 → 14.0 ms |
| 1 ms/read | 3 | 6 | 1 | 30 → 5 | 6.2× | 52.2 → 13.6 ms |
| 1 ms/read | 3 | 6 | 50 | 30 → 5 | 6.1× | 55.6 → 12.2 ms |
| in-memory | 3 | 6 | 50 | 30 → 5 | 2.4× | 2.09 → 1.12 ms |
| in-memory | 1 | 1 | 50 | 3 → 3 | **0.94×** | 0.66 → 0.59 ms |
| 1 ms/read | 1 | 1 | 50 | 3 → 3 | **0.92×** | 6.5 → 7.9 ms |

- The full grid (24 cells) is in `round2/gate.md`.
- **Limitation:** a request with a single check cannot reuse anything and
  pays the memo's bookkeeping. That is the context lookup, three small Maps
  and a rejection handler. It measured 6–8% less throughput over 15
  iterations, in a benchmark where the store is nearly free. With a real
  database (hundreds of µs to ms per read), the bookkeeping is a few µs.
- **Not measured here:** a real Prisma or SQLite store end to end (backlog
  12).

### 12.3 Hono adapter: where the overhead was, and what changed

**Method.**
1. CPU profiles (`--cpu-prof`) of Basalt·hono and raw Hono under autocannon,
   with each sample attributed to the nearest `@basaltkit/*` frame.
2. Four candidate variants of the built adapter, each measured interleaved
   against the original: 5 runs × 4 s, warm-up, 100 connections.
   - Each was measured with and without a pre-hook, because an app with
     `http.use()` hooks takes a different path.
   - The routes were a GET that returns JSON, and a POST with a Zod-validated
     JSON body.

**Findings (profile, POST):**
- **26% of CPU was in undici and web streams**, which raw Hono does not touch
  at all (0%).
  - Cause: `bufferBoundedBody` read `context.req.raw.body`. On
    @hono/node-server that materializes a full web `Request` and pumps the
    socket through a `ReadableStream`, just to buffer a small body.
  - This is a BasaltKit cost, not a Hono limit: raw Hono reads the same body
    through node-server's fast path.
- **`new URL()` for `request.url`:** 3.2%.
- **The neutral request was built twice per request:** once in the pre-hook
  middleware, even with no pre-hooks registered, and once in the route.
  Building it reads `raw.headers.entries()`, which materializes native
  `Headers`.
- **`toResponse` copied `context.res.headers` into new `Headers`,** which
  first made Hono create a placeholder `Response`.

**Variants, interleaved (req/s, median; load average around 6):**

| variant | change | GET | POST |
|---|---|---:|---:|
| v0 (original) | — | 25,972 | 15,514 |
| v1 | `pathAndQuery` by slicing + `toResponse` via `context.newResponse` | 36,528 | 18,408 |
| v2 | v1 + skip the pre-hook middleware's work when there are no pre-hooks | 37,944 | 19,208 |
| v3 | v2 + read the body from the Node `IncomingMessage` on node-server | 38,816 | 31,940 |
| v0, with a pre-hook | — | 25,128 | 15,312 |
| v3, with a pre-hook | — | 36,344 | 29,828 |
| raw Hono | — | 59,360 | 47,744 |

**Implemented: v3.** The evidence was consistent across every run. The final
build of `@basaltkit/hono` was measured the same way (`round2/hono-final.md`):

| | original | now | raw Hono | share of raw Hono |
|---|---:|---:|---:|---|
| GET | 25,880 | **38,312 (+48%)** | 59,760 | 43% → **64%** |
| POST | 15,760 | **32,208 (+104%)** | 47,576 | 33% → **68%** |

p99 went from 3 to 2 ms on GET and from 6 to 3 ms on POST.

**How each change stays safe:**
- **`pathAndQuery`:** `Request.url` is already a serialized absolute URL on
  every runtime. The path is the text from the first `/` after the authority
  up to any `#`, which is exactly `pathname + search`. Tested against
  `new URL()` over real requests, including dot segments, encoded characters,
  repeated keys and an empty query.
- **`toResponse`:** the same content-type rules (a content type the handler
  set is kept; a bare string gets text/plain; objects get application/json),
  and all headers carried over, multiple `set-cookie` included. Tested.
- **Pre-hooks:** the middleware checks `collector.preHooks.length` on each
  request, so a hook registered later still runs. The route handler builds
  its own neutral request as it always did.
- **Node body fast path:** taken only when all of the following hold:
  - the runtime is positively identified as @hono/node-server, because the
    request's own `incomingKey` symbol points at `env.incoming`;
  - no web `Request` has been built yet;
  - the body was never read, and `rawBody` is unset.

  Otherwise the original portable path runs unchanged: Bun, Deno,
  Cloudflare Workers, `app.request()` in tests, and a middleware that already
  touched the body all go through it.
  - The byte limit counts the bytes actually received, as before, so a
    chunked body over the cap is a 413 and a body at the cap passes.
  - The bytes are handed over as `incoming.rawBody`, which node-server's own
    `json()`/`text()` and any `Request` it builds later read first.
  - A client that disconnects mid-body fails the request instead of leaving
    it waiting.
  - A test asserts that the fast path is taken on node-server. If a future
    node-server changes those internals, the adapter falls back to the
    portable path (still correct), and that test fails to flag it.

**The rest of the gap to raw Hono (about a third) was not profiled further.**
It is the same per-request pipeline every adapter runs (context and DI scope,
request id, validation, guards, the neutral request and reply). The Fastify
and Express adapters show a comparable share of their raw frameworks.
Reducing it would change the shared pipeline, which was outside this task.

### 12.4 `MemorySearchDriver` validation (round 1's change)

Checked through `Search` with a tenancy context, not only on the driver
(`tests/memory-driver-service.test.ts`, plus round 1's differential):

| property | result |
|---|---|
| tenant isolation (search, get, remove, concurrent writes across tenants) | preserved |
| update via reindex (same id replaces, old tokens no longer match) | preserved |
| delete (`remove`, per tenant, other tenants untouched) | preserved |
| filters and `authorize` on results | preserved |
| `Search` stores its own copy: mutating the object passed to `index` changes nothing | preserved |
| public contract | unchanged; one additive method, `approximateIndexBytes()` |
| `bulk` partial-failure semantics | unchanged |

**Behaviour differences an app could notice** (documented in the search guide
and README):

1. **Mutating a stored document in place is not re-tokenized.** Filters see
   the mutation, the text index does not. The supported way to change a
   document is to index it again.
   - Through `Search` this can only happen by mutating `hit.document`, which
     was never a supported update path.
2. **Keys are no longer coerced to strings.** A non-string `tenantId` or `id`
   passed straight to the driver, bypassing the types (e.g. `5` and `'5'`), no
   longer collide: the old composite string key coerced them to one entry.
   - Through `Search` ids are strings, so only untyped direct driver use can
     notice.
3. **The first query of a tenant is slower:** it tokenizes that tenant's
   documents once, and later queries are fast.

### 12.5 Tests run

| suite | result |
|---|---|
| `@basaltkit/cache` | 47/47 (13 new: differential, TTL boundary, expired-first eviction, LRU, rewrites, caps 0/∞, NaN TTL, heap bound under rewrites and flushes, churn, concurrent writers, tenant isolation via `Cache`) |
| `@basaltkit/permissions` | 228/228 (25 new: read counts, HTTP-only, opt-out, concurrency, no sharing between requests / users / tenants / Gates, invalidation on every write method and on failed writes, `clearRequestCache`, failed reads, max age, expiring temporary grants, 500-round differential, Fastify integration with guard + handler checks and mid-request demotion) |
| `@basaltkit/hono` | 202/202 (12 new, on a real @hono/node-server: fast-path detection and fallback, validation, malformed JSON, chunked 413 at/over the limit, declared-length 413, empty body, form and text bodies, client abort mid-body, 40 concurrent bodies, `request.url` vs `new URL`, content type and `set-cookie`) |
| `@basaltkit/search` | 89/89 (7 new service-level tests) |
| dependents and other adapters | cache-redis 6, cache-tiered 9, permissions-prisma 39, permissions-sqlite 30, http 447, express 186, fastify 190, mcp 175, drives 426, scim 20, signatures 14, subscriptions 258, inbound-mail 141, apps/beyond-saas 8: all pass |
| not run | `apps/pg-integration` (only a `test:integration` script, needs a Postgres instance) |

Typecheck (`tsc --noEmit`, stale `tsbuildinfo` removed first): 0 errors in
cache, permissions, hono and search.

### 12.6 Risks and new backlog items

**Risks:**
- **The Gate memo changes when an out-of-band write becomes visible, within
  one request.** A write made straight on the store, not through a Gate, is
  seen from the next request or after `gate.clearRequestCache()`, where it
  used to be seen at the next check. Writes from other requests were already
  only seen in the next request in practice. Apps that write roles in a
  handler through their own repository, and check again in the same handler,
  must call `clearRequestCache()` or set `requestMemo: false`. It is
  documented in the authorization guide (EN/PT) and the README.
- **The Hono body fast path depends on @hono/node-server internals.** It fails
  safe (portable path) and a test flags the change, but a node-server major
  release should be re-checked.

**New backlog items:**

| # | Item | Module | Effort |
|---:|---|---|---|
| 10 | ~~Add `@hono/node-server` as a devDependency of `@basaltkit/hono`~~ | hono | **Done** (same `^2.1.11` as the other packages). |
| 11 | Raw Hono and raw Express rows in `apps/bench`, so each adapter's ratio to its own framework is tracked | bench | S |
| 12 | End-to-end Gate benchmark with `permissions-prisma` on Postgres (the 1 ms store is a stand-in) | permissions | M |
| 13 | Run the `cache` and `permissions` benches in CI as non-blocking ratio trends, as item 9 does for search | cache, permissions | S |
