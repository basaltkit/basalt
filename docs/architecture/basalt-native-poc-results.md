# Basalt Native — proof-of-concept results

| Field | Value |
|---|---|
| **Status** | Experiment complete. No production code, package or app was changed. |
| **Date** | 2027-01-01 |
| **Follows** | [basalt-native-feasibility.md](./basalt-native-feasibility.md) |
| **PoC location** | `basalt-native/`: a standalone folder next to this repository (not in it) and outside every pnpm workspace; `rm -rf` removes it entirely |
| **Question** | Does native code make a CPU-bound Basalt kernel measurably faster, by enough to justify the extra build, distribution, maintenance and security cost? |

## Summary

**Recommendation: keep the TypeScript implementation. Do not adopt Blood. Do not adopt native code now.** Rust + napi-rs is the right engine *if* a real CPU-bound hot path ever appears, and the data layout should be fixed first, in TypeScript.

What the evidence shows (Apple M1 Pro, Node 24.17, 5 isolated runs per cell, medians):

1. **Porting the same algorithm to native gives only 1.5–2.3×** (Rust 1.5–1.8×, Blood 1.9–2.3× on sequential queries over 1k–100k documents). Changing the **data layout in plain TypeScript** (interned token ids) gives **1.9–4.2×** with no native code at all. *Layout beat language.*
2. **Native on top of the better layout is where the real gain is:** `rust-interned` is **4.5–12.5× the reference** and **2.4–3× the best TypeScript** from 1k documents up. At 10k documents the p99 is 0.50 ms for `rust-interned`, 1.74 ms for `typescript-interned` and 7.97 ms for the reference.
3. **The boundary is expensive and decides everything.** An empty call costs 2 ns in JS, 15 ns in Blood and 29 ns in napi-rs. Strings are transcoded to UTF-8 at about 0.8 ns per byte, roughly 5× the JS cost. When the corpus crosses the boundary on every call (stateless batch), **native is 3–6× slower than TypeScript**. Native only pays for coarse calls over data that stays resident on the native side.
4. **Concurrency is the one capability TypeScript cannot match in-thread.**
   - Under concurrent load the TypeScript engines **block the event loop for the whole run** (a 2.8 s gap with the reference; 0 heartbeats per second).
   - Native `searchAsync` runs on the libuv pool, keeps the loop responsive (p99 loop delay of about 2 ms) and scales to about 4× on 4 threads.
   - A TypeScript worker pool also frees the loop, but delivers only 2.7–3.2× at about **4× the memory** (2 GB RSS against 0.5 GB).
