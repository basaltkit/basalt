# Basalt Native — technical feasibility study

| Field | Value |
|---|---|
| **Status** | Research — no production code changed |
| **Date** | 2027-01-01 |
| **Question** | Should Basalt grow a hybrid architecture with a native core written in Blood, kept compatible with Node.js and TypeScript, as a possible seed for Basalt 2.0? |
| **Short answer** | **Not now, and not as a request-path core.** Blood is ten days old and pre-alpha; it has C-ABI export but no Node integration, and its ownership checker is still known to accept some unsafe programs. More importantly, the measured cost Basalt adds per request is small, and almost all of it sits in places that *cannot* cross a native boundary (user closures, Zod schemas, `AsyncLocalStorage`). A small, isolated proof of concept is still worth doing, to measure the boundary and to keep the option open, under the strict go/no-go criteria in §9. |

---

## 0. Executive summary

1. **Blood is not ready to sit inside the framework.** It is "early pre-alpha… with no backward compatibility before 1.0". It was announced on 2026-12-22, Windows is experimental, the bundled crypto/TLS is marked unaudited, the project takes no outside pull requests, and there is no N-API story at all. What it *does* have is exactly the minimum a bridge needs: `@export` functions with a C ABI, `--emit cdylib|staticlib`, `--emit-header`, and a `wasm32-unknown-unknown` target.
2. **Basalt's own overhead is not where the time goes.** The harness in `apps/bench` measures Basalt on Fastify at **83–88% of raw Fastify** throughput (`GET /health` 49.9k vs 59.9k req/s; Zod `POST /echo` 34.5k vs 39.1k). The ceiling that bounds a real tenant request is Postgres, Redis and the network, not this 12–17% slice.
3. **Most of that slice cannot move to native anyway.** Handlers, Zod schemas, policies (`definePolicy`), DI factories, plugin hooks and tenant resolvers are *user JavaScript closures*. A native core would have to call back into V8 for each of them. N-API round-trips plus marshalling of strings and objects typically cost as much as the work they replace, or more.
4. **Prisma is the industry counter-example.** Prisma spent years on a Rust query engine reached over a native/serialisation boundary, then moved the default client to a TypeScript query compiler (Prisma 7). Part of the reason was that the cross-language hop cost more than it saved. Basalt already supports that engine-less path (`@prisma/adapter-pg`, see `packages/prisma`).
5. **Where native genuinely helps, it is leaf, CPU-bound work, and Basalt already uses native there**: `node:crypto` (OpenSSL) for `secret-box`, ETags and signatures, and libvips via `image-sharp`. The remaining CPU-heavy candidates (`text-extract`, `exports-xlsx`, search scoring) are opt-in plugins, not the core.
6. **Recommendation:**
   - Keep the Basalt Core in TypeScript.
   - Do not create a "Basalt Native" request core.
   - Run a time-boxed, out-of-tree PoC (§7) that measures the Blood ↔ Node boundary with two kernels: permission matching, which is tiny and boundary-dominated, and a batch or CPU-heavy kernel, which is amortised.
   - Build a Rust + napi-rs twin of each kernel as the control.
   - Judge the result with the criteria in §9. If the long-term goal is a *reusable core for several languages*, the better first investment is a **portable specification with conformance tests** (and WASM for pure decision logic), not a native runtime.

---

## 1. Diagnosis of the current architecture

Sources: `ARCHITECTURE.md` (RFC-0001), `packages/*/src`, `apps/bench`, `apps/docs/guide/benchmarks.md`.

### 1.1 Shape

- **Four layers:** infrastructure (http/adapters, prisma, queue, storage, cache, mailer, scheduler), then the SaaS domain (auth, tenancy, subscriptions, permissions, audit, activity, notifications), then product (dashboard, admin, sdk), then the user app.
- **The core is small and HTTP-neutral.** `@basaltkit/core` is about 1.5k lines (container, plugin lifecycle, context, hooks, tracing, metrics, secret-box). `@basaltkit/http` is about 6.5k lines (route definition, pipeline, OpenAPI, idempotency, SSE, multipart, security headers).
- **Adapter-agnostic by rule.** `@basaltkit/fastify`, `@basaltkit/express` and `@basaltkit/hono` each own their router and server. The route pipeline is byte-for-byte identical across them, and every new capability must work on all three.
- **Context propagation uses `AsyncLocalStorage`** (`packages/core/src/context.ts`, `tracing.ts`). Tenancy, logger, cache key prefixes, Prisma scoping and audit all read the ambient context.
- **Integrate, don't reinvent** is an explicit anti-goal in RFC-0001 §1.2: Basalt does not reimplement the ORM, the HTTP server, validation (Zod) or queues (BullMQ).

