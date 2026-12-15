# File uploads

`@basaltkit/files` is the upload pipeline that sits on top of
[`@basaltkit/storage`](/guide/storage): it validates content type and size,
enforces a per-tenant quota, writes the bytes tenant-scoped, records the
metadata, and emits hooks so scanning and thumbnailing happen out of band. It is
decoupled from the transport — multipart parsing stays in your handler — and
from the backend, because every byte goes through a storage `Disk`.

[[toc]]

## Mental model

A file is **two things that must not be confused**:

| Piece | Lives in | Owned by |
| --- | --- | --- |
| The **bytes** | a storage `Disk` (local, S3, GCS, Azure) at `files/<uuid>` | `@basaltkit/storage` |
| The **record** (name, size, content type, SHA-256, uploader, scan result) | a `FileStore` | `@basaltkit/files` |

`Files.upload()` is the only thing that writes both, in this order: validate
size → validate content type → check quota → write bytes → save record → emit
`file:uploaded`. If validation or the quota rejects, **nothing is written** —
neither bytes nor record.

In a **multi-tenant** app every operation is tenant-scoped. The tenant comes
from the explicit `tenantId` argument, or from `ctx().tenant.id`, and there is no
third option: with neither, the call throws `FileTenantRequiredError`
(`400 FILE_TENANT_REQUIRED`) rather than falling back to a global namespace.
Storage access is then wrapped in that tenant's context, so the disk's default
`tenants/<id>/` prefix applies even when `upload` runs from a background job
with no ambient request.

In a **single-tenant** app — no `tenancyPlugin` — there is no tenant dimension,
so nothing to fail closed about: `upload`/`list`/`get`/`download`/`delete` work
with no `tenantId`, records are filed under one internal store key,
`SINGLE_TENANT_SCOPE` (`'@single'` — outside the tenant-id grammar, so no tenant
can ever be handed those records), and storage paths stay unprefixed, exactly as
if you used `@basaltkit/storage` directly. Name a `storagePlugin` disk there, or
pass a `Disk` built with `scope: null`: a hand-built disk on the default scope
refuses to run without a tenant. See [Beyond SaaS](/guide/beyond-saas).

::: warning Upgrading single-tenant data
Before `@basaltkit/files` 5.0 the single-tenant key was `'default'` — a valid
tenant id, so a tenant named `default` read (and, on delete, orphaned) the
single-tenant files. A single-tenant app with persisted records re-keys them
once: `UPDATE files SET "tenantId" = '@single' WHERE "tenantId" = 'default'`
(and the same on `file_versions` with `@basaltkit/files-versions`). Skip it if
`default` was ever a real tenant in that database.
:::

## Quickstart

`filesPlugin` needs a disk. Register `storagePlugin` first, point `filesPlugin`
at a disk by name (or pass a `Disk` instance), and mount the read/manage routes
through your adapter:

```ts
// src/app.ts
import { createApp } from '@basaltkit/core'
import { fastifyPlugin, FASTIFY } from '@basaltkit/fastify'
import { authPlugin, MemoryUserSource } from '@basaltkit/auth'
import { storagePlugin } from '@basaltkit/storage'
import { FILES, filesPlugin, fileRoutes } from '@basaltkit/files'

export const app = await createApp({
  plugins: [
    // ... your tenancy plugin, which sets ctx().tenant ...
    authPlugin({ users: new MemoryUserSource(), secret: process.env.AUTH_SECRET! }),
    storagePlugin({ default: 'uploads', disks: { uploads: { driver: 'local', root: './storage' } } }),
    filesPlugin({
      disk: 'uploads',                                   // a disk name or a Disk instance
      // Uploads are capped at 25 MiB (DEFAULT_MAX_FILE_SIZE) even with no
      // `validate` at all; set your own cap and an allowlist:
      validate: { maxSize: 5_000_000, allowedTypes: ['image/*', 'application/pdf'] },
      maxTotalBytes: 1_000_000_000,                      // per-tenant quota (1 GB)
    }),
    fastifyPlugin({ routes: [...fileRoutes()] }),
  ],
}).boot()

await app.container.get(FASTIFY).listen({ port: 3000 })
```

`fileRoutes()` all declare `meta: { auth: true }`, so `authPlugin` must be
registered — otherwise the adapter refuses to boot with `UnguardedRouteMetaError`
(`HTTP_UNGUARDED_ROUTE_META`) instead of serving your files unauthenticated.
See the [adapters guide](/guide/adapters).

## Uploading

The shortest path is the opt-in route:
`fileRoutes({ upload: { maxBytes: 25 * 1024 * 1024, maxFiles: 1, allowedTypes: ['application/pdf'] } })`
mounts `POST /files` — a streamed upload straight into storage, `uploadedBy` set
to the caller, the tenant from the request context, and the same validation and
quota rules as any other upload. It is **off by default**: the limits are yours
to choose, so the route only exists once you state them.

Write your own when you need a different shape (extra fields, your own record,
a different URL). Declare the route body with `upload()` from `@basaltkit/http`: a streaming
`multipart/form-data` body that works the same on Fastify, Express and Hono. It is
a normal `route()`, so the whole pipeline (rate limit, tenant and user enrichers,
`auth`/`can` guards) runs **before a single body byte is read**, and an
unauthenticated upload is refused without being received. Each file reaches the
handler as a stream; hand it to `FILES.upload`, which does validation, quota,
tenant-scoped storage, the checksum and the `file:uploaded` hook:

