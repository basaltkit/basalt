# @basaltkit/storage

## 5.1.0

### Minor Changes

- d19ac17: Public URLs (SmartLand BK-013): `disk.url(key)` returns the object's URL with the tenant scope included, from the disk's new `publicUrl` option (an absolute http(s) URL) or from an optional `url(key)` on the driver; otherwise it throws `PublicUrlUnsupportedError`. `disk.resolveKey(key)` returns the full scoped key the driver stores. `disk.supports('url')` tells whether `url()` works.

## 5.0.0

### Major Changes

- b7171e5: `Disk.list()` returns scope-relative keys, and `putStream` holds `contentLength` to its word (audit, improvements item 7).
  
  **Breaking — `list()` keys are relative to the disk's scope.** A tenant-scoped disk used to return `tenants/<id>/a/1.txt`, which `get()`/`delete()` then prefixed a second time (`tenants/<id>/tenants/<id>/a/1.txt` — not found). Keys now come back exactly as `put`/`get` take them (`a/1.txt`), on every driver. A central disk (`scope: null`) returns what it did. The prefix is also a directory on every driver now: `list('a')` means `list('a/')`. Object stores (S3, GCS, Azure) match their listing prefix as a plain string, so `list('invoice')` used to return `invoice-2026/…` there but not on `local` — and `list('tenants/acme')` on a central cloud disk also listed tenant `acme2`.
  
  Migration: drop any code that stripped the tenant prefix from listed keys by hand (`key.slice('tenants/acme/'.length)`), and list a real directory instead of relying on a partial-name prefix match on a cloud driver. Custom drivers need no change: `StorageDriver.list(prefix)` still returns full keys and may match as a plain string — the Disk narrows and strips.
  
  **`putStream` validates and verifies `contentLength`.** A value that is not a non-negative safe integer is refused before a byte is read (new `StorageContentLengthInvalidError`, `400 STORAGE_CONTENT_LENGTH_INVALID`). A body that carries more or fewer bytes than declared fails with the new `StorageContentLengthMismatchError` (`400 STORAGE_CONTENT_LENGTH_MISMATCH`) — the moment it passes the declared size, or at its end when it falls short, but always before that end reaches the driver, so S3/GCS/Azure (which commit on end) store nothing and `local` removes its partial file. Before, a wrong `contentLength` reached the backend as-is, so the stored object and the caller's idea of it could disagree. The `copy()` fallback (`getStream` → `putStream`) is verified against the size `stat()` reported. `toLimitedReadable(source, maxBytes?, expectedLength?)` takes the new optional third argument.

## 4.0.0

### Major Changes

- b69ea05: Framework audit residual: non-canonical keys are refused on every driver.
  
  A key with a `.` segment or an empty segment — `a/./b`, `./a`, `a//b`, a trailing `/`, `''` — now throws `StorageInvalidKeyError` (`STORAGE_INVALID_KEY`) on every `Disk` operation. The local driver resolved these to the same file as `a/b`, while S3/GCS/Azure stored distinct objects, so one key string could name one file on one backend and several on another. They are **rejected, not normalized**: a silent rewrite would let two strings an app compares (allow-lists, dedupe, audit trails) address the same object. A `list()` prefix may still be `''` (the disk root) or end with one `/` (`list('avatars/')`). Dotfiles and dotted names (`.env`, `a/..b`, `a.b.c`) are unaffected.
  
  **Why major:** keys that used to be accepted now throw. Migration: build keys with `parts.join('/')` from non-empty parts; objects already written on S3/GCS/Azure under such keys are unreachable through `Disk` — copy them to canonical keys with the provider's SDK.