### 1.2 Where time goes on a request

For a typical authenticated, tenant-scoped, validated request, in order:

1. Socket, HTTP parse and router in the adapter (Fastify, Express or Hono). This is native/C++ in Node for parsing (llhttp), plus JS in the router.
2. Basalt pipeline: request scope (`Container.createScope()`), `AsyncLocalStorage.run`, route metadata, auth guard, `meta.can`, Zod parse. This is the measured 12–17%.
3. The handler: user code, usually one to five Prisma queries.
4. Database and Redis round-trips. These take milliseconds, while step 2 takes microseconds.
5. Serialisation and reply.

In a real SaaS request, step 4 is two to three orders of magnitude larger than step 2. Even if a native core made step 2 cost *zero*, end-to-end latency on real endpoints would move by low single-digit percent.

### 1.3 Hot paths in the code, and their nature

| Concern | Where | Nature | Crosses into user code? |
|---|---|---|---|
| DI resolution | `core/container.ts`: `Map<symbol, Binding>`, lifetime checks, cycle and captive detection | O(1) map lookups, then **calls a JS factory** | Yes, every factory |
| Plugin system | `core/plugin.ts`, `hooks.ts` | Boot-time ordering plus runtime hook fan-out | Yes, every hook |
| Routing | each adapter's own router | Already optimised (find-my-way on Fastify) | Handler is user code |
| Request context / tenancy | `core/context.ts`, `tenancy/src/*` | `AsyncLocalStorage`, resolvers (header, subdomain, custom domain) | Resolvers and stores are user or driver code |
| RBAC | `permissions/match.ts`: `permissionMatches`, `permitted` | Pure string-segment matching, no dependencies | No (pure) |
| ABAC | `permissions/index.ts`: `Gate`, `definePolicy`, `PolicyFilter` | **User closures** returning booleans or Prisma `where` | Yes |
| Validation | Zod schemas declared by the app | Zod's interpreter over user schema objects, plus refinements and transforms as closures | Yes |
| Cache | `cache` (memory), `cache-redis`, `cache-tiered` | I/O-bound (Redis) or a trivial `Map` | Serialisers |
| Event bus / outbox | `events/index.ts`, `outbox.ts` (+ prisma/sqlite stores) | Listener fan-out (closures) plus a transactional DB outbox | Yes, listeners |
| Job queue | `queue` plus bullmq/kafka/rabbitmq/sqs drivers | I/O-bound, broker-side | Yes, job handlers |
| Crypto | `secret-box`, `http/etag.ts` (`createHash('sha1')`), signatures | **Already native** (OpenSSL via `node:crypto`) | No |

The pattern is consistent: almost every hot path is either **pure and tiny** (so the boundary would dominate), **I/O-bound** (so native changes nothing), or **a dispatcher into user closures** (so native would have to call back into V8).

---

## 2. Technical viability of Blood

Primary sources: the project README and `docs/targets.md`, `docs/guide/ffi.md` and `docs/guide/traps.md` in `github.com/anomalyco/blood`; `blood-lang.org` and its `llms.txt`. One secondary source, Flavio Copes' write-up of 2026-12-24, is labelled where used. Not read: the releases page, the concurrency, packages, effects and ownership guides, the changelog and `SECURITY.md`. The latest version number is therefore unconfirmed (0.0.18–0.0.23 appear in the sources).

### 2.1 What Blood is