```ts
import { route, upload, HttpError } from '@basaltkit/http'
import { FILES, toPublicFile } from '@basaltkit/files'
import { ctx } from '@basaltkit/core'
import { app } from './app.js'

const files = app.container.get(FILES)

export const uploadFile = route({
  method: 'POST',
  url: '/files/upload',
  body: upload({
    maxBytes: 25 * 1024 * 1024,                           // whole request; 413 past it
    maxFiles: 1,                                          // 400 TOO_MANY_FILES past it
    allowedTypes: ['application/pdf', 'image/*'],         // declared type; 415 otherwise
  }),
  meta: { auth: true },
  async handler({ body, reply }) {
    for await (const file of body.files) {
      const record = await files.upload(file.stream, {
        name: file.filename,                              // sanitised basename, never a path
        contentType: file.declaredType,                   // the client's claim, so turn on validate.sniff
        uploadedBy: ctx().user?.id,                       // tenantId comes from ctx().tenant
        metadata: { source: 'web', title: body.fields['title'] }, // text fields sent before the file
      })
      return reply.code(201).send(toPublicFile(record))   // never the raw FileRecord
    }
    throw new HttpError(400, 'FILE_REQUIRED', 'Attach a file.')
  },
})
```

The body is parsed while the handler reads it (it is never buffered), with every
limit enforced on the bytes actually received. The [adapters guide](/guide/adapters#uploads)
lists every option and error. You can still pass a `Buffer` to `FILES.upload`.

Add `contentLength: file.declaredLength` when it is present and S3 streams the
file into a single `PutObject`. `declaredLength` is
the part's **own** `Content-Length` header; RFC 7578 does not require one and no
browser sends it, so it is usually `undefined` — and the request's
`Content-Length` (`body.contentLength`) covers every part plus the multipart
framing, so it is an upper bound for one file, never its size — never pass it as
`contentLength`. A declared length is verified against the bytes (a mismatch is
`400 STORAGE_CONTENT_LENGTH_MISMATCH` and stores nothing). Without one the write
is bounded by `validate.maxSize` instead.

The returned `FileRecord` is `{ id, tenantId, name, contentType, size, path,
checksum, uploadedBy?, metadata?, scannedAt?, createdAt }`. `path` is the key
**inside the disk** (`files/<uuid>`); the disk adds the tenant prefix on every
operation, so the object really lands at `tenants/<tenantId>/files/<uuid>`.
That is why a route answers with `toPublicFile(record)` — `{ id, name,
contentType, size, createdAt, scannedAt?, scan?: { clean }, metadata? }` — and
keeps `path`, `checksum`, `tenantId`, `uploadedBy` and the scanner's `detail`
server-side, as `fileRoutes()` does (see [Routes](#routes)).

### Streaming uploads

`upload()` also takes the file as a stream: a Node `Readable`, any
`AsyncIterable<Uint8Array>`, or a web `ReadableStream`. The stream is read once,
and `validate.maxSize` is enforced **while it arrives** — the moment it passes
the cap the source is destroyed/cancelled and `413 FILE_TOO_LARGE` is thrown,
with nothing written. The size and the SHA-256 checksum are computed on the fly,
and `validate.sniff` (below) inspects the first 64 KiB, so a disguised file is
refused before the rest is read.

```ts
// Fastify + @fastify/multipart: part.file is a Readable — no toBuffer()
const part = await request.file()
const record = await files.upload(part.file, { name: part.filename, contentType: part.mimetype, uploadedBy: ctx().user?.id })

// Any web-standard runtime (Hono, a raw PUT body): the body is a ReadableStream
const record = await files.upload(request.body!, { name, contentType: request.headers.get('content-type') ?? 'application/octet-stream' })

// @basaltkit/http's neutral upload() route body yields { stream } per file — on every adapter
const record = await files.upload(file.stream, { name: file.filename, contentType: file.declaredType })
```

::: info Straight to the backend when the driver can stream
On a disk whose driver implements `putStream` — `local`, `s3`, `azure`, `gcs`
(see [Large files](/guide/storage#large-files)) — the bytes go **straight to
storage**. This module holds only the 64 KiB sniff window; the driver holds
what its upload protocol needs — one part at a time on S3 multipart
(`partSizeBytes × queueSize`, 20 MiB by default), the SDK's block buffers on
Azure — and never up to `maxSize`. Pass `contentLength` when the client
declared the file's exact size; S3 then streams it into one `PutObject`.

```ts
// A raw PUT whose body IS the file: its Content-Length is the file's size.
// (In a multipart request it is not — see declaredLength above.)
const declared = request.headers['content-length']
await files.upload(request.raw, {
  name,
  contentType: request.headers['content-type'] ?? 'application/octet-stream',
  ...(declared !== undefined ? { contentLength: Number(declared) } : {}),
})
```

A declared `contentLength` is held to its word: not a non-negative integer →
`400 STORAGE_CONTENT_LENGTH_INVALID` before anything is read; above `maxSize` →
`413 FILE_TOO_LARGE`; a body with more or fewer bytes →
`400 STORAGE_CONTENT_LENGTH_MISMATCH`, with no object and no record left.

The buffered path — at most `maxSize` in memory, then `disk.put` — remains the
fallback for a driver without `putStream`, an unbounded `validate.maxSize` with
no declared `contentLength`, or a custom `checkQuota` (which is asked to
approve a size the stream does not have yet). The record is identical either
way, and a failed upload leaves neither a record nor a partial object.
:::

::: warning The `contentType` is the client's claim
Without sniffing, `allowedTypes` matches the content type you pass in, which for
a browser upload is whatever the browser said: an HTML page sent as
`application/pdf` passes. Turn on `validate.sniff` (below) — and keep the
antivirus/moderation pass and the signed-URL `attachment` default (see
[Storage](/guide/storage)) so a mislabelled HTML or SVG upload can't render on
the storage origin.
:::

### Size and type limits

`validate.maxSize` defaults to `DEFAULT_MAX_FILE_SIZE` — **25 MiB** — and is
applied even when you pass no `validate` at all. Anything larger throws
`FileTooLargeError` (`413 FILE_TOO_LARGE`) before a byte is written:

```ts
import { DEFAULT_MAX_FILE_SIZE } from '@basaltkit/files'

filesPlugin({ disk: 'uploads', validate: { maxSize: 50 * 1024 * 1024 } })  // raise it
filesPlugin({ disk: 'uploads', validate: { maxSize: Number.POSITIVE_INFINITY } }) // opt out
```

`allowedTypes` is an allowlist with a `type/*` wildcard: `['image/*',
'application/pdf']` accepts `image/png` and `application/pdf` and rejects
everything else with `FileTypeNotAllowedError` (`415 FILE_TYPE_NOT_ALLOWED`).
With no `allowedTypes`, every content type is accepted.

#### Content sniffing (`validate.sniff`)

`validate: { sniff: true }` checks what the bytes **are** instead of trusting
what the client declared. The built-in sniffer reads the file's signature (magic
bytes, no dependency) and recognises PDF, PNG, JPEG, GIF, WebP, TIFF (both byte
orders), ZIP, the Office formats (docx/xlsx/pptx, from the ZIP entry names) and
OpenDocument (odt/ods/odp/…, from its `mimetype` entry), plus the formats that are dangerous when disguised: HTML, SVG and XML text, and
executables (PE/`MZ`, ELF, Mach-O, `#!` scripts). With it on:

- content that contradicts the declared type is refused with
  `FileTypeMismatchError` (`415 FILE_TYPE_MISMATCH`) — an HTML page sent as
  `application/pdf`, an `.exe` sent as `image/jpeg`, an SVG sent as `image/png`,
  a Word file sent as a PDF;
- a declared PDF/PNG/JPEG/GIF/WebP/TIFF/ZIP/Office type whose bytes don't carry
  that signature (a renamed or truncated file) is refused the same way;
- `allowedTypes` judges the **detected** type, the record's `contentType` is the
  detected type, and the client's claim is kept in `metadata.declaredType`;
- content the sniffer has no signature for (plain text, CSV, …) keeps its
  declared type. `application/octet-stream` (or no type) is accepted as
  "unknown" and stored as what the bytes are **only when that is an inert
  format** — PDF, a raster image, audio, video, ZIP/Office. HTML, SVG, XML,
  scripts and executables sent as "some bytes" are refused with
  `FileTypeMismatchError`, never relabelled into a type a browser renders or
  runs; storing one takes declaring it, and `allowedTypes` then judges that.

```ts
filesPlugin({
  disk: 'uploads',
  validate: { allowedTypes: ['image/*', 'application/pdf'], sniff: true },
})

// or your own detector (receives the first 64 KiB; return a MIME type or null)
filesPlugin({ disk: 'uploads', validate: { sniff: (head) => myDetector(head) } })
```

Sniffing is **off by default** (it changes what gets stored), but consider
enabling it for any app whose users upload files other users open.
`sniffContentType(bytes)` is exported if you want the same detector elsewhere.

The sniffer sees only the first 64 KiB. An Office file whose first ZIP entry is
large (a thumbnail, embedded media) keeps its Word/Excel parts past that and
reads as "a ZIP": declared as docx/xlsx/pptx/odt/…, it is stored under the
declared type when the window is full and holds no end of the archive. A ZIP
the sniffer sees whole, with no office parts, is still refused as a disguise.

The pipeline's cap is separate from the storage facade's own per-`put`
`maxBytes` / `allowedContentTypes` — see the
[storage options reference](/guide/storage). You do not need both; `filesPlugin`
is the right place for upload policy.

## Quotas

`maxTotalBytes` is the built-in per-tenant cap. Before each upload the store's
`totalSize(tenantId)` is summed against the incoming size; over the line throws
`StorageQuotaExceededError` (`402 FILE_QUOTA_EXCEEDED`).

To tie storage to a plan instead, wire `checkQuota` — an async hook that throws
to reject — into [`@basaltkit/subscriptions`](/guide/billing):

```ts
filesPlugin({
  disk: 'uploads',
  checkQuota: (tenantId, size) =>
    subscriptions.features(tenantId).consume('storage_bytes', size),
})
```

Both run when both are set: `maxTotalBytes` first, then `checkQuota`. Note that
`consume()` **records** the consumption, so a `checkQuota` built on it must be
balanced by releasing the units when a file is deleted (listen for
`file:deleted`) — otherwise a tenant's plan quota only ever goes down.

## Serving and downloading

Three ways to get bytes back to a client, in order of preference:

```ts
// 1. A signed URL straight to the object — no bytes through your app.
const url = await files.temporaryUrl(id, '15m')

// 2. The bytes, for small files or when you must proxy.
const { record, content } = await files.download(id)

// 3. Metadata only.
const record = await files.get(id)          // FileRecord | null
const all = await files.list()              // FileRecord[] for the tenant
```

`temporaryUrl` inherits the storage default: **`Content-Disposition:
attachment`**, so an uploaded HTML or SVG can never render top-level on the
storage origin. Pass `{ disposition: 'inline' }` (fourth argument) when
in-browser rendering is deliberate — embedded `<img>`/`<video>` uses render
either way. The full rationale is in [Storage](/guide/storage).

```ts
await files.temporaryUrl(id, '15m', undefined, { disposition: 'inline' })
```

### Streaming a download

When you must proxy a large file, `downloadStream()` mirrors `download()` —
same tenant scoping, same quarantine gate — without loading it into memory:

Return it with `stream()` from `@basaltkit/http` — the neutral
[streaming response](/guide/adapters#streaming-responses) — and the adapter pipes
it for you on Fastify, Express and Hono alike:

```ts
import { route, stream } from '@basaltkit/http'

route({
  method: 'GET',
  url: '/documents/:id',
  meta: { auth: true },
  async handler({ params }) {
    const { record, stream: body } = await files.downloadStream(params.id)
    return stream(body, { contentType: record.contentType, contentLength: record.size, filename: record.name })
  },
})
```

The adapter owns the stream from there: a client that disconnects mid-download
destroys the source (no leaked S3 socket or file descriptor), a slow client slows
the read instead of filling memory, and `HEAD` answers with the headers alone.
`filename` is sanitised and RFC 5987-encoded, so a user-supplied name cannot
inject a header.

**Consume the stream or `destroy()` it** — an abandoned one holds a connection
(S3, Azure, GCS) or a file descriptor (local) open; handing it to `stream()`
passes that responsibility to the adapter. With `requireScan` a quarantined file
throws `423 FILE_NOT_SCANNED` / `403 FILE_INFECTED` before the stream is ever
opened; `{ bypassQuarantine: true }` is for the scanner only.
`files.canStreamDownloads()` tells you whether the disk's driver can stream at
all — one that cannot throws `STORAGE_GET_STREAM_UNSUPPORTED`, so fall back to
`download()` there (which is what `fileRoutes()` does).

### Quarantine until scanned (`requireScan`)

`markScanned(id, { clean: false })` records a failed scan, but on its own does
not stop the file being served. `filesPlugin({ requireScan: true })` makes the
scan a gate: `download()`, `downloadStream()` and `temporaryUrl()` (and so
`GET /files/:id/content` and `POST /files/:id/url`)
throw `FileNotScannedError` (`423 FILE_NOT_SCANNED`) until a scan reports the
file clean, and `FileInfectedError` (`403 FILE_INFECTED`) once one reports it
not clean — forever, until a new clean scan. A scan timestamp without a clean
verdict counts as not scanned (fail closed). `GET /files` and `GET /files/:id`
still list the file, with `scannedAt` and the verdict as `scan: { clean }` (the
scanner's `detail` stays server-side), so a UI can show "scanning…" or
"blocked". The errors carry their status, so Fastify, Express
and Hono answer identically.

The scanner itself has to read the quarantined bytes: pass
`{ bypassQuarantine: true }` to `download` there — and nowhere that serves users.

```ts
filesPlugin({ disk: 'uploads', requireScan: true })

// in the scan job
const { content } = await files.download(id, tenantId, { bypassQuarantine: true })
await files.markScanned(id, { clean: await antivirus.check(content) }, tenantId)
```

For ClamAV there is nothing to write: `clamavScanner()` streams the bytes to
`clamd` over its `zINSTREAM` protocol, and `filesPlugin({ scanner })` scans
every upload before `upload()` returns. The record it returns carries the
verdict. By default, a scanner that cannot judge (daemon down, timeout, file
over `StreamMaxLength`) never fails the upload and never marks it clean: the
file stays quarantined and `file:scan-failed` is emitted, for a job to retry
with `scanFile(files, scanner, id, tenantId)`.

```ts
import { clamavScanner, filesPlugin } from '@basaltkit/files'

filesPlugin({ disk: 'uploads', requireScan: true, scanner: clamavScanner({ host: 'clamav' }) })
```

**Switching the antivirus on in a running app.** `requireScan: true` would lock
every file already stored. `requireScan: { since: new Date('2026-12-15') }`
gates only files uploaded from then on; older ones are served until a scan
reports them not clean — scan the backlog with `scanFile()` in a job.

With a `scanner` configured, `requireScan: { since: 'scanner' }` does the same
without a date for the app to keep. Every upload made while there is a scanner
is marked `metadata.scan: { pending: true }` until its verdict, and is gated. A
file stored before there was a scanner carries no mark, so it is served until a
scan reports it not clean.

**No unscanned file kept.** `scanFailure: 'delete'` removes an upload the
scanner could not judge instead of keeping it quarantined; `file:scan-failed`
says `deleted: true`, and the client uploads again.

**Refusing the upload instead.** With `scan: 'reject'`, the scan decides the
upload: an infected file throws `422 FILE_INFECTED`, and a scanner that cannot
judge throws `503 FILE_SCAN_UNAVAILABLE`. Either way nothing is kept, and no
`file:uploaded` or `file:deleted` is emitted. Pass it per upload,
`files.upload(content, { …, scan: 'reject' })`, or for `POST /files` with
`fileRoutes({ scan: 'reject' })`.

**Bytes the server produced.** A sealed PDF or a generated report does not
need the antivirus, and must not be deleted when `clamd` is down. Upload it
with `scan: 'skip'`: it is not scanned, and is recorded as clean
(`scan.detail: 'skipped'`) so `requireScan` serves it. Never pass it for bytes
a client sent.

Signed URLs need a driver that supports them: `s3`, GCS and Azure do, the
`local` driver throws `TemporaryUrlUnsupportedError`
(`STORAGE_TEMPORARY_URL_UNSUPPORTED`). In local development, proxy through
`files.download()` instead.

`files.delete(id)` removes the object and the record and emits `file:deleted`.
It is idempotent: deleting an unknown id is a silent no-op, never a 404.

## Post-processing hooks

`file:uploaded` fires after the record is saved, so the upload response never
waits on your scanner. The typical pattern is to dispatch a queue job and record
the outcome with `markScanned`, which stamps `scannedAt`, merges the result
into `metadata.scan` and emits `file:scanned`:

```ts
import { defineJob } from '@basaltkit/queue'
import { FILES } from '@basaltkit/files'
import { app } from './app.js'

const files = app.container.get(FILES)

const ScanFile = defineJob<{ tenantId: string; id: string }>({
  name: 'files.scan',
  queue: 'files',
  async handle({ tenantId, id }) {
    // explicit tenant: jobs have no ctx; bypassQuarantine because with requireScan the file is not served yet
    const { content } = await files.download(id, tenantId, { bypassQuarantine: true })
    const clean = await antivirus.check(content)            // your scanner
    await files.markScanned(id, { clean }, tenantId)        // emits file:scanned
  },
})

// on upload, dispatch the scan job — no coupling to the upload path
app.hooks.on('file:uploaded', ({ file }) =>
  ScanFile.dispatch({ tenantId: file.tenantId, id: file.id }))
```

::: tip Pass `tenantId` explicitly in jobs
Inside a request the tenant is read from `ctx()`. A queue worker runs outside
any request, so pass the `tenantId` you put on the job payload — every `Files`
method takes it as an optional argument for exactly this reason. Without it you
get `400 FILE_TENANT_REQUIRED`, not another tenant's file.
:::

Derivatives (thumbnails, transcodes) follow the same shape, using the storage
image pipeline. It needs an `imageProcessor` — `SharpImageProcessor` from
`@basaltkit/image-sharp` — on `storagePlugin`, and the disk operations must run
in the file's tenant context:

```ts
import { runWithContext } from '@basaltkit/core'
import { STORAGE } from '@basaltkit/storage'

app.hooks.on('file:uploaded', async ({ file }) => {
  if (!file.contentType.startsWith('image/')) return
  const disk = app.container.get(STORAGE).disk('uploads')
  await runWithContext({ tenant: { id: file.tenantId } } as never, async () => {
    await disk.image(file.path).resize(256, 256).webp().save(`${file.path}-thumb.webp`)
  })
})
```

Without a processor configured the pipeline's terminal throws
`ImageProcessingUnavailableError` (`STORAGE_IMAGE_UNAVAILABLE`). See the
[image pipeline section of the storage guide](/guide/storage).

## Routes

`fileRoutes()` mounts read/manage endpoints for the **current tenant's** files.
They are built on the neutral `route()` from `@basaltkit/http`, so they serve
identically on Fastify, Express and Hono. Uploading is not among them — you
write that route yourself with the neutral `upload()` body kind shown in
[Uploading](#uploading), so you choose its limits, authorization and naming.

| Route | Body | Returns |
| --- | --- | --- |
| `GET /files` | — | the files the caller may read, each through `present` |
| `GET /files/:id` | — | one file through `present`, or `404 FILE_NOT_FOUND` |
| `GET /files/:id/content` | — | the bytes, **streamed**, `Content-Disposition: attachment`; `404`, or `423`/`403` while quarantined |
| `POST /files` *(opt-in)* | `multipart/form-data` | `201` with the created files, through `present` |
| `POST /files/:id/url` | `{ expiresIn? }` (default `'15m'`, at most `maxUrlTtl`) | `{ url }` — signed, `attachment` |
| `DELETE /files/:id` | — | `204`, or `404 FILE_NOT_FOUND` |

`GET /files/:id/content` streams straight from the disk with
[`stream()`](/guide/adapters#streaming-responses): nothing is buffered, a client
that disconnects mid-download destroys the source, and `HEAD` answers with the
headers alone. It is authorized with the `'download'` action, and both the
quarantine gate (423/403) and the 404 close **before the first byte**. A driver
that cannot stream (no `getStream`) still serves it, buffered. Turn the route off
with `fileRoutes({ download: false })` if your deployment only ever hands out
signed URLs.

**Public projection.** No route answers with the raw `FileRecord`. Every record
goes through `present`, by default `toPublicFile(record)`:
`{ id, name, contentType, size, createdAt, scannedAt?, scan?: { clean }, metadata? }`.
Left server-side: `path` (your bucket layout), `checksum`, `tenantId`,
`uploadedBy` (a user id — someone else's, on a shared drive) and the scanner's
`detail` (engine output: signature names, versions, temp paths); `metadata`
loses only its internal `scan` entry. Choose your own shape on purpose:

```ts
fileRoutes({
  shared: true,
  // runs after authorization, as the caller
  present: (file, user) => ({ ...toPublicFile(file), mine: file.uploadedBy === user.id }),
})
```

::: warning Upgrading from @basaltkit/files 5.x
These routes used to return the whole record. A client that read `path`,
`checksum`, `uploadedBy`, `tenantId` or `metadata.scan.detail` from them now
needs a `present` that adds it back. `files.get()` / `files.list()` and the hooks
still hand your server code the full record.
:::

`POST /files` is mounted only when you pass `upload`. It has no per-record
`authorize` decision to make — there is no record yet — so it accepts any
authenticated caller and leans on `Files`' own rules (tenant scoping, `validate`,
quota). Bound it at the edge with `maxBytes` / `maxFiles` / `allowedTypes`, and
rate-limit it like any other write route.

**Owner-only by default.** A user reaches only the files whose `uploadedBy` is
their own `ctx().user.id` — so pass `uploadedBy` in your upload handler (above).
A file the caller may not reach answers `404`, exactly like a missing one, and a
file uploaded without `uploadedBy` is reachable by nobody through these routes.
Choose a different policy explicitly:

```ts
fileRoutes({ shared: true })   // a tenant-wide drive: every member reaches every file

fileRoutes({
  // action: 'read' | 'url' | 'delete'; GET /files keeps the records allowed for 'read'
  authorize: (action, record, user) =>
    record.uploadedBy === user.id || (action !== 'delete' && record.metadata?.['public'] === true),
})
```

::: danger Authentication is not tenant authorization
Every route declares `meta: { auth: true }`, which proves *who* is calling. It
does **not** prove the caller belongs to the tenant the request resolved to —
the tenant comes from a header or a `Host`, both client-controlled. Register
[`tenantMembershipPlugin()`](/guide/teams) so a valid user of tenant A sending
tenant B's identifier is stopped with `403 TEAM_NOT_A_MEMBER` before any file
code runs. Without it, `GET /files` lists whichever tenant the request claims.
:::

## Storing metadata durably

The default `FileStore` is `MemoryFileStore` — per process, gone on restart,
and the bytes then outlive the records that point at them. There is **no
`files-sqlite` / `files-prisma` package**: file metadata belongs in your own
schema next to the domain rows that reference it. The contract is six methods:

```ts
import type { FileStore, FileRecord, FilePatch } from '@basaltkit/files'

class PrismaFileStore implements FileStore {
  constructor(private readonly prisma: PrismaClient) {}
  async create(record: FileRecord) { await this.prisma.file.create({ data: record }) }
  async find(tenantId: string, id: string) { return this.prisma.file.findFirst({ where: { tenantId, id } }) }
  async list(tenantId: string) { return this.prisma.file.findMany({ where: { tenantId } }) }
  async update(tenantId: string, id: string, patch: FilePatch) {
    return this.prisma.file.update({ where: { id }, data: patch })
  }
  async delete(tenantId: string, id: string) { await this.prisma.file.deleteMany({ where: { tenantId, id } }) }
  async totalSize(tenantId: string) {
    const { _sum } = await this.prisma.file.aggregate({ _sum: { size: true }, where: { tenantId } })
    return _sum.size ?? 0
  }
}

filesPlugin({ disk: 'uploads', store: new PrismaFileStore(prisma) })
```

Every method is passed the `tenantId` — keep it in the `where` clause of all of
them. `totalSize` is the quota's hot path, so index `(tenantId)`. See
[Persistence](/guide/persistence).

## Options reference

### `filesPlugin(options)`

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `disk` | `Disk \| string` | — (required) | The storage disk, by instance or by the name declared in `storagePlugin({ disks })`. An unknown name throws `UnknownDiskError` when `FILES` is first resolved |
| `store` | `FileStore` | `MemoryFileStore` | Where metadata lives — implement it over your database in production, or the records vanish on restart |
| `validate` | `FileValidation` | `{ maxSize: 25 MiB }` | Upload policy (below). Passing `validate` **merges** with the default cap; it does not remove it |
| `maxTotalBytes` | `number` | unlimited | Built-in per-tenant quota, checked against `store.totalSize()` before each upload. Quota-checked uploads of one tenant run one at a time in the process, and the total is re-checked after the insert (an overrun made by another instance is rolled back) |
| `checkQuota` | `(tenantId, size) => void \| Promise<void>` | — | Custom quota — throw to reject. Wire it to a plan feature in `@basaltkit/subscriptions`. Runs *after* `maxTotalBytes` |
| `requireScan` | `boolean \| { since }` | `false` | Quarantine (`{ since }`: only files uploaded from that date): `download`/`temporaryUrl` throw `423 FILE_NOT_SCANNED` until `markScanned` reports the file clean, `403 FILE_INFECTED` after a failed scan. See [Quarantine until scanned](#quarantine-until-scanned-requirescan) |
| `scanFailure` | `'keep' \| 'delete'` | `'keep'` | An upload the `scanner` could not judge: kept unscanned, or deleted |
| `verifyDownloads` | `boolean` | `false` | Hash every download and compare it with the SHA-256 recorded at upload. A mismatch throws `500 FILE_INTEGRITY_FAILED` (`download`) or breaks the stream at its end (`downloadStream`, so the route) — never a silently wrong file — and emits `file:integrity-failed`. Per call: `{ verify }` |

The `Files` service takes the same options plus `hooks` (the `HookBus`, injected
by the plugin) and `now` (an injectable clock for tests); construct it directly
with `new Files({ disk, ... })` when you want the pipeline without the DI
container.

### `FileValidation` (the `validate` option)

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `maxSize` | `number` (bytes) | `DEFAULT_MAX_FILE_SIZE` = `25 * 1024 * 1024` | Reject bigger payloads with `413`. Set `Number.POSITIVE_INFINITY` to opt out of the cap deliberately |
| `allowedTypes` | `string[]` | any type | Allowlist with `type/*` wildcards (`'image/*'`). Matched against the `contentType` **you pass to `upload`** — or, with `sniff`, against the detected type |
| `sniff` | `boolean \| (bytes: Uint8Array) => string \| null` | `false` | Detect the real type from the magic bytes; refuse mismatches with `415 FILE_TYPE_MISMATCH`, store the detected type, keep the claim in `metadata.declaredType`. See [Content sniffing](#content-sniffing-validate-sniff) |

### `fileRoutes(options?)`

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `authorize` | `(action, record, user) => boolean \| Promise<boolean>` | owner-only | Your per-record policy. `action` is `'read'` (the record), `'download'` (the bytes), `'url'` or `'delete'`; `user` is `ctx().user`. Replaces the default |
| `shared` | `boolean` | `false` | Every authenticated user of the tenant reaches every file (ignored when `authorize` is set) |
| `maxUrlTtl` | `DurationInput` | `'1h'` | Longest `expiresIn` a client may request from `POST /files/:id/url` |
| `download` | `boolean` | `true` | Mount `GET /files/:id/content`, the streamed download |
| `upload` | `{ maxBytes, maxFiles?, allowedTypes? }` | — (off) | Mount `POST /files`, the streamed upload. `maxFiles` defaults to `1`; `allowedTypes` matches the **declared** type (`image/png`, `image/*`) |
| `present` | `(record, user) => unknown` | `toPublicFile` | Shapes every record the routes answer with. The default keeps `path`, `checksum`, `tenantId`, `uploadedBy` and the scan `detail` server-side |
| `meta` | `Record<string, unknown>` | — | Extra route metadata merged into every route — a guard (`{ can: 'files:read' }`), a rate limit, OpenAPI tags. `auth: true` is always applied on top |

Every route declares `meta: { auth: true }` (plus whatever `meta` you pass) — there is no
`auth: false` escape hatch, unlike `billingRoutes`. If authentication genuinely
happens at an outer edge, waive the boot check with the adapter's
`allowUnguardedMeta` instead of removing the meta.

`POST /files/:id/url` accepts `{ expiresIn }` as a duration string (`'30s'`,
`'15m'`, `'1h'`); it defaults to `'15m'`, must be positive and at most
`maxUrlTtl` (a longer or malformed value answers `400`), and always signs with
the `attachment` disposition.

### `Files` service methods

| Method | Purpose |
| --- | --- |
| `upload(content, input)` | The pipeline. `content` is a `Buffer`/`Uint8Array`, a Node `Readable`, an `AsyncIterable<Uint8Array>` or a web `ReadableStream`; `input` is `{ name, contentType, tenantId?, uploadedBy?, metadata?, contentLength? }`. A stream goes straight to the backend when the driver supports `putStream`; `contentLength` is the client's declared size (a hint — the real one is always measured) |
| `get(id, tenantId?)` | `FileRecord \| null` — no throw for a miss |
| `list(tenantId?)` | Every record for the tenant |
| `download(id, tenantId?, { bypassQuarantine?, verify? })` | `{ record, content }`; throws `FileNotFoundError`, and with `requireScan` `FileNotScannedError` / `FileInfectedError` unless `bypassQuarantine` (for the scanner only). With `verify` (or `verifyDownloads`), `FileIntegrityError` when the bytes no longer match the upload's SHA-256 |
| `verify(id, tenantId?)` | `{ status: 'ok' \| 'mismatch' \| 'unverifiable', expected, actual? }` — re-reads (streamed where possible) and compares with the recorded SHA-256, for a scheduled integrity sweep; emits `file:integrity-failed` on a mismatch |
| `downloadStream(id, tenantId?, { bypassQuarantine?, verify? })` | `{ record, stream }` — the same contract as `download`, quarantine included, without buffering. The caller must consume or `destroy()` the stream; needs a driver with `getStream` |
| `canStreamDownloads()` | `true` when the disk's driver implements `getStream` (local, S3, Azure, GCS) — take the streaming path where it exists, buffer where it does not |
| `temporaryUrl(id, expiresIn, tenantId?, { disposition? })` | Signed URL; `attachment` by default. Gated by `requireScan` like `download` |
| `delete(id, tenantId?)` | Removes object + record, emits `file:deleted`; idempotent |
| `markScanned(id, { clean, detail? }, tenantId?)` | Records an out-of-band scan result, emits `file:scanned` |

## Failure modes & troubleshooting

| Error | Code | HTTP | When |
| --- | --- | --- | --- |
| `FileTooLargeError` | `FILE_TOO_LARGE` | 413 | Payload above `validate.maxSize` — 25 MiB by default, even with no `validate` |
| `FileTypeNotAllowedError` | `FILE_TYPE_NOT_ALLOWED` | 415 | `contentType` (with `sniff`, the detected type) not matched by `validate.allowedTypes` |
| `FileTypeMismatchError` | `FILE_TYPE_MISMATCH` | 415 | `validate.sniff` is on and the bytes contradict the declared type (`error.declared`, `error.detected`) |
| `FileNotScannedError` | `FILE_NOT_SCANNED` | 423 | `requireScan` is on and no scan has reported the file clean yet |
| `FileInfectedError` | `FILE_INFECTED` | 403 | `requireScan` is on and the last scan reported the file not clean |
| `StorageQuotaExceededError` | `FILE_QUOTA_EXCEEDED` | 402 | `maxTotalBytes` would be exceeded by this upload |
| `FileNotFoundError` | `FILE_NOT_FOUND` | 404 | `download` / `markScanned` / `GET /files/:id` for an id that isn't this tenant's |
| `FileTenantRequiredError` | `FILE_TENANT_REQUIRED` | 400 | No `tenantId` argument **and** no `ctx().tenant` — typically a queue worker or CLI |
| `StorageContentLengthInvalidError` | `STORAGE_CONTENT_LENGTH_INVALID` | 400 | `contentLength` is negative, fractional, not finite or past `MAX_SAFE_INTEGER` — nothing is read |
| `StorageContentLengthMismatchError` | `STORAGE_CONTENT_LENGTH_MISMATCH` | 400 | The body carried more or fewer bytes than `contentLength` — no object, no record |
| `FileTenantMismatchError` | `FILE_TENANT_MISMATCH` | 403 | A `tenantId` argument that differs from `ctx().tenant` — inside a tenant context the argument can only name that tenant, never widen to another |
| `UnknownDiskError` | `STORAGE_UNKNOWN_DISK` | — | `disk: 'name'` doesn't match any disk in `storagePlugin({ disks })` |
| `TemporaryUrlUnsupportedError` | `STORAGE_TEMPORARY_URL_UNSUPPORTED` | — | `temporaryUrl` on the `local` driver |
| `StorageFileNotFoundError` | `STORAGE_FILE_NOT_FOUND` | — | The record exists but the object doesn't — bytes deleted out of band, or the disk/`scope` changed under the records |
| `ImageProcessingUnavailableError` | `STORAGE_IMAGE_UNAVAILABLE` | — | `disk.image(…)` with no `imageProcessor` on `storagePlugin` |
| `UnguardedRouteMetaError` | `HTTP_UNGUARDED_ROUTE_META` | boot | `fileRoutes()` registered without `authPlugin` — every route declares `meta.auth` |

- **`400 FILE_TENANT_REQUIRED` from a queue worker or a cron job** — there is no
  ambient tenant outside a request. Put the `tenantId` on the job payload and
  pass it to every `Files` call.
- **`GET /files` returns another tenant's files** — the tenant identifier is
  client-supplied and `meta.auth` doesn't check membership. Register
  [`tenantMembershipPlugin()`](/guide/teams).
- **`GET /files` returns `[]` for files that exist** — the default policy is
  owner-only: the files were uploaded without `uploadedBy`, or by someone else.
  Pass `uploadedBy: ctx().user.id` on upload, or choose `shared: true` /
  `authorize` on `fileRoutes()`.
- **Files vanish after a redeploy, but the bytes are still in the bucket** —
  you are still on `MemoryFileStore`. Implement `FileStore` over your database.
- **`STORAGE_TEMPORARY_URL_UNSUPPORTED` only in development** — the `local`
  driver can't sign URLs. Serve through `files.download()` in dev, or run MinIO
  behind an `s3` disk so both environments behave the same.
- **A signed URL downloads instead of previewing** — that is the fail-closed
  default. Pass `{ disposition: 'inline' }` per URL when top-level rendering is
  deliberate.
- **The plan quota never recovers after deletes** — a `checkQuota` built on
  `features().consume()` only increments. Release the units on `file:deleted`.

## Events

| Hook | Payload |
| --- | --- |
| `file:uploaded` | `{ file }` — dispatch the scan/thumbnail job here |
| `file:deleted` | `{ tenantId, id }` |
| `file:scanned` | `{ file }` — emitted by `markScanned` |
| `file:integrity-failed` | `{ file, actual }` — a verified download or `verify()` read bytes that do not match the upload's SHA-256 |

## See also

- [Storage](/guide/storage) — disks, drivers, signed URLs, the image pipeline.
- [Teams](/guide/teams) — `tenantMembershipPlugin()`, the guard that makes the
  tenant-scoped routes above actually tenant-safe.
- [Queues & jobs](/guide/queues) — running scans and transcodes off the request.
- [Multi-tenant SaaS cookbook](/cookbook/multi-tenant-saas) — the whole stack in
  one app.