- e54b7b1: Security fixes from the framework audit (FA-028, FA-029, FA-033).
  
  - **Canonical tenant segments (FA-028).** The default scope only turns a tenant id into `tenants/<id>` when it is canonical: lowercase ASCII letters, digits, `-`, `_` and inner `.` (a superset of `@basaltkit/tenancy`'s default grammar). Anything else — `Acme`, `ACME`, a decomposed or non-ASCII `é`, a trailing `.` — throws `StorageInvalidScopeError`. On a case- or normalization-insensitive filesystem (macOS APFS, Windows NTFS) `tenants/Acme` used to open `tenants/acme`, so the local driver shared a tree between two tenants that S3/GCS/Azure keep apart; now every driver behaves the same, and nothing is lowercased (that would merge `Acme` and `acme` everywhere). Apps with case-sensitive ids (nanoid, ULID) map them to a canonical segment with a custom `scope` (e.g. hex-encode the id).
  - **No implicit bucket root for scoped disks (FA-029).** `onMissingScope` now defaults to `'error'` for every disk with a scope: any custom `scope` that resolves nothing, and any hand-built `new Disk()` (which cannot know whether tenancy exists). Both used to fall back to the root, where `list('')` enumerates every tenant and `get('tenants/<victim>/…')` reads another tenant's objects. The only implicit root left is a `storagePlugin` disk on the default scope in an app **without** `@basaltkit/tenancy` — single-tenant apps configured through the plugin are unchanged. `'root'` otherwise has to be asked for: `scope: null` or `onMissingScope: 'root'`. The `Disk` constructor's fourth argument (`tenancyActive`) is now optional; omitted means "unknown", not "single-tenant".
  - **`copy()` cannot write into another tenant through a central disk (FA-033).** From a tenant-scoped disk, a destination disk with `scope: null` and a key inside `tenants/` (compared case-insensitively, past `.`/empty segments) throws the new `StorageCrossTenantCopyError` (`STORAGE_CROSS_TENANT_COPY`, 403). Central destinations outside `tenants/` (`backups/…`) and copies between scoped disks work as before — the JSDoc's "a copy can never write outside the tenant it runs in" now holds.
  
  **Why major:** a hand-built `new Disk(name, driver)` and any custom-scope disk now throw `StorageTenantRequiredError` with no tenant in context instead of using the root (add `scope: null` for a central disk, or `onMissingScope: 'root'`); tenant ids with uppercase or non-ASCII characters are refused by the default scope; and a scoped → central copy into `tenants/` is refused.

### Patch Changes

- Updated dependencies [e54b7b1]
  - @basaltkit/core@1.5.0

## 3.2.0

### Minor Changes

- 7363b76: Streaming storage: `putStream` / `getStream` / `copy` / `stat`, plus a signing-endpoint override for pre-signed URLs (BK-019, BK-005 phase 2).
  
  **`@basaltkit/storage`** — four new optional driver capabilities on the `Disk` facade, with the same safety rules as `put` (key validation, tenant scope prefix, fail-closed without a tenant, `maxBytes` / `allowedContentTypes`):
  
  - `disk.putStream(key, source, { contentType, contentLength?, maxBytes?, allowedContentTypes? })` — `source` is a Node `Readable`, a web `ReadableStream` or any `AsyncIterable<Uint8Array | string>`. The facade normalizes it into one Node `Readable` that enforces `maxBytes` **while it streams**: past the cap the upload aborts with `StorageTooLargeError` and the source is destroyed (Node) or cancelled (web). `contentType` and a declared `contentLength` over `maxBytes` are refused before a byte is read.
  - `disk.getStream(key)` — a Node `Readable`; the caller must consume or `destroy()` it. A missing object throws the existing `StorageFileNotFoundError`.
  - `disk.copy(from, to, { disk?, contentType?, maxBytes?, requireServerSide? })` — server-side within one driver; otherwise `getStream` → `putStream`, then `get` → `put`. Both keys are validated and scoped, the destination against the destination disk. `requireServerSide: true` turns a fallback into `CopyUnsupportedError`.
  - `disk.stat(key)` — `{ size, contentType?, etag?, lastModified? }`.
  - `disk.supports('putStream' | 'getStream' | 'copy' | 'stat' | 'temporaryUrl' | 'temporaryUploadUrl')` so callers can branch instead of catching.
  - New errors: `PutStreamUnsupportedError` (`STORAGE_PUT_STREAM_UNSUPPORTED`), `GetStreamUnsupportedError` (`STORAGE_GET_STREAM_UNSUPPORTED`), `CopyUnsupportedError` (`STORAGE_COPY_UNSUPPORTED`), `StatUnsupportedError` (`STORAGE_STAT_UNSUPPORTED`), `StorageStreamLengthRequiredError` (400 `STORAGE_STREAM_LENGTH_REQUIRED`), `StorageSigningEndpointInvalidError` (400 `STORAGE_SIGNING_ENDPOINT_INVALID`). New exports: `StreamSource`, `PutStreamOptions`, `PutStreamInput`, `CopyOptions`, `CopyDriverOptions`, `StorageStat`, `toLimitedReadable`, `collectStream`. `LocalStorageDriver` implements all four (fs streams, `fs.copyFile`, `fs.stat`), removing a partial file when a streaming upload fails.
  - `temporaryUrl` / `temporaryUploadUrl` accept an `endpoint` override, validated at the facade (absolute `http(s)`, no credentials, no query/fragment). A driver that cannot sign for another endpoint must refuse it rather than ignore it.
  
  **`@basaltkit/storage-s3`** — `putStream` (PutObject: streams through with a known `contentLength`, buffers up to `maxBytes` without one, else `STORAGE_STREAM_LENGTH_REQUIRED`; `@aws-sdk/lib-storage` is deliberately not added as a dependency), `getStream` (GetObject body, web-stream bodies wrapped), `copy` (CopyObject, SSE re-applied, `MetadataDirective: 'REPLACE'` with a content type) and `stat` (HeadObject). New `signingEndpoint` driver option and per-call `endpoint`: pre-signed URLs are signed for another host of the same bucket — an internal MinIO name, a CDN alias — keeping region, path style, credentials, SSE and the signed content-type/length/checksum headers unchanged.
  
  **`@basaltkit/storage-azure`** — `putStream` (`uploadStream`, any length), `getStream` (`download()`), `copy` (`syncCopyFromURL` through a 5-minute read-only SAS; Azure caps it at 256 MiB) and `stat` (`getProperties`). An `endpoint` override is refused with the unsupported error: a SAS is derived from the blob client's account host.
  
  **`@basaltkit/storage-gcs`** — `putStream` (`createWriteStream`, any length), `getStream` (`createReadStream`; a missing object surfaces as `STORAGE_FILE_NOT_FOUND` on the stream), `copy` (`file.copy`) and `stat` (`getMetadata`, string size coerced). An `endpoint` override is refused: V4 signatures are bound to the bucket host.
  
  **`@basaltkit/files`** — `upload()` now streams straight to the backend when the driver supports `putStream`, keeping `maxSize`, the SHA-256 and BK-003 sniffing (the first 64 KiB are read to decide the type, then the body continues streaming); the built-in `maxTotalBytes` quota becomes a second mid-stream limit. The buffered path stays as the fallback (no `putStream`, an unbounded `maxSize` with no declared length, or a custom `checkQuota`, which needs the size up front), so existing `Buffer` callers are unaffected. A failed streaming upload deletes whatever reached the disk. New `UploadInput.contentLength` (the client's declared size — a hint that lets S3 stream instead of buffer; the real size is always measured) and new `files.downloadStream(id, tenantId?, { bypassQuarantine? })`, mirroring `download()` including the BK-004 quarantine gate.
  
  **`@basaltkit/backup`** — dumps are no longer buffered: `create()` measures and hashes the temporary `pg_dump` file in chunks and streams it to the disk with a known `contentLength`; `restore()` streams the artifact to a temporary file and still verifies its SHA-256 before `pg_restore` runs. Disks whose driver cannot stream keep the previous whole-file behaviour.

### Patch Changes

- Updated dependencies [7363b76]
  - @basaltkit/core@1.4.0

## 3.1.0

### Minor Changes

- b0cc59f: Pre-signed direct uploads and an `s3Disk` security fix.
  
  - **fix (storage-s3, BK-015):** `s3Disk({...})` forwarded only `scope` to the disk and silently dropped every other `DiskOptions` field — `onMissingScope` and `maxTemporaryUrlTtl` were lost without error. It now splits driver options from disk options by the driver's own key list, so every disk option (current and future) reaches the `Disk`.
  - **feat (storage, BK-005):** optional driver capability `temporaryUploadUrl(path, expiresInMs, { contentType, contentLength?, checksumSha256? })`, exposed as `disk.temporaryUploadUrl(key, { expiresIn, contentType, contentLength?, checksumSha256?, maxBytes?, allowedContentTypes? })` returning `{ url, method: 'PUT', headers, expiresAt, key }`. Same safety rules as `temporaryUrl`: key validation, tenant prefix, fail-closed without a tenant, and a lifetime cap via the new `maxTemporaryUploadUrlTtl` disk option (default 1 hour, or `maxTemporaryUrlTtl` when lower). `contentType` is required. New errors `TemporaryUploadUrlUnsupportedError` (`STORAGE_UPLOAD_URL_UNSUPPORTED`) and `StorageUploadUrlInvalidError` (`400 STORAGE_UPLOAD_URL_INVALID`); new export `DEFAULT_MAX_TEMPORARY_UPLOAD_URL_TTL`.
  - **feat (storage-s3):** presigned `PutObject` with Content-Type, Content-Length, `x-amz-checksum-sha256` and SSE headers signed as headers (not hoisted), presigned without the SDK's default empty-body CRC32 checksum. New `serverSideEncryption: 'AES256' | { kms }` driver option applied to every put and every presigned upload.
  - **feat (storage-azure):** create/write-only SAS upload URL (header binding is not possible on Azure — documented); `checksumSha256` refused.
  - **feat (storage-gcs):** V4 signed `write` URL binding Content-Type and `x-goog-content-length-range`; `checksumSha256` refused. `GcsFileLike.getSignedUrl` now takes the exported `GcsSignedUrlConfig`.

### Patch Changes

- Updated dependencies [b0cc59f]
  - @basaltkit/core@1.3.2

## 3.0.0

### Major Changes

- fb85c40: Security hardening (B06, tenant isolation):
  
  - `@basaltkit/tenancy`: tenant ids now follow a canonical grammar (`/^[a-z0-9][a-z0-9_-]{0,62}$/`, `global` reserved). `tenancy.create()` and `MemoryTenantSource.create()/save()` refuse other ids with `InvalidTenantIdError` (`TENANT_ID_INVALID`, 400) before anything is written, so an id cannot smuggle a namespace delimiter into downstream keys. New exports `isValidTenantId`, `assertValidTenantId`, `TENANT_ID_PATTERN`, `RESERVED_TENANT_IDS`; override with `tenancyPlugin({ validateTenantId })` / `new MemoryTenantSource({ validateTenantId })`.
  - `@basaltkit/tenancy`: `tenantScoped(where)` no longer falls back to a `tenantId` found in `where` when no tenant is in context; it throws `TenantRequiredError`. System code pins a tenant with `requireTenantId(id)` or `tenancy.run(id, …)`.
  - `@basaltkit/storage`: with `@basaltkit/tenancy` registered, a disk on the default tenant scope fails closed (`StorageTenantRequiredError`, `STORAGE_TENANT_REQUIRED`, 400) instead of falling back to the bucket root when no tenant is in context. Central disks opt out explicitly with `scope: null` or the new `onMissingScope: 'root'`. A tenant id that is not a single safe path segment is refused (`StorageInvalidScopeError`).
  - `@basaltkit/storage`: `temporaryUrl` lifetimes are capped at 7 days by default (`maxTemporaryUrlTtl` per disk); longer or non-positive lifetimes throw `TemporaryUrlTtlTooLongError` (`STORAGE_TEMPORARY_URL_TTL`, 400). `Disk.temporaryUrl` now always returns a rejected promise instead of throwing synchronously.
  - `@basaltkit/storage-azure`: SAS URLs are capped at 7 days (Azure has no native limit), also when the driver is called directly.
  - `@basaltkit/cache`: the tenant id is encoded in the default scope segment so an id containing `:` cannot address another tenant's keys. Key layout for valid ids is unchanged.
  - `@basaltkit/realtime`: the hub's (tenant, channel) map key is now injective, so a crafted tenant id cannot share another tenant's channel.
  - `@basaltkit/storage` / `@basaltkit/cache`: the fail-closed default no longer depends on plugin order. Whether tenancy is active is checked lazily on every operation, so a disk or cache resolved before `tenancyPlugin` registers still refuses tenant-less access (it used to keep the unscoped fallback for the life of the app).
  - `@basaltkit/realtime`: registering a connection id that is already in use by a different connection unregisters the previous one first, so a reused id never inherits another tenant's subscriptions.

## 2.0.0

### Major Changes

- e19b765: ## ⚠️ BREAKING — the S3 driver moved to `@basaltkit/storage-s3`
  
  **Why:** `@basaltkit/storage` hard-depended on `@aws-sdk/client-s3` and
  `@aws-sdk/s3-request-presigner` — about **4.4 MB** — so *every* consumer
  installed the AWS SDK. An app running only the local driver paid for it. An app
  on Azure or GCS, whose driver packages already existed, paid for it too.
  
  That is the same defect the queue had with BullMQ, and it is fixed the same way.
  
  ### Migration
  
  ```bash
  pnpm add @basaltkit/storage-s3 @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
  ```
  
  ```diff
  +import { s3Disk } from '@basaltkit/storage-s3'
  
   storagePlugin({
     disks: {
       uploads: { driver: 'local', root: './storage' },
  -    docs: { driver: 's3', bucket: 'my-app', region: 'eu-west-1' },
  +    docs: s3Disk({ bucket: 'my-app', region: 'eu-west-1' }),
     },
   })
  ```
  
  `S3StorageDriver` and `S3DriverOptions` are re-exported from the new package, so
  `{ driver: new S3StorageDriver(…) }` keeps working after changing the import.
  
  **Unaffected:** apps using only `driver: 'local'`, or passing a driver instance
  (`@basaltkit/storage-azure`, `-gcs`, or your own). `local` stays in the core — it
  needs no client library, only `fs`.
  
  ### What this leaves behind
  
  `DiskConfig` no longer has a `{ driver: 's3' }` member; `local` is the only
  string left. `@basaltkit/storage` now depends on nothing but `@basaltkit/core`,
  and the repo-wide driver-boundary tripwire no longer needs it in its allowlist —
  the entry that recorded this as KNOWN DEBT is gone, because the debt is paid.

## 1.3.1

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/core@1.3.1

## 1.3.0

### Minor Changes

- 8a3e92a: **Security: signed download URLs default to `Content-Disposition: attachment`; uploads get a default size cap.**
  
  **What was exposed.** Uploads trusted the client's declared Content-Type end-to-end and `temporaryUrl` presigned bare GET URLs, so an uploaded `text/html`/`image/svg+xml` object rendered top-level on the storage/CDN origin — stored XSS when that origin is CNAME'd onto the app domain. `Files` validation also defaulted to open (no size cap).
  
  **What changed.** `Disk.temporaryUrl` (and the S3/Azure/GCS drivers) now pin `Content-Disposition: attachment` on every signed URL by default; top-level inline rendering is a deliberate opt-in — `temporaryUrl(path, expiresIn, { disposition: 'inline' })` (also threaded through `Files.temporaryUrl`). Embedded uses (`<img>`, `<video>`) are unaffected by disposition, so avatars/previews inside pages keep working. `Files` uploads are capped at 25 MiB by default (`DEFAULT_MAX_FILE_SIZE`, new export) when no `validate.maxSize` is configured — raise or override explicitly. A MIME denylist was deliberately **not** added: the disposition pin closes the render-time vector at the right layer without breaking legitimate HTML/SVG storage. Custom `StorageDriver` implementations: `temporaryUrl` gains an optional third parameter (`TemporaryUrlOptions`, new export) — implementations that ignore it keep compiling but should honor it.

### Patch Changes

- Updated dependencies [8a3e92a]
  - @basaltkit/core@1.3.0

## 1.2.0

### Minor Changes

- 5b70550: Add image processing via a fluent, engine-neutral pipeline.

  - **`disk.image(path)`** returns an `ImagePipeline`: `.resize(w?, h?, { fit?, position? })`, `.rotate()`, `.blur()`, `.grayscale()`, `.flip()`, `.flop()`, and encoders `.webp()/.jpeg()/.png()/.avif()`, with terminals `.toBuffer()`, `.metadata()`, and `.save(path)`. `save()` delegates to `disk.put`, so tenant scope, the key guard, and upload limits all apply; the content type is inferred from the output format.
  - **`ImageProcessor`** contract + `ImageOp`/`ImageFormat`/`ImageMetadata`/`ResizeOptions` types. The engine is injected via `storagePlugin({ imageProcessor })` — the new `@basaltkit/image-sharp` satellite provides a `sharp`-backed one, keeping the native binary out of the storage core.
  - New `ImageProcessingUnavailableError` (`STORAGE_IMAGE_UNAVAILABLE`) when a pipeline terminal runs with no engine configured.

## 1.1.0

### Minor Changes

- Facade-level object-key validation across every driver (`STORAGE_INVALID_KEY` for leading-slash/`..`/control chars) and opt-in `maxBytes` / `allowedContentTypes` upload limits on `put()`.

## 1.0.1

### Patch Changes

- **SECURITY: path-traversal fix on the tenant-scoping seam.** `Disk` now rejects
  keys containing `..` segments or an absolute path before applying the tenant
  prefix, so a caller-supplied key can no longer `../` its way out of
  `tenants/<id>/…` into another tenant's objects (the local driver only guarded
  the disk root, not the tenant scope). Data methods are now async so an invalid
  path surfaces as a rejected promise.

## 1.0.5

### Patch Changes

- Lockstep 1.0.5 release. No code changes in this package; it moves with the
  ecosystem-wide durable/Redis backend expansion (tenancy, events outbox,
  webhooks, rate-limiting, idempotency). Internal `@basaltkit/*` dependencies now
  use caret ranges (`workspace:^`).

## 1.0.0

### Major Changes

- **First stable release.** The public API is now covered by semantic versioning: breaking changes only in a new major, features in a minor, fixes in a patch. No functional change from 0.32.0 — this release marks the stability commitment across the `@basaltkit/*` ecosystem.

## 0.24.0

### Minor Changes

- be55f2d: `cachePlugin` and `storagePlugin` now accept a custom driver **instance**, not just a built-in shortcut.

  - `cachePlugin({ driver })` accepts `'memory'`, `'redis'`, **or a `CacheDriver` instance** — so `@basaltkit/cache-tiered` (and any custom driver) plugs in directly.
  - A disk in `storagePlugin({ disks })` accepts `{ driver: 'local'|'s3', … }` **or `{ driver: <StorageDriver instance> }`** — so `@basaltkit/storage-gcs`, `@basaltkit/storage-azure` and custom drivers plug in directly.

  Both changes are backward compatible (the string shortcuts still work).

### Patch Changes

- @basaltkit/core@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/core@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/core@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/core@0.21.0

## 0.20.0

### Patch Changes

- @basaltkit/core@0.20.0

## 0.19.0

### Patch Changes

- @basaltkit/core@0.19.0

## 0.18.0

### Patch Changes

- @basaltkit/core@0.18.0

## 0.17.0

### Patch Changes

- @basaltkit/core@0.17.0

## 0.16.0

### Patch Changes

- @basaltkit/core@0.16.0

## 0.15.0

### Patch Changes

- @basaltkit/core@0.15.0

## 0.14.0

### Patch Changes

- @basaltkit/core@0.14.0

## 0.13.0

### Patch Changes

- @basaltkit/core@0.13.0

## 0.12.0

### Patch Changes

- @basaltkit/core@0.12.0

## 0.11.0

### Patch Changes

- @basaltkit/core@0.11.0

## 0.10.0

### Patch Changes

- @basaltkit/core@0.10.0

## 0.9.0

### Patch Changes

- @basaltkit/core@0.9.0

## 0.8.1

### Patch Changes

- @basaltkit/core@0.8.1

## 0.8.0

### Patch Changes

- @basaltkit/core@0.8.0

## 0.7.0

### Patch Changes

- @basaltkit/core@0.7.0

## 0.6.0

### Patch Changes

- @basaltkit/core@0.6.0

## 0.5.1

### Patch Changes

- @basaltkit/core@0.5.1

## 0.5.0

### Patch Changes

- @basaltkit/core@0.5.0

## 0.4.0

### Patch Changes

- @basaltkit/core@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [8a0ccbc]
- Updated dependencies [7b92e25]
  - @basaltkit/core@0.3.0

## 0.1.0

### Minor Changes

- Initial public release of the Basalt ecosystem — a batteries-included,
  self-hosted toolkit for building SaaS applications on Node.js with Fastify,
  Prisma, Zod and TypeScript.

  Included in 0.1.0:

  - **Foundation**: core (DI container, plugin lifecycle, AsyncLocalStorage
    context, hooks), config, env, events, logger.
  - **Infrastructure**: fastify adapter (typed routes, enrichers, guards),
    prisma (tenant-scoping extension, per-tenant client pool), cache, queue,
    scheduler, storage, mailer, cli.
  - **SaaS domain**: tenancy (resolvers, per-request context, hooks), auth
    (password hashing, JWT with refresh rotation + reuse detection, sessions),
    permissions (roles, wildcards, policies, tenant scoping), subscriptions
    (plans, trials, feature limits, gateway drivers, idempotent webhooks),
    audit, activity, notifications.
  - **Developer experience**: testing (createTestApp, mail/queue fakes, time
    travel), create-basalt, sdk (typed client from Zod endpoints),
    generator (basalt make).
  - **Admin/product**: admin and dashboard (headless engines), admin-react
    (React binding).

  This is an early, pre-1.0 release: APIs may change before 1.0, and several
  stores ship in-memory (see KNOWN_LIMITATIONS.md).

### Patch Changes

- Updated dependencies
  - @basaltkit/core@0.1.0