- **Maker and licence:** a systems language by Anomaly (the OpenCode team), MIT-licensed, with a self-hosting compiler. Announced **2026-12-22**.
- **Maturity:** "early pre-alpha and will change a lot, with no backward compatibility before 1.0." The project is **not taking outside pull requests** (issues are open).
- **Memory model:** compile-time ownership, no GC, no lifetime annotations. Borrows are passed as `f(x)`, `f(mut x)` and `f(move x)`; there are linear types for resources, and `std.Unsafe` is restricted to std, the compiler and packages that declare `ffi`. *Secondary source only:* "the checker still accepts some unsafe programs today."
- **Effects:** `needs { … }` for services, `fails { … }` for errors, `provide { … }` for wiring, all resolved at compile time. This is conceptually close to Basalt's DI tokens, which is interesting for design but does not help interop.
- **Concurrency:** structured concurrency (scope, fork, all, race, with_timeout, channels, Mutex, atomics), plus a deterministic test runner.
- **Tooling:** `blood pkg` (with a lockfile), `check/test/build/bench/profile/lint`, an LSP, property tests and model checking (`pkg/verify`). No debugger is documented.
- **Stated gaps ("Not here yet"):** no imports (full paths only), no `dyn`, no associated types or generic trait methods, no `String` type, no `Map.iter()`/`Vec.iter()`, and second-class closures that cannot name failures.
- **Security notes:** the bundled crypto and TLS are marked unaudited ("do not use them in production").

### 2.2 Targets and platforms

| Target | Status per `docs/targets.md` | Relevance to Basalt users |
|---|---|---|
| macOS arm64 (15+) | Tested in CI and release | Developer laptops |
| Linux x64 (glibc 2.27+, **Haswell/Zen or newer**) | Tested in CI and release | Most production servers |
| Linux arm64 | Cross-built, QEMU-smoked | Graviton/Ampere servers: not truly tested |
| macOS x64 | Cross-compile only, no staticlib, no CI | Older Macs |
| Windows x64 | **Experimental** | Windows developers, and Windows is a Node-supported OS |
| Linux musl (Alpine) | Cross-compile only | **Common Docker base images** |
| wasm32-unknown-unknown / wasm32-wasip1 | cdylib; unknown-unknown tested in CI (browser demos); single-threaded; WASI limited to stdio | Portable fallback |

Basalt today runs anywhere Node 22+ runs. A native dependency would **narrow** that to Blood's tested matrix. Alpine/musl and Windows would be gaps from day one, and so would the CPU floor: a Linux x64 box older than Haswell could not load the binary.

### 2.3 Interoperability

| Question | Answer | Evidence |
|---|---|---|
| Can Blood call C? | **Yes.** `extern service S { fn op(..) = "c_symbol" }` with an `ffi` declaration and link settings (`c_sources`, `libs`, `include_dirs`) | `ffi.md` |
| Can Blood export a C ABI? | **Yes.** `@export("name") pub fn …`, `@repr(C)` structs, `--emit-header out.h` | `ffi.md` |
| Shared or static libraries? | **Yes.** `--emit cdylib` / `staticlib` / `dylib`, with some target holes (no staticlib on macOS x64 or Windows) | `ffi.md`, `targets.md` |
| N-API / Node integration? | **None.** No bindings, no docs, no examples | absent from all sources |
| JS interop? | Only WASM glue notes (u32 `>>> 0`, u64 `BigInt`, refreshing views after `memory.grow`) | `ffi.md` |
| Trap behaviour across the ABI | Native staticlib/cdylib functions "return 0 on trap" | `ffi.md` |

**Consequence: N-API is reachable, but only indirectly.** The realistic path is:

```
Blood (@export, C ABI) ──staticlib──▶ C shim (node_api.h) ──▶ .node addon ──▶ JS loader
```

The C shim converts `napi_value` to and from C types, owns every allocation that crosses the boundary, and maps traps to JS errors. It is hand-written C and is itself memory-unsafe code. So the safety argument for Blood applies only *inside* the Blood part, and the shim becomes the riskiest line of code in the framework. Calling a cdylib straight from JS through an FFI library such as `koffi` avoids writing C, but it adds a third-party native dependency and per-call overhead that is usually *higher* than N-API's.

The trap semantics are a serious issue for authorisation. If an exported `check()` returns `0` on a trap and `0` also means "allowed", or could be read that way, a crash becomes an **allow**. Every exported decision function would need an explicit tri-state result (`ALLOW=1`, `DENY=2`, anything else is an error that denies), as §5.3 specifies.

### 2.4 Verdict on Blood

**Technically possible for an experiment; not acceptable for anything Basalt ships.** The blockers are not about performance:

- **No compatibility promise.** Every Blood release may break the exported ABI and the source, and Basalt would inherit that churn in a package people deploy.
- **Single-vendor, closed contribution model.** Basalt cannot fix a compiler bug it hits.
- **Platform matrix narrower than Node's:** Windows is experimental, musl is untested, and there is a CPU floor.
- **Memory-safety guarantees still maturing**, and they would sit under the authorisation and tenant-isolation code, where an escape becomes a cross-tenant leak.
- **No Node integration**, so Basalt would own a C shim in Blood's place.