5. **Blood works, and it is fast** (its kernel beat Rust on the *plain* layout, partly because the shim's flat corpus layout is cache-friendlier). It still fails every adoption criterion that is not about speed:
   - it is pre-alpha (0.0.30, released the same day),
   - it needs **775 lines of hand-written, memory-unsafe C** to reach Node,
   - its index uses 2× the native memory,
   - it cannot build a static library for macOS x64 or Windows,
   - Linux cross-builds from a Mac need Homebrew LLVM,
   - and the C shim broke once on glibc.
6. **Correctness is not the problem: safety is.** All six engines agree on more than 120,000 randomised comparisons each, on every Unicode code point and on the production `MemorySearchDriver`, and AddressSanitizer is clean. Two real hazards were still found:
   - **napi-rs silently wraps out-of-range integers.** A tenant code of `2**32 + 5` becomes tenant 5, which is a **cross-tenant read**. It is fixed by validating every integer explicitly.
   - **The first Rust upsert applied a batch only partially** when a slot in it was invalid. It is fixed by validating the whole batch before writing.

---

## 1. The module chosen, and why

**In-process full-text search**: the tokenize-and-score kernel of
`MemorySearchDriver` in `@basaltkit/search` (`packages/search/src/memory.ts`).
It works like this:

- **Tokens** are `text.toLowerCase().match(/[a-z0-9]+/g)`.
- **Every query term must match** (AND).
- **An exact token scores 2 and a prefix match scores 1.**
- **Results are sorted** by score, then by insertion order.
- **Queries are scoped to one tenant** and the results are paged.

It was chosen over the candidates the feasibility study listed:

| Candidate | Why not, or why |
|---|---|
| Permission matching (`permissionMatches`) | Pure and security-relevant, but a handful of string splits. It is boundary-dominated by construction, so it would measure only the bridge, not whether native *computes* faster. |
| ETag and signatures (hashing) | Already native: `node:crypto` is OpenSSL. A TypeScript "reference" would be a straw man. |
| `text-extract` (PDF, DOCX) | CPU-bound, but dominated by third-party parsers (pdf.js, `node:zlib`). It would benchmark those libraries, not Basalt. |
| **Search scoring** ✅ | Real Basalt semantics with a production oracle to test against. Its cost grows with data (documents × tokens × terms), which is exactly what "CPU-intensive" means. It is pure and deterministic, so three implementations can be proven identical. It is tenant-scoped, so isolation can be tested. It supports both a resident index (data stays native) and a stateless call (data crosses the boundary every time), which separates compute cost from marshalling cost. It also has an `async` story, so event-loop blocking can be measured. |

Caveat, stated up front: `MemorySearchDriver` is documented as a
*development and test* driver. Production search uses Postgres, Elasticsearch
or Meilisearch. The kernel is a realistic CPU workload, but **not a current
production bottleneck**, and §8 takes that into account.

---

## 2. Architecture of the proof of concept

```text
basalt-native/
├── packages/
│   ├── typescript/   src/index.ts: reference, naive and interned engines (raw ABI in TS)
│   ├── rust/         src/kernel.rs (pure), src/lib.rs (napi-rs glue), src/binding.ts
│   ├── blood/        lib.blood (kernel, C ABI), shim/shim.c (N-API), src/binding.ts
│   └── bridge/       src/contract.ts (the contract), src/index.ts (public API, loader)
├── benchmarks/       data.ts, worker.ts (one measurement per process), run.ts, ts-worker-pool.ts
├── tests/            conformance, differential, unicode, fallback-and-safety
├── docker/           Dockerfile.linux (arm64 native, x64 emulated)
└── results/          raw.json, summary.json, summary.md, linux-*.txt, differential-5000.txt
```

```mermaid
graph LR
    APP["consumer code"] --> API["bridge: SearchEngine / SearchIndex<br/>validation · tenant/id bookkeeping · decoding"]
    API --> RAW{"RawBinding (same ABI v1)"}
    RAW --> TS["TypeScript<br/>reference · naive · interned"]
    RAW --> RS["Rust cdylib<br/>napi-rs · plain · interned"]
    RAW --> SHIM["C shim (N-API, locks, memory)"] --> BL["Blood staticlib<br/>bk_tokenize · bk_search"]
```

**Two levels of interface:**

1. **The public API** (`SearchEngine`, `SearchIndex`: `add`, `search`, `searchAsync`, `close`, `searchOnce`, `tokenize`) is identical for every engine. Consumer code never changes when the engine does, and the conformance suite enforces this.
2. **The raw binding** (`RawBinding`, ABI version 1) is what each engine implements. In it, tenants are interned to `u32`, documents live in numbered slots, and results come back as one packed `Float64Array` (`[total, slot, score, …]`), so crossing the boundary costs as little as the format allows.
   - **The TypeScript engine implements the same raw surface.** The bridge therefore wraps all engines with the *same* code (validation, id mapping, decoding), and the measurements compare kernels plus boundary, not wrappers.

**Engine selection happens once, at load time** (never per call):

| Setting | Behaviour |
|---|---|
| `BASALT_NATIVE=off` (default) | TypeScript |
| `BASALT_NATIVE=auto` | The engine named by `BASALT_NATIVE_ENGINE` (`rust`, `rust-interned`, `blood`) if its binary loads, reports ABI 1 **and passes a conformance self-test against the TypeScript reference**; otherwise TypeScript, with the reason reported through `onFallback` |
| `BASALT_NATIVE=require` | Same, but a failure throws |

The self-test covers the cases most likely to differ between implementations: case folding, `İ` and the Kelvin sign, prefix vs exact scoring, AND semantics, tie order, paging and tenant isolation. It caught a deliberately broken binary in the tests (§5.6).

---

## 3. Implementations

All engines return **identical results**. This is proven by the tests in §5, not assumed.

### 3.1 TypeScript (reference and two variants)

| Engine | Algorithm | Why it exists |
|---|---|---|
| `typescript` | Tokenize each document **once at insert**; a query scans the tenant's pre-tokenized documents (`===` / `startsWith`) | **The reference.** Every other engine must equal it. |
| `typescript-naive` | Re-tokenizes every document **on every query** | The algorithm `MemorySearchDriver` uses today; the baseline for "what we have" |
| `typescript-interned` | Every distinct token gets an integer id and a document is a `Uint32Array`. A query scores the **vocabulary** once per term (exact 2, prefix 1) into a `Uint8Array` table, then sums table lookups per document | The "optimise in TypeScript first" alternative from the feasibility study: better data layout, same language |

### 3.2 Rust (native control)

- **napi-rs 3.18** (`napi` + `napi-derive`; 37 crates in the dependency tree). Built with `cargo build --release` (LTO fat, one codegen unit, `panic = "unwind"` so that a panic becomes a JS exception instead of aborting Node).
- **`kernel.rs`** is pure Rust (no N-API) and unit-tested with `cargo test`. It contains a byte-level UTF-8 tokenizer that reproduces V8's `toLowerCase()` exactly (§5.3), scoring, and sorting.
- **`lib.rs`** is the glue: a `NativeIndex` class holding `Arc<RwLock<Option<Index>>>`, with `searchAsync` as an `AsyncTask` on the libuv thread pool.
- **Two layouts:** `rust` (the same algorithm as `typescript`) and `rust-interned` (the same algorithm as `typescript-interned`). This separates "faster language" from "faster layout".

### 3.3 Blood (experimental)

**It works.** Blood 0.0.30 (released 2027-01-01, checksum-verified, installed only inside the PoC folder) built a C-ABI static library that a hand-written C N-API shim links into a `.node` addon.

**Integration path:**

```text
lib.blood ── blood build --release --opt 3 --emit staticlib --emit-header ──▶ libbksearch.a + bksearch.h
shim/shim.c + libbksearch.a ── clang -bundle / -shared ──▶ bk_search_blood.node
```

- **The Blood kernel** (`lib.blood`, 186 lines including tests) exports `bk_tokenize`, `bk_search` and `bk_noop` with `@export`. It does all the search work: tokenizing, scoring, tenant filtering, sorting and paging. `blood check`, `blood test` and `blood lint` all pass clean.
- **Blood exports may not hold mutable globals.** The kernel is therefore **stateless**: the index lives in C memory and is lent to each call as slices.
  - This turned out to be a *good* property for tenant isolation: there is no state in Blood that could leak between calls.
  - It forces a flat copy of the corpus in the shim, which is why the Blood index uses about 2× the native memory of Rust (§6).
- **The C shim** (`shim/shim.c`, **775 lines of memory-unsafe C**) is everything Blood cannot provide:
  - N-API value conversion,
  - ownership of the index memory and its flat copy,
  - a `pthread_rwlock` plus an atomic reference count, so an async search can never outlive its index,
  - async work on the libuv pool (`blood_thread_enter` once per foreign thread),
  - turning a Blood trap (an export returning `0`) into a JS exception, with `blood_last_trap_code()` and `blood_last_trap_msg()` read on the same thread.
- **Fairness notes:**
  - Blood release builds **keep overflow checks** on all arithmetic; Rust release builds do not. This is a safety feature, and it costs some speed.
  - No interned Blood variant was written. The layout finding (§6) is already clear from TypeScript and Rust.

### 3.4 Size of each implementation

| | Kernel | Glue / shim | Adapter (TS) | Third-party | Toolchain to build it |
|---|---:|---:|---:|---|---|
| TypeScript (3 variants) | 233 lines | — | — | none | Node 22.18+ |
| Rust (2 layouts) | 279 lines | 216 lines (safe Rust) | 48 lines | 37 crates (napi-rs) | rustup, cargo |
| Blood | 186 lines | **775 lines of C** | 15 lines | none | Blood toolchain, Clang 17+/18+, `llvm-ar` for Linux, Node headers |
| Shared bridge | — | 445 lines (`contract.ts` + `index.ts`) | — | — | — |

Release artefacts on macOS arm64: Rust `.node` 744 KiB, Blood `.node` 384 KiB. Cold build times: Rust about 19 s including dependencies (about 2 s incremental); Blood about 3 s (0.4 s cached).

---

## 4. Benchmark environment and method

| | |
|---|---|
| Machine | Apple M1 Pro, 8 cores, 16 GiB; macOS 26.6.2 (Darwin 25.6.0), arm64 |
| Runtime | Node v24.17.0, V8 13.6, N-API 10 (addons target N-API 8) |
| Compilers | rustc 1.100.1; Blood 0.0.30 (`--release --opt 3`); Apple clang 21 (`-O3`) |
| Iterations | 5 per cell; **median** reported; coefficient of variation shown for throughput |
| Isolation | Every measurement in a **fresh Node process** (`benchmarks/worker.ts`), with engines **rotated** inside each iteration so drift hits all of them alike (the rules of the monorepo's `apps/bench`) |
| Data | Deterministic generator (`benchmarks/data.ts`): a Zipf vocabulary of 5,000 pseudo-words with accents, capitals, digits and punctuation; 20–200 tokens per document; **20 tenants with Zipf-skewed sizes** (the largest holds about 23%); queries of 1–3 terms, 40% of them prefixes, aimed at tenants with the same skew. Every engine receives byte-identical input. |
| Raw data | `basalt-native/results/raw.json` (415 runs), `summary.json`, `summary.md`, `bench.log` |

Latency percentiles come from per-query `performance.now()` samples. CPU % is `process.cpuUsage()` divided by wall time, so more than 100% means more than one core. RAM is RSS, the V8 heap and, for native engines, the index's own byte count (`nativeBytes`).

**Cells to read with care:** `rust` at 1k documents (CV 32%) and `rust-interned` at 100 documents (CV 38%) were noisy; every other throughput cell has a CV at or below 12%, and most are under 2%. The Linux x64 container ran under emulation, so its absolute numbers are not comparable (§5.4).

---

## 5. Compatibility and safety results

### 5.1 Tests (the same suite for every engine)

| Suite | What it proves | Result |
|---|---|---|
| `conformance.test.ts` | Scoring, AND semantics, empty query, tenant isolation, paging, replace-in-place, duplicate ids in one batch, case folding, `searchAsync` and `searchOnce` equal to `search`, identical errors for bad input | pass, all 6 engines |
| `differential.test.ts` | Seeded random corpora of hostile text (NUL, lone surrogates, `İ`, `ı`, `ß`, `ẞ`, Kelvin, ligatures, full-width, emoji, combining marks), two-batch inserts with replacements, random paging; **every engine against the reference**, plus **the reference against the production `MemorySearchDriver`** (read-only import of its built file) | **5,000 rounds: 0 disagreements** (≈120,000 search comparisons per engine, plus tokenization of every document) |
| `unicode.test.ts` | All 1,112,064 Unicode scalar values, each in a token context, tokenize identically on every engine; asserts that **only U+0130 and U+212A** lowercase to ASCII letters or digits in V8, which is what the native tokenizers special-case | pass |
| `fallback-and-safety.test.ts` | Loader modes, ABI mismatch, self-test rejection, wrong types and out-of-range values at the *raw* boundary, freed handles, async searches that race a drop, concurrent writer and readers, GC finalizers | pass |

That is **99 tests on macOS arm64**, and **98 on Linux arm64 and x64**: the production-driver oracle is skipped in the containers because the monorepo is not mounted there. Both the Blood kernel (`blood build --asan`) and the C shim were also built with **AddressSanitizer**, and the full suite passes under it with **no reports**. (Leak detection is not available with ASan on macOS; leaks were not measured.)

### 5.2 Node.js and TypeScript

- **Node:** the addons use N-API 8, which is ABI-stable across Node versions. One binary per platform serves Node 18+, with no rebuild per Node release. The PoC runs TypeScript directly through Node's type stripping (Node 22.18+).
- **TypeScript:** the public API is identical for all engines, typechecked with TypeScript 7.1.2 in `strict` mode with `erasableSyntaxOnly`. Consumers see no engine-specific types.

### 5.3 Platforms and architectures

| Platform | TypeScript | Rust (napi-rs) | Blood |
|---|---|---|---|
| macOS arm64 | ✅ | ✅ built and tested | ✅ built and tested |
| Linux arm64 (Ubuntu 24.04, native container) | ✅ | ✅ built and tested (98/98) | ✅ built and tested (98/98) *after fixing the shim for glibc* |
| Linux x64 (Ubuntu 24.04, **emulated** container) | ✅ | ✅ built and tested (98/98) | ✅ built and tested (98/98). Blood's default x86-64 target requires AVX2 (Haswell/Zen or newer) |
| macOS x64 | ✅ | ⚠️ not built here (needs `rustup target add x86_64-apple-darwin`; routinely supported by napi-rs) | ❌ `--emit staticlib` refuses x86_64 Apple: "supports Blood's arm64 Apple slices only" |
| Windows x64 | ✅ | ⚠️ not built (napi-rs supports it) | ❌ `--emit staticlib` unsupported on Windows; only `cdylib`, so the shim design would have to change |
| Linux musl (Alpine) | ✅ | ⚠️ not built (napi-rs supports it) | ⚠️ no short target name; only through an LLVM triple; untested |
| Cross-compiling Linux from a Mac | n/a | needs a cross linker (`cross`/zig) | needs Homebrew LLVM (`llvm-ar`). **Not installed**, to leave the machine unchanged; Linux was built natively in containers instead |

Linux arm64 reproduces the macOS ratios (10k documents, one run): TypeScript 452 qps, Rust 831 (1.84×), Blood 956 (2.11×).

### 5.4 Distribution of binaries

- **Recommended model, if native is ever adopted:** the esbuild / napi-rs pattern. That is one optional npm package per platform (`os`/`cpu`/`libc` fields) and a loader package with no native dependency, with prebuilt binaries only (no `node-gyp`, no postinstall download), published with provenance.
  - For Rust the tooling exists (`@napi-rs/cli`, GitHub Actions matrices).
  - For Blood, Basalt would have to build and maintain the whole matrix itself, and two of the target cells (macOS x64, Windows) are impossible with the current design.
- **Nothing was published**, and no package of the monorepo gained a dependency.

### 5.5 Memory management

| Engine | Model | What was verified |
|---|---|---|
| TypeScript | GC | Highest memory: 649 MB of heap for 100k documents (one JS string per token) |
| Rust | Ownership; `Arc<RwLock<Option<Index>>>`; napi-rs class finalizer; explicit `dropIndex` | An async search holds an `Arc`, so a drop cannot free memory under it (tested) |
| Blood | Kernel: ownership, no GC, no mutable globals, everything freed at return. Index: **C `malloc`** owned by the shim, an atomic reference count (1 for JS plus 1 per in-flight async search) and a `pthread_rwlock` | ASan clean; race of 16 async searches against a drop: each either completes or rejects with "dropped" (tested) |

### 5.6 Error handling

- **TypeScript errors, identical across engines:** the bridge validates every input first (types, lengths, integer ranges, with a 1,000-character query and a 3,000,000-character text cap), so every engine throws the same `TypeError` or `RangeError`.
- **Defence in depth at the raw boundary** (called directly, bypassing the bridge):
  - The **Blood shim** type-checks and range-checks every argument and throws.
  - **napi-rs silently applied `ToUint32`.** `-1` became 4294967295, `2**32 + 5` became 5 and `1.5` became 1, with no error. For a tenant code, that is a **cross-tenant read**. *Fixed:* integers now cross as `f64` and are checked in Rust (`to_u32`). **Lesson:** never trust a binding generator's implicit numeric coercion for security-relevant values.
  - **All-or-nothing batches.** The first Rust `upsert` applied the valid slots of a batch before failing on an invalid one. *Fixed:* the whole batch is validated before any write. The Blood shim did this from the start.
- **Panics and traps:**
  - Rust panics unwind into JS exceptions (`panic = "unwind"`).
  - A Blood trap makes an export return `0`. The shim treats `0` as failure (it never means success) and reports `blood_last_trap_code`/`msg`, read on the same thread. Blood's checked arithmetic means a score overflow **traps** rather than wrapping: a fail-safe error instead of a wrong answer.
- **The load-time self-test** rejects a binary that loads but answers differently. It caught a deliberately wrong tokenizer (ASCII-only lowercasing, the classic port bug), and the engine fell back to TypeScript with the reason reported.

### 5.7 Risk of blocking the event loop

- **Every synchronous `search`, native or not, blocks the event loop for its full duration.** Native only shortens it.
- **Only `searchAsync` on the native engines leaves the loop free** (the libuv pool). Two caveats follow from that:
  - The pool has **4 threads by default** (`UV_THREADPOOL_SIZE`) and is **shared with `fs`, `dns.lookup`, `crypto` and `zlib`**. Sustained CPU-bound search would delay file I/O and DNS for the whole process, so a dedicated thread pool, or a cap on in-flight searches, would be mandatory in production.
  - The TypeScript `searchAsync` is `async` in name only: it runs inline.

---

## 6. Comparative results

All figures are medians of 5 isolated runs on macOS arm64. "×" is throughput relative to the `typescript` reference.

### 6.1 Cost of crossing the boundary (ns per call)

| engine | empty call | 16 B string | 256 B | 4 KiB | 64 KiB | tokenize 256 B → array |
|---|---:|---:|---:|---:|---:|---:|
| TypeScript | **2** | 32 | 68 | 683 | 10,421 | 1,210 |
| Rust (napi-rs) | 29 | 102 | 316 | 3,415 | 52,940 | 6,039 |
| Blood (C shim) | 15 | 73 | 293 | 3,393 | 52,938 | 4,626 |

- **An empty call costs 7–14× the JS equivalent.** The C shim is leaner per call than napi-rs's generated glue.
- **Strings cost about 0.8 ns per byte to transcode to UTF-8**, about 5× V8's `Buffer.byteLength`.
- **Returning many small strings is worst of all:** tokenize-to-array is 4–5× slower native, because each token becomes a new JS string.

### 6.2 Sequential queries over a resident index

| documents | metric | TS reference | TS naive (today's driver) | **TS interned** | Rust | **Rust interned** | Blood |
|---|---|---:|---:|---:|---:|---:|---:|
| 100 | qps | 55,882 | 14,692 (0.26×) | 25,462 (0.46×) | 83,496 (1.49×) | 55,931 (1.00×) | **106,172 (1.90×)** |
| 1,000 | qps | 4,792 | 1,214 (0.25×) | 8,904 (1.86×) | 7,587 (1.58×) | **21,811 (4.55×)** | 10,168 (2.12×) |
| 1,000 | p99 ms | 0.887 | 2.386 | 0.292 | 0.626 | **0.111** | 0.418 |
| 10,000 | qps | 478 | 137 (0.29×) | 2,026 (4.24×) | 862 (1.81×) | **5,976 (12.51×)** | 1,081 (2.26×) |
| 10,000 | mean / p95 / p99 ms | 2.09 / 5.96 / 7.97 | 7.30 / 17.5 / 19.4 | 0.49 / 1.21 / 1.74 | 1.16 / 3.45 / 4.75 | **0.17 / 0.38 / 0.50** | 0.93 / 2.69 / 3.65 |
| 100,000 | qps | 46.4 | — | 180 (3.89×) | 80.5 (1.74×) | **468 (10.10×)** | 97.9 (2.11×) |
| 100,000 | mean / p99 ms | 21.6 / 83.2 | — | 5.55 / 18.2 | 12.4 / 49.2 | **2.13 / 5.99** | 10.2 / 39.0 |
| 100,000 | RSS / native MB | 866 / 0 | — | 533 / 0 | 710 / 131 | 585 / 55 | 712 / 254 |

CPU stayed at about 100% of one core for every sequential run: these are single-threaded comparisons.

**Reading it:**

- **Same algorithm, native:** 1.5–2.3×. That is real, but modest.
- **Better layout, same language** (TS interned): 1.9–4.2× from 1k documents up. It *loses* on tiny corpora (0.46× at 100 documents), because scoring the whole vocabulary per query dominates there.
- **Better layout plus native** (Rust interned): 4.5–12.5×, which is **2.4–3.0× the best TypeScript**.
- **Today's driver algorithm** (naive) is 3.5–4× slower than the reference. Pre-tokenizing at insert time, a pure TS change, is worth more than the native port of the reference.

### 6.3 Stateless calls (the whole corpus crosses the boundary on every call)

| documents | TS qps | Rust qps | Blood qps |
|---|---:|---:|---:|
| 100 | 12,461 | 3,365 (0.27×) | 1,833 (0.15×) |
| 1,000 | 1,095 | 330 (0.30×) | 179 (0.16×) |
| 10,000 | 102 | 31.5 (0.31×) | 17.1 (0.17×) |

**Native is 3–6× slower** when data is not resident, because copying and transcoding every string costs more than the kernel saves. Blood is slowest here because its shim tokenizes into a flat buffer *and then* copies it again.

### 6.4 Concurrency: 50k documents, `searchAsync`, 240 queries

| in flight | TS reference | TS interned | TS worker pool (4) | Rust | **Rust interned** | Blood |
|---|---:|---:|---:|---:|---:|---:|
| 1: qps | 85 | 361 | 84 | 151 | **936** | 186 |
| 4: qps | 85 | 362 | 234 | 599 | **3,855** | 744 |
| 16: qps | 86 | 362 | 260 | 601 | **3,982** | 748 |
| 64: qps | 86 | 361 | 271 | 603 | **3,963** | 746 |
| 16: p50 / p99 ms | 180 / 294 | 42 / 65 | 32 / 189 | 25 / 50 | **3.8 / 6.2** | 20 / 38 |
| CPU % at 16 | 102 | 104 | 319 | 399 | 415 | 397 |
| **Event loop: longest stall** | **2,788 ms** | **664 ms** | 5.8 ms | 3.3 ms | 1.7 ms | 3.4 ms |
| Heartbeats per second (a free loop gives about 900) | **0** | **0** | 838 | 895 | 995 | 906 |
| RSS MB | 528 | 372 | **2,008** | 457 | 392 | 460 |

- **The TypeScript engines run every "async" search inline.** The loop does not breathe until the whole load is done, so a real server would stop answering health checks and timers for the duration.
- **The native engines scale about 4× on the 4 libuv threads**, and the loop stays responsive.
- **A TypeScript worker pool also frees the loop**, but holds one index copy per worker (about 4× the memory) and pays `postMessage` cloning on every query.

### 6.5 Index build, startup and memory

| 100k documents | TS | TS interned | Rust | Rust interned | Blood |
|---|---:|---:|---:|---:|---:|
| build ms | 851 | 1,261 | 691 | 919 | **670** |
| JS heap MB (the corpus itself is about 212) | 649 | 233 | 212 | 212 | 212 |
| native MB | 0 | 0 | 131 | **55** | 254 |
| RSS MB | 851 | **520** | 704 | 585 | 712 |

- **Cold start** (import, `dlopen`, ABI check, self-test, first query): about 3.2 ms for every native engine against about 0.5 ms for TypeScript. That is irrelevant for a server.
- **Blood's index is the largest native one**, because the shim keeps per-document tokens plus the flat copy that `bk_search` scans. It is also rebuilt on every upsert, which is O(corpus) and fine for bulk loads but not for a stream of single-document updates.

---

## 7. Limitations found

### Blood (0.0.30)

- **Pre-alpha, with no compatibility promise before 1.0.** 0.0.28, 0.0.29 and 0.0.30 shipped on three consecutive days. The project takes no outside pull requests.
- **No Node or N-API integration.** The route to Node is a C shim that Basalt would own: 775 lines here, and the riskiest code in the engine.
- **Exports cannot hold mutable state**, which pushes index ownership into C (or into `std.hot` boxes behind opaque handles, which this PoC did not try). There are no slice returns, so results go out through caller-provided `mut` buffers.
- **Platform gaps:**
  - `staticlib` is not available for macOS x64 or Windows, where only `cdylib` exists.
  - musl is reachable only through an LLVM triple.
  - Cross-building Linux from a Mac needs Homebrew LLVM.
  - x86-64 code requires AVX2 by default.
- **Trap sentinel:** a trapping export returns `0`. Every exported decision must therefore use a tri-state result, because `0` can never mean success.
- **Language gaps met in practice:** no `String` type, no imports (only full paths), and no `dyn`. None of these blocked this kernel.

### The PoC itself

- **One kernel, one machine class.** The macOS figures are from one Apple M1 Pro. Linux arm64 reproduces the ratios; Linux x64 ran only under emulation.
- **Untested:** Windows, macOS x64 and Alpine/musl, for Rust and for Blood.
- **Partial workload:** filters (`filters` in the driver) and `remove`/`clearTenant` were left out of the kernel, and Blood has no interned variant.
- **Not production-sized:** no fuzzing of the C ABI beyond the randomised differential tests, and no leak measurement on macOS.
- **The kernel models a development driver.** The gains measured are real for this workload, but no production Basalt request path was shown to be CPU-bound on it.

---

## 8. Technical risks

| Risk | Evidence from this PoC | Severity |
|---|---|---|
| **Cross-tenant read through numeric coercion** at the boundary | napi-rs `u32` parameters wrap `2**32 + 5` to `5` without an error | **Critical**, fixed here; must be a rule for any binding |
| Partially applied writes on error | The first Rust upsert version | High, fixed; needs all-or-nothing as a contract |
| Memory-unsafe glue under tenant data | 775 lines of C for Blood; ASan-clean, but only as good as the tests | High for Blood; low for Rust (safe Rust glue) |
| Implementations drift apart | Prevented by the exhaustive Unicode test, 5,000-round differential tests and the load-time self-test, which **must** ship with any native engine | High without those tests |
| Event-loop or thread-pool starvation | Sync native still blocks; async native competes with `fs`, `dns` and `crypto` on 4 shared threads | Medium |
| Portability breakage | The Blood shim failed on glibc (`_POSIX_C_SOURCE`) and worked on macOS | Medium, and recurring for C |
| Toolchain churn | Blood shipped three releases in three days, with no back-compat | High for Blood |
| Distribution matrix | Per-platform prebuilds, provenance and CI runners; two Blood cells impossible today | Medium (Rust) / High (Blood) |
| Maintenance | Three languages (TS, Rust/Blood, C) in a TS-first project | Medium |

---

## 9. Approval criteria, and the verdict

Evaluated against §9 of the feasibility study and the brief ("measurable gains that justify the added complexity"):

| Criterion | Blood | Rust + napi-rs |
|---|---|---|
| Stable language and ABI, tested release targets on Linux arm64, musl and Windows | ❌ pre-alpha, gaps | ✅ mature ecosystem |
| Builds into a `.node` on all supported platforms | ❌ not macOS x64 or Windows `staticlib` | ✅ (not all verified here) |
| Zero differential disagreements, no trap becomes "allow", ASan clean | ✅ | ✅ |
| Within about 20% of the Rust control | ✅ faster than Rust on the plain layout | control |
| **At least 20% end-to-end gain on a *real* Basalt hot path** | ❌ not demonstrated: the kernel models a dev-only driver | ❌ same |
| **Beats the cheapest alternative by enough to pay for itself** | ❌ plain-layout native (2.1–2.3×) ≤ TS layout fix (1.9–4.2×) | ⚠️ yes, with the better layout (2.4–3× the best TS, plus off-loop concurrency), but only for an in-process CPU-bound workload Basalt does not have today |
| Automatic fallback tested, install never fails | ✅ | ✅ |
| Public API, tenancy and error semantics identical | ✅ | ✅ after the two fixes |
| Added toolchain, CI and security-review cost acceptable | ❌ unsafe C shim, custom build matrix | ⚠️ acceptable *if* a workload needs it |

**Verdict:**

1. **Keep the TypeScript implementation** across the framework. **Do not adopt Blood.** Re-evaluate it when it reaches 1.0 with an ABI and stability policy, static-library support on every Node platform, and first-party Node bindings (or a documented, stable embedding contract).
2. **Do not introduce native code into Basalt now.** The gains are real, but the workload that shows them is not a production bottleneck, and most of the gain is available in TypeScript (data layout, pre-tokenization, worker threads for isolation).
3. **If a CPU-bound, in-process hot path appears, Rust + napi-rs is the approved engine.** It is the only one that clears the bar, and only as:
   - an **optional** per-platform package behind the bridge pattern (`off` by default, a self-test at load, automatic TypeScript fallback),
   - with **resident data** and coarse `async` calls,
   - with the data-layout improvement done first.

---

## 10. Potential future applications in the Basalt ecosystem

Ordered by expected value. Nothing here is a commitment; each item would need its own measurement on a real workload first.

1. **Data layout before language, everywhere (no native code):**
   - `MemorySearchDriver` could pre-tokenize at index time, which is about 3.5× here.
   - It could also intern token ids, which is about 4× at 10k documents.

   This is a small TypeScript change, not made here because production code was out of scope.
2. **An embedded search engine for the long tail of small tenants:** an optional `@basaltkit/search-native`. For tenants too small to justify Meilisearch or Elasticsearch, a resident, tenant-partitioned `rust-interned` index gives sub-millisecond p99 at 10k documents per tenant, with the event loop free. This is the one scenario in which this PoC's numbers translate directly.
3. **Coarse CPU-bound plugins, which should stay with existing native libraries:** text extraction, spreadsheet exports, image work and compression are already best served by mature libraries (libvips via `image-sharp`, `node:zlib`, `node:crypto`). Basalt should wrap them, not rewrite them.
4. **Portable pure logic** (permission matching, a future declarative policy engine): **WebAssembly**, not N-API, if it is ever needed. It is portable to the browser, the edge and other hosts.
   - The boundary numbers here show that these are fine-grained calls where native would *lose* to the JIT anyway.
   - Their value is portability and a single source of truth, not speed.
5. **Reusable engineering from this PoC**, whatever language wins later:
   - the raw-ABI and bridge pattern with load-time selection,
   - the conformance self-test,
   - exhaustive Unicode and randomised differential testing against the production implementation,
   - per-process benchmarks with event-loop heartbeat measurement,
   - the two boundary rules: validate every integer explicitly, and make every batch all-or-nothing.

---

## Appendix: reproduce

```bash
cd ../basalt-native   # from this repository's root
npm install && npm run build && npm test          # 99 tests
DIFF_ROUNDS=5000 node --test tests/differential.test.ts
npm run bench                                      # about 20 minutes → results/summary.md
docker build --platform linux/arm64 -f docker/Dockerfile.linux -t basalt-native-poc:arm64 . \
  && docker run --rm --platform linux/arm64 basalt-native-poc:arm64
```

To remove the experiment entirely: `rm -rf ../basalt-native` (from this repository's root), and optionally `docker rmi basalt-native-poc:arm64 basalt-native-poc:amd64`.