**Re-evaluation trigger:** Blood ships 1.0 with an ABI/edition stability policy; Linux arm64, musl and Windows become tested targets; the checker soundness issues are closed; and it has either first-party N-API bindings or a documented, stable C-ABI and WASM contract. Until then, Blood is at most a **PoC subject**, never a dependency.

---

## 3. Proposed hybrid architecture, and what belongs where

The four-part split requested, evaluated honestly:

```mermaid
graph TB
    APP["User app"] --> SDK["Basalt SDK<br/>(public API: today's @basaltkit/* exports)"]
    SDK --> CORE["Basalt Core (TypeScript)<br/>DI · plugins · pipeline · tenancy · Gate · Zod"]
    CORE -. optional, per-kernel .-> BRIDGE["Basalt Bridge<br/>loader · capability probe · fallback · differential checks"]
    BRIDGE -. N-API (.node) .-> NATIVE["Basalt Native (experimental)<br/>pure kernels only"]
    BRIDGE -. WebAssembly .-> WASM["Same kernels as .wasm<br/>(portable fallback / browser)"]
    CORE --> TS["TS reference kernels<br/>(always present, source of truth)"]
```

- **Basalt SDK:** nothing new is needed. The public surface *is* today's `@basaltkit/*` exports. The rule is that **no public type or signature may change because a kernel is native**.
- **Basalt Core:** it stays TypeScript and stays the source of truth.
- **Basalt Bridge:** a small internal package (hypothetically `@basaltkit/native-bridge`). It loads an optional binary, probes its ABI version, and routes a *kernel* to native or to TS.
- **Basalt Native:** if it exists at all, it is a set of **pure, closure-free kernels** behind a C ABI. It is never the request pipeline, the container or the plugin host.

### 3.1 Module-by-module decision

| Module | Decision | Reasoning |
|---|---|---|
| **Dependency Injection** | **Stay in TS** | Every resolution ends by calling a JS factory; the instance graph lives in the V8 heap. A native container would hold opaque handles and call back into JS for each build, which is strictly slower. The container is already O(1) and allocation-free on the hot path (`singletonBuilds` counter). |
| **Plugin system** | **Stay in TS** | Plugins are npm packages with JS lifecycle hooks, and the ecosystem *is* the plugin API. Nothing to accelerate. Boot-time ordering is a one-off cost. |
| **Routing** | **Stay in the adapters** | Basalt deliberately does not own a router: Fastify, Express and Hono do, which is the adapter-agnostic rule. A native router would duplicate find-my-way, break parity across the three adapters, and save microseconds that the bench already attributes to the adapters themselves. If raw HTTP throughput ever matters, the lever is a **native HTTP server adapter** (for example one on uWebSockets.js) as a fourth adapter, not a native Basalt router. |
| **Multi-tenancy** | **Stay in TS** (non-negotiable) | Tenant identity propagates through `AsyncLocalStorage`, which native code cannot see. Isolation is enforced in the Prisma extension and schema-per-tenant or database-per-tenant routing. Moving the resolver native would put *the* isolation boundary behind the riskiest code (the C shim) for no measurable gain. |
| **RBAC (permission matching)** | **PoC candidate only** | `permissionMatches`/`permitted` is pure and dependency-free, with a browser twin (`@basaltkit/permissions/match`), so it is a perfect *measurement* kernel. It is also a few string splits on short strings: per call, native will almost certainly **lose** to the JIT once the boundary is counted. It could only win as a batch (`permitted(granted[], requested[])` over thousands of checks, as in access reports or list filtering). |
| **ABAC (`Gate`, policies)** | **Stay in TS** | Policies are user closures returning booleans or Prisma `where` objects. Without a declarative policy language there is nothing to compile natively. *Possible long-term track:* a declarative policy subset (Cedar-like) evaluated by a portable engine, which is a design project rather than a port. |
| **Validation engine** | **Stay with Zod** | Schemas are user objects with closures (refine, transform, preprocess), and RFC-0001 forbids reinventing validation. A native validator would need to serialise every body across the boundary and re-implement Zod semantics bit for bit. Schema *compilation* to specialised JS (the ajv/typia approach) would beat native here if validation ever shows up in a profile. |
| **Cache** | **Stay in TS** | Either a `Map` (memory driver) or network I/O (Redis). Native changes nothing. Tenant key prefixing must stay next to the context. |
| **Event bus** | **Stay in TS** | Listener fan-out into closures, plus a transactional DB outbox. Its correctness depends on the Prisma transaction, not on CPU. |
| **Job queue** | **Stay in TS** | Broker-bound (BullMQ, Kafka, RabbitMQ, SQS), with JS job handlers. |
| *(beyond the list)* `text-extract`, `exports-xlsx`, search scoring, large-file hashing | **Best native candidates**, as opt-in leaf plugins | CPU-bound, bulk in and bulk out, one boundary crossing per *document* rather than per request. This is where native pays off, but mature Rust/C libraries (with napi-rs) already exist for most of it, and `image-sharp` shows the pattern works. |

**Net result:** no module in the requested list *justifies* a native implementation for production. One (RBAC matching) is a good **instrument** for measuring the bridge. The only places where native code plausibly wins are outside the core, and those wins come from existing native libraries rather than from a new language.

---

## 4. Benefits and risks

### 4.1 Potential benefits

- **Predictable latency** for CPU-bound leaf work (no GC pauses inside the kernel).
- **A portable kernel** (via C ABI or WASM) that the browser, Node and other hosts could share. This is a real benefit for *pure decision logic*, and permission matching already has a browser twin for exactly this reason.
- **Early knowledge** of Blood's effect system, which maps unusually well onto Basalt's token-based DI. That is worth learning from even if Basalt never ships Blood.

### 4.2 Risks

| Risk | Severity | Notes |
|---|---|---|
| Boundary cost exceeds kernel cost | High (likely) | Per-call N-API overhead plus UTF-8 string copies on short inputs. Must be measured, not assumed (§7). |
| Memory-unsafe shim under authz or tenancy | **Critical** | One bug in the shared address space affects every tenant in the process. |
| Trap reported as `0` misread as allow | **Critical** | Requires a tri-state ABI and fail-closed wrappers. |
| Behavioural drift between the TS and native implementations | **Critical** for authz | Two implementations of a security rule diverge; the browser-twin drift described in `match.ts` already happened once. Requires differential and property tests in CI. |
| Install failures (missing prebuild, musl, Windows, old CPU) | High | A framework that fails `npm install` on Alpine loses users. Native must be optional, never required. |
| Toolchain churn (no back-compat before 1.0) | High | Every Blood release is a potential rebuild and ABI audit. |
| Bus factor and vendor lock-in | High | Single vendor, no outside PRs. |
| Supply chain (native prebuilds published to npm) | Medium | Needs provenance (already in place for Basalt's releases), reproducible builds and per-platform signing. |
| Debuggability (no documented debugger, mixed stacks) | Medium | Crash reports from native frames are much harder for app developers. |
| Contributor barrier | Medium | A third language (TS + C shim + Blood) in a TS-first project. |

---

## 5. Compatibility and distribution strategy

### 5.1 Invariants (every item must hold, or the native path is rejected)

1. **Public API unchanged.** Same exports, same types, same sync/async-ness. A native kernel can never turn a sync function async, or the reverse.
2. **Plugin ecosystem unchanged.** Plugins never see native code. It is an implementation detail behind existing functions.
3. **Prisma integration unchanged.** Native never touches the DB, the transaction or the tenant-scoped client.
4. **npm integrations unchanged.** Pure JS/TS installs keep working with zero native dependencies.
5. **AuthN/AuthZ semantics bit-identical**, proven by differential tests (§7.4).
6. **Tenant isolation unchanged.** Tenant context never leaves TS; native kernels receive plain data and are stateless (no cross-call caches that could mix tenants).
7. **Adapter parity.** Fastify, Express and Hono behave the same.
8. **No major bump.** The native path ships as an opt-in minor, never as a breaking change (this follows the project's versioning rule).

### 5.2 Packaging (the esbuild / napi-rs / SWC model)

```
@basaltkit/native-bridge            # pure TS loader, always installable
  optionalDependencies:
    @basaltkit/native-darwin-arm64  # os/cpu fields in package.json
    @basaltkit/native-linux-x64-gnu
    @basaltkit/native-linux-arm64-gnu
    @basaltkit/native-linux-x64-musl
    @basaltkit/native-win32-x64-msvc
  files: native.wasm                # portable fallback for any platform
```

- **Prebuilt binaries only.** No `node-gyp` or compiler at install time, and no postinstall download.
- Each binary exports `basalt_native_abi_version()`. The loader refuses a mismatch and falls back.
- Build with npm provenance (as the existing release pipeline does), and keep the build reproducible from a tagged commit.

### 5.3 Automatic fallback

```ts
// Shape only: illustrative, not implemented.
type Mode = 'off' | 'auto' | 'require'   // BASALT_NATIVE, default 'off' while experimental

function loadKernel<K>(name: string, ts: K): K {
  if (mode === 'off') return ts
  try {
    const native = loadPlatformBinary() ?? loadWasm()   // N-API first, WASM second
    if (native.abiVersion() !== EXPECTED_ABI) throw new Error('abi mismatch')
    return wrapFailClosed(native[name], ts)              // traps become errors that deny, never allow
  } catch (err) {
    if (mode === 'require') throw err
    report('native kernel unavailable, using TypeScript', { name, err }) // also shown by `basalt doctor`
    return ts
  }
}
```

Rules:

- **Default `off`** during the experiment, then `auto` only after the criteria in §9 pass for a full release cycle.
- **Fallback is chosen at load time, never per call.** No silent mid-request switching: two implementations serving one process must never answer the same question differently.
- **Authorisation kernels fail closed.** The ABI is tri-state (`1` = allow, `2` = deny, anything else, including `0` on a trap, is an error that denies). The TS fallback is for *unavailability*, not for *errors at runtime*.
- `basalt doctor` / `basalt info` report which kernels are native, WASM or TS.

---

## 6. Limitations and dependencies

- **`AsyncLocalStorage` has no native equivalent**, so tenant, trace and request context must be passed explicitly as arguments to any kernel.
- **Strings cost a copy each way** (JS UTF-16/Latin-1 to UTF-8). For permission strings that copy *is* the workload.
- **WASM fallback limits:** single-threaded; every call has to copy data into linear memory; no WASI beyond stdio in Blood; JS glue needed for u64 (`BigInt`) and for refreshing views after `memory.grow`.
- **Required toolchains:** Blood (pinned version), Clang 16+/18+, `wasm-ld`, a C compiler for the shim, and Node headers (`node-api-headers`). CI needs macOS arm64, Linux x64/arm64 (gnu and musl) and Windows runners, and Blood tests only part of that matrix itself.
- **Bun and Deno:** both implement N-API partially, and WASM is the safer common denominator there.
- **Serverless / edge:** native addons are often unavailable, so WASM or TS only.

---

## 7. Proof of concept: small, isolated, no production changes

### 7.1 Scope and location

- A **throw-away directory outside the pnpm workspace**, for example `experiments/native-poc/`, or better a separate scratch repository. It is not listed in `pnpm-workspace.yaml`, nothing under `packages/` imports it, it gets no changeset, and it is never published.
- It imports the *published* `@basaltkit/permissions/match` as the TS reference, so there is zero coupling to the source tree.
- **Time-box: 2–3 weeks**, one person.

### 7.2 Kernels (chosen to give native both a fair chance and an honest test)

| Kernel | Why | Expected outcome |
|---|---|---|
| **K1 `permissionMatches(granted, requested)`**, one call per check | The smallest real security rule; it measures the *pure boundary cost* | Native loses or ties |
| **K2 `permittedBatch(grants[], requests[]) → bitset`**, thousands of checks per call | Amortises the boundary; models access reports and list filtering | The only place native could win |
| **K3 bulk CPU kernel**, for example a SHA-256 or xxhash of a 1–50 MB buffer, or a text tokenizer | Pure compute with a single crossing per call; compared against `node:crypto` and the JS tokenizer | Shows whether Blood's codegen is competitive at all |
| **K4 end-to-end**: `apps/bench`-style server with a guarded route (`meta.can`) whose check is K1 via the bridge | Measures what users would actually feel | Expected within noise of TS |

Each kernel gets **three implementations:**

1. **TS** (the reference).
2. **Blood**, via a C shim and N-API, and Blood via WASM.
3. **Rust + napi-rs** (the control).

Without the control you cannot tell "native doesn't help" apart from "Blood's toolchain is immature".

### 7.3 Benchmark matrix

Method: reuse the rules of `apps/bench`. Each variant runs in its own process, with warm-up, at least 5 iterations, the **median** reported, and p50/p99 (never the mean). Use the same machine, Node 24 LTS, and record CPU model and governor. Repeat on Linux x64 and macOS arm64.

| Metric | How | Applies to |
|---|---|---|
| Requests per second | autocannon, 50 and 200 connections, 30 s | K4 |
| Mean, **p50 and P99 latency** | autocannon histograms; `hrtime` histograms for micro-benchmarks | K1–K4 |
| RAM | RSS plus `process.memoryUsage()` (heap, external, arrayBuffers) at steady state and at peak; native heap via `vmmap`/`smaps` | K2–K4 |
| CPU | `process.cpuUsage()` per 1k operations; `perf stat` / Instruments for cycles and instructions | K1–K4 |
| Startup time | `node -e "require(kernel)"` cold start, time to first call, `dlopen` time; also `createApp().boot()` with and without native | all |
| **Bridge overhead** | An empty `@export fn noop() -> i32` called 10⁷ times; then noop with a 16 B, 256 B and 4 KB string, and with a `Uint8Array`; N-API vs WASM vs koffi | bridge |
| GC interaction | `--trace-gc` pause counts and durations under K4 load | K4 |
| **Security and isolation** | See §7.4 | K1, K2, K4 |

### 7.4 Security and tenant-isolation tests (must pass; performance results do not count without them)

- **Differential testing:** fast-check property tests generate arbitrary (granted, requested) pairs, including empty segments, `*`, unicode, very long strings and NUL bytes. TS and native must agree on 10⁷+ cases, with **zero** disagreements allowed.
- **Fuzzing** of the exported C ABI (libFuzzer or AFL on the shim plus the Blood staticlib), plus ASan/UBSan builds of the shim.
- **Trap injection:** force a trap inside the kernel and assert that the JS wrapper *denies* and raises, and never allows.
- **Statelessness:** interleave calls from two simulated tenants under concurrency and assert that no result depends on a previous call. No global mutable state is allowed in the Blood module; review it and assert by test.
- **Resource limits:** a huge input (100 MB string, 10⁶ grants) must fail cleanly without crashing the process or exhausting memory.
- **Install matrix:** fresh `npm install` on Alpine, Windows and an old-CPU VM. The loader must fall back to TS, and the app must still boot.

### 7.5 PoC deliverable

A short report with the raw numbers, flame graphs, the differential-test counts, the install-matrix results and a **go/no-go decision** against §9. No Basalt package changes either way.

---

## 8. Phased plan

| Phase | Content | Exit gate |
|---|---|---|
| **0: measure the real bottleneck** (1 week) | Profile two or three real Basalt apps under realistic load with `--cpu-prof` and clinic flame. Quantify the framework's share of CPU versus DB, network and user code. | If the framework is under ~10% of wall time on real endpoints, **stop the native track** and invest in TS optimisation (see Alternatives). |
| **1: out-of-tree PoC** (2–3 weeks) | §7: K1–K4 × {TS, Blood N-API, Blood WASM, Rust napi-rs}. | §9 criteria. |
| **2: bridge design RFC** (only if Phase 1 passes) | RFC-00xx for `@basaltkit/native-bridge`: ABI versioning, tri-state results, fallback modes, the packaging matrix, provenance and the `basalt doctor` integration. Pick the language by Phase 1 data, not preference. | RFC accepted. |
| **3: experimental opt-in kernel** | Ship one non-security kernel first (K3-type: hashing, text extraction, export), `BASALT_NATIVE=off` by default, marked experimental. Differential tests in CI on every platform. | One minor release cycle with no install regressions and no disagreements. |
| **4: security-relevant kernels** | Only after Phase 3 is clean: batch permission matching, fail-closed, with the differential suite as a required CI check. | A security review equivalent to the 2026-08/09 audits. |
| **5: Basalt 2.0 decision** | Consider `auto` as the default, and whether a portable specification, WASM or a native core should be the multi-language foundation. | A new, explicitly authorised major. |

---

## 9. Approval and rejection criteria for the technology

**Reject Blood (and park it for re-evaluation) if ANY of these holds:**

1. The language is still before 1.0 with no published ABI and source stability policy. *This already holds today*, so Blood can only be a PoC subject, not a shipped dependency.
2. Linux arm64, Linux musl or Windows x64 are not tested release targets.
3. A Blood module cannot be built as a staticlib linked into a `.node` addon on all supported platforms.
4. Any differential-test disagreement, any trap that yields "allow", or any fuzzer crash in the Blood part.
5. Bridge overhead makes K1 slower than TS and K2 does not beat TS by at least 2× at realistic batch sizes.
6. Blood is not within ~20% of the Rust napi-rs control on K2 and K3. If Rust wins clearly, choose Rust.
7. Cold-start regression above 10 ms, or RSS growth above 10%, for an app that loads the bridge.

**Approve a native kernel (in whatever language wins) only if ALL of these hold:**

1. Phase 0 shows the targeted code is a real share of production CPU.
2. End-to-end (K4 or a real app) improves by **at least 20% in throughput or at least 20% in P99** on the targeted endpoint, not only in a micro-benchmark.
3. Zero disagreements over at least 10⁷ differential cases, the fuzzing is clean, and fail-closed behaviour is proven.
4. The TS fallback is automatic, tested on every platform in CI, and installing never fails anywhere Node 22+ runs.
5. Public API, plugins, Prisma, auth and tenancy behave identically (the full existing test suite passes in both modes).
6. The maintainers accept the added toolchain, CI matrix and security-review cost.

---

## 10. Alternatives, ranked by expected value

1. **Optimise in TypeScript first** (highest expected value, lowest risk).
   - Profile the 12–17% (scope creation, ALS, metadata lookups, guard chains).
   - Pre-compute per-route pipelines at boot.
   - Compile Zod schemas to specialised validators where a profile shows validation cost.
   - Memoise permission expansion per request.
2. **Rust + napi-rs for leaf, CPU-bound plugins.** This is mature and widely used (SWC, Rolldown, Biome, Lightning CSS), has prebuilt-binary tooling for the exact packaging matrix in §5.2, and has strong memory safety without a C shim. It is the right tool if Phase 0 finds CPU-bound hot spots.
3. **WASM for portable pure logic.** One artefact for Node, browser, edge and other hosts. It directly answers "a core reusable by different languages" for *decision logic* such as permission matching or a future declarative policy engine. It can be written in Rust today, or in Blood once it matures.
4. **A native HTTP adapter** (for example `@basaltkit/uws` on uWebSockets.js) if raw request throughput is ever the actual goal. It fits the adapter-agnostic design without touching the core.
5. **Zig or C with node-addon-api.** Possible, but it loses the memory-safety argument that made Blood interesting in the first place.
6. **Blood, re-evaluated** when the trigger in §2.4 is met. Its compile-time effect and service model (`needs`/`provide`) is the closest match to Basalt's DI philosophy of any systems language, so it deserves a second look at 1.0.

### On the long-term vision ("a native core reusable by different languages")

A framework like Basalt is reused across languages mainly through its **contracts** (DI tokens, route metadata, tenancy semantics, permission rules, the OpenAPI output, the SDK protocol), not through a shared binary. Each host language needs its own idiomatic DI, async model and ORM integration, and a shared native core would still have to call back into each host for all of them, as §3 shows for Node.

The durable foundation for Basalt 2.0 is therefore:

- **A specification and conformance test suite** for the framework's semantics (permission matching, tenant resolution order, guard evaluation, error mapping, idempotency), runnable against any implementation.
- **Portable WASM kernels** for the pure parts.
- **Idiomatic host implementations**, with TypeScript first and canonical.

A native core then becomes an optional accelerator that has to pass the same conformance suite, rather than a foundation that everything depends on.

---

## Sources

- Blood repository and docs: <https://github.com/anomalyco/blood> (README, `docs/targets.md`, `docs/guide/ffi.md`, `docs/guide/traps.md`, `docs/guide/README.md`)
- Blood site: <https://blood-lang.org/>, <https://blood-lang.org/llms.txt>
- Secondary: Flavio Copes, "A deep dive into the Blood programming language", <https://flaviocopes.com/blood/>
- Basalt: `ARCHITECTURE.md`, `apps/bench`, `apps/docs/guide/benchmarks.md`, `packages/core/src/{container,context,tracing}.ts`, `packages/permissions/src/{match,index}.ts`, `packages/http/src/etag.ts`, `packages/prisma`
