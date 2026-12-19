import {
  createToken,
  definePlugin,
  ensureMetadata,
  parseDuration,
  tryCtx,
  type DurationInput,
} from '@basaltkit/core'
import type { Readable } from 'node:stream'
import type {
  CopyDriverOptions,
  PutStreamOptions,
  StorageStat,
  StreamSource,
  TemporaryUploadUrl,
  TemporaryUploadUrlDriverOptions,
  TemporaryUrlOptions,
  PutOptions,
  StorageDriver,
} from './driver.js'
import { ImagePipeline, type ImageProcessor } from './image.js'
import { LocalStorageDriver } from './drivers/local.js'
import { toLimitedReadable } from './streams.js'
import {
  CopyUnsupportedError,
  GetStreamUnsupportedError,
  PutStreamUnsupportedError,
  StatUnsupportedError,
  StorageContentLengthInvalidError,
  StorageContentTypeError,
  StorageCrossTenantCopyError,
  StorageInvalidKeyError,
  StorageInvalidScopeError,
  StorageSigningEndpointInvalidError,
  StorageTenantRequiredError,
  StorageTooLargeError,
  StorageUploadUrlInvalidError,
  TemporaryUploadUrlUnsupportedError,
  TemporaryUrlTtlTooLongError,
  TemporaryUrlUnsupportedError,
  UnknownDiskError,
  PublicUrlUnsupportedError,
} from './errors.js'

export type {
  StorageDriver,
  PutOptions,
  PutStreamOptions,
  StreamSource,
  StorageStat,
  CopyDriverOptions,
  TemporaryUrlOptions,
  TemporaryUploadUrl,
  TemporaryUploadUrlDriverOptions,
} from './driver.js'
export { collectStream, toLimitedReadable } from './streams.js'
export {
  ImagePipeline,
  type ImageProcessor,
  type ImageOp,
  type ImageFormat,
  type ImageMetadata,
  type ResizeOptions,
} from './image.js'
export { LocalStorageDriver } from './drivers/local.js'
export {
  CopyUnsupportedError,
  GetStreamUnsupportedError,
  ImageProcessingUnavailableError,
  PutStreamUnsupportedError,
  StatUnsupportedError,
  StorageStreamLengthRequiredError,
  StorageContentLengthInvalidError,
  StorageContentLengthMismatchError,
  StorageContentTypeError,
  StorageCrossTenantCopyError,
  StorageFileNotFoundError,
  StorageInvalidKeyError,
  StorageInvalidPathError,
  StorageInvalidScopeError,
  StorageSigningEndpointInvalidError,
  StorageTenantRequiredError,
  StorageTooLargeError,
  StorageUploadUrlInvalidError,
  TemporaryUploadUrlUnsupportedError,
  TemporaryUrlTtlTooLongError,
  TemporaryUrlUnsupportedError,
  UnknownDiskError,
  PublicUrlUnsupportedError,
} from './errors.js'

// eslint-disable-next-line no-control-regex -- NUL/control chars are exactly what we reject
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/**
 * Shared key guard for every driver (L-3). Cloud drivers forward object keys
 * verbatim, so this runs at the facade choke point — the one layer all drivers
 * pass through — rejecting keys that could produce confusing/duplicate objects
 * or defeat prefix-based `list()` isolation. Conservative: normal nested keys
 * like `avatars/123/pic.png` are untouched.
 *
 * Keys must also be canonical: no `.` segment and no empty segment
 * (`a/./b`, `./a`, `a//b`, a trailing `/`, `''`). The local driver resolves
 * those to the same file as `a/b`, while S3/GCS/Azure store distinct objects,
 * so a key could name one file on one driver and three on another. They are
 * refused rather than normalized: silently rewriting a key would let two
 * different strings the app compares (allow-lists, dedupe, audit trails)
 * address the same object. A `list()` prefix may be `''` (the disk root) or end
 * with a single `/`.
 */
function assertValidKey(key: string, kind: 'key' | 'prefix' = 'key'): void {
  if (typeof key !== 'string') throw new StorageInvalidKeyError(String(key))
  if (kind === 'prefix' && key === '') return
  const body = kind === 'prefix' && key.endsWith('/') ? key.slice(0, -1) : key
  if (
    key.startsWith('/') ||
    key.startsWith('\\') ||
    CONTROL_CHARS.test(key) ||
    body.split(/[/\\]/).some((segment) => segment === '..' || segment === '.' || segment === '')
  ) {
    throw new StorageInvalidKeyError(key)
  }
}

/**
 * Shared upload guard for every driver (L-4). Both limits are opt-in, so with
 * no options set behavior is unchanged. Byte size is enforced for `Buffer` and
 * `string` inputs — for those the length is known up front. The driver contract
 * only accepts `Buffer | string`, so there is no unmeasured-stream case here; a
 * future streaming input would need enforcement pushed into the driver.
 */
function enforceUploadLimits(content: Buffer | string, options: PutOptions | undefined): void {
  if (!options) return
  if (options.maxBytes !== undefined) {
    const bytes = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength
    if (bytes > options.maxBytes) throw new StorageTooLargeError(bytes, options.maxBytes)
  }
  if (options.allowedContentTypes && !options.allowedContentTypes.includes(options.contentType ?? '')) {
    throw new StorageContentTypeError(options.contentType, options.allowedContentTypes)
  }
}

/**
 * Largest lifetime a temporary URL may be minted with unless a disk sets
 * `maxTemporaryUrlTtl`: 7 days, the ceiling S3 and GCS V4 signatures enforce
 * natively. A signed URL is a bearer credential that survives the holder's
 * removal from the tenant, so it must not be near-permanent.
 */
export const DEFAULT_MAX_TEMPORARY_URL_TTL = 7 * 24 * 60 * 60 * 1000

/**
 * Largest lifetime a pre-signed upload URL may be minted with unless a disk
 * sets `maxTemporaryUploadUrlTtl`: 1 hour. An upload URL is a write credential
 * — the browser should use it right away, so it has no reason to live long.
 */
export const DEFAULT_MAX_TEMPORARY_UPLOAD_URL_TTL = 60 * 60 * 1000

/** Options for {@link Disk.temporaryUploadUrl}. */
export interface TemporaryUploadUrlOptions {
  /** URL lifetime. Capped by `maxTemporaryUploadUrlTtl` (default 1 hour). */
  expiresIn: DurationInput
  /**
   * Required. The only Content-Type the upload may declare — signed into the
   * URL, so the client cannot upload `text/html` to a URL minted for `image/png`.
   */
  contentType: string
  /** Exact body size in bytes. Signed on S3; a size range on GCS; not bindable on Azure. */
  contentLength?: number
  /** Base64-encoded SHA-256 of the body. Signed on S3 (S3 verifies it); unsupported on GCS. */
  checksumSha256?: string
  /**
   * Facade-enforced cap on the declared `contentLength` (like `PutOptions.maxBytes`).
   * When set, `contentLength` becomes mandatory — the signature is what enforces it.
   */
  maxBytes?: number
  /** Facade-enforced allowlist for the declared `contentType` (like `PutOptions.allowedContentTypes`). */
  allowedContentTypes?: readonly string[]
  /**
   * Sign the URL for this base endpoint instead of the driver's own — the SAME
   * bucket reached under another host.
   *
   * The case this exists for: an isolated worker (or a browser) that must
   * upload to a bucket it reaches under a different name than the API does —
   * `http://minio:9000` on a container network vs the app's public endpoint.
   * Deployment concern, never client input: a signature minted for a host you
   * do not control is a credential handed to that host.
   *
   * S3 signs for it (region, path style and SSE unchanged); Azure and GCS
   * refuse it — their SDKs derive the signed URL from the account/bucket host.
   */
  endpoint?: string
}

/** Options for {@link Disk.putStream}. */
export interface PutStreamInput extends PutStreamOptions {
  /**
   * Required: a streaming upload has no bytes to fall back on, so the type is
   * declared up front. It is checked against `allowedContentTypes` before a
   * single byte is read.
   */
  contentType: string
}

/** Options for {@link Disk.copy}. */
export interface CopyOptions extends CopyDriverOptions {
  /**
   * Destination disk. Defaults to the source disk. A different disk on the
   * SAME driver instance still copies server-side; anything else falls back to
   * `getStream` → `putStream` (and finally `get` → `put`).
   */
  disk?: Disk
  /**
   * Cap applied to the fallback copy, which is the only one whose bytes travel
   * through this process. A server-side copy never reads the body, so it
   * cannot be capped here — use it deliberately.
   */
  maxBytes?: number
  /**
   * Refuse to fall back: throw {@link CopyUnsupportedError} instead of moving
   * the bytes through this process. Use it when a copy that quietly downloads
   * and re-uploads a multi-gigabyte object would be a bug, not a slow path.
   */
  requireServerSide?: boolean
}

// type/subtype with optional parameters; no whitespace runs, CR/LF or other control chars.
const CONTENT_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:; ?[a-z0-9!#$&^_.+-]+=(?:[a-z0-9!#$&^_.+-]+|"[^"\u0000-\u001f\u007f]*"))*$/i
// 32 bytes, base64: 43 characters + one '=' pad.
const SHA256_BASE64 = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/

/**
 * A signing endpoint must be an absolute `http(s)` base URL with nothing that
 * belongs to a request in it. It is a deployment concern, not user input:
 * whoever sets it is telling the signer which host serves the SAME bucket.
 */
function assertSigningEndpoint(endpoint: string): void {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new StorageSigningEndpointInvalidError(`"${endpoint}" is not an absolute URL (e.g. "https://files.example.com").`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new StorageSigningEndpointInvalidError(`"${url.protocol}" is not allowed; use http: or https:.`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new StorageSigningEndpointInvalidError('it must not carry credentials (user:password@).')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new StorageSigningEndpointInvalidError('it must not carry a query string or fragment.')
  }
}

function validateUploadUrlOptions(options: TemporaryUploadUrlOptions): TemporaryUploadUrlDriverOptions {
  const { contentType, contentLength, checksumSha256, maxBytes, allowedContentTypes, endpoint } = options
  if (endpoint !== undefined) assertSigningEndpoint(endpoint)
  if (typeof contentType !== 'string' || !CONTENT_TYPE.test(contentType)) {
    throw new StorageUploadUrlInvalidError('contentType is required and must be a valid media type (e.g. "image/png").')
  }
  if (contentLength !== undefined && !(Number.isSafeInteger(contentLength) && contentLength >= 0)) {
    throw new StorageUploadUrlInvalidError('contentLength must be a non-negative integer.')
  }
  if (checksumSha256 !== undefined && !SHA256_BASE64.test(checksumSha256)) {
    throw new StorageUploadUrlInvalidError('checksumSha256 must be the base64-encoded 32-byte SHA-256 digest.')
  }
  if (allowedContentTypes && !allowedContentTypes.includes(contentType)) {
    throw new StorageContentTypeError(contentType, allowedContentTypes)
  }
  if (maxBytes !== undefined) {
    if (contentLength === undefined) {
      throw new StorageUploadUrlInvalidError('maxBytes requires a declared contentLength, so the signature can enforce it.')
    }
    if (contentLength > maxBytes) throw new StorageTooLargeError(contentLength, maxBytes)
  }
  return {
    contentType,
    ...(contentLength !== undefined ? { contentLength } : {}),
    ...(checksumSha256 !== undefined ? { checksumSha256 } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
  }
}

export interface DiskOptions {
  /**
   * Dynamic path prefix resolved on every operation. The default reads
   * `ctx().tenant.id` — automatic tenant isolation (`tenants/<id>/`). Pass
   * `null` to disable (a deliberately central disk: backups, branding).
   */
  scope?: (() => string | undefined) | null
  /**
   * What an operation does when the scope resolves nothing (no tenant in
   * context): `'root'` uses the caller's key against the disk root — where
   * every tenant's `tenants/<id>/` tree lives; `'error'` throws
   * {@link StorageTenantRequiredError}.
   *
   * Default: `'error'` for every disk with a scope (the default one or a
   * custom one). The single exception is a `storagePlugin` disk on the default
   * scope in an app that did NOT register `@basaltkit/tenancy` — a
   * single-tenant app, where the root is the only tree there is. A hand-built
   * `new Disk()` cannot know whether tenancy exists, so it fails closed. An
   * explicit value always wins; a disk that is central on purpose should say
   * `scope: null`.
   */
  onMissingScope?: 'root' | 'error'
  /**
   * Upper bound for `temporaryUrl` lifetimes. Default 7 days
   * ({@link DEFAULT_MAX_TEMPORARY_URL_TTL}); a longer request throws
   * {@link TemporaryUrlTtlTooLongError} (400).
   */
  maxTemporaryUrlTtl?: DurationInput
  /**
   * Upper bound for `temporaryUploadUrl` lifetimes. Default: the smaller of
   * 1 hour ({@link DEFAULT_MAX_TEMPORARY_UPLOAD_URL_TTL}) and
   * `maxTemporaryUrlTtl`; an explicit value wins. A longer request throws
   * {@link TemporaryUrlTtlTooLongError} (400).
   */
  maxTemporaryUploadUrlTtl?: DurationInput
  /** Engine that backs `disk.image(...)`. Injected by `storagePlugin`. */
  imageProcessor?: ImageProcessor
  /**
   * Base URL the disk's objects are publicly served from — a CDN, a public
   * bucket, a static route of the app: `'https://cdn.example.com/media'`.
   * `disk.url(key)` joins it with the full key (scope included), each segment
   * percent-encoded (BK-013). Without it, `url()` uses the driver's own `url`
   * when it has one, and throws {@link PublicUrlUnsupportedError} otherwise.
   * Only for objects that are meant to be public; private ones get
   * `temporaryUrl()`.
   */
  publicUrl?: string
}

const isUnsafeScopeSegment = (segment: string): boolean =>
  segment === '' || segment === '.' || segment === '..' || CONTROL_CHARS.test(segment)

/**
 * The only tenant ids the default scope turns into a path segment: lowercase
 * ASCII letters and digits, with `-`, `_` and inner `.`. It is a superset of
 * `@basaltkit/tenancy`'s default grammar (`^[a-z0-9][a-z0-9_-]{0,62}$`).
 *
 * Canonical on purpose. On a case- or normalization-insensitive filesystem
 * (APFS, NTFS) `Acme`, `ACME` and `acme` — or a precomposed and a decomposed
 * `é` — open the SAME directory, while S3/GCS/Azure keep them apart: the local
 * driver would share a tree between two tenants that the cloud drivers
 * isolate. Refusing everything that is not already canonical keeps every
 * driver identical and collision-free; lowercasing instead would merge `Acme`
 * and `acme` on every driver. A trailing `.` is refused because Windows drops
 * it (`acme.` is `acme`), and `.`/`..` never match.
 */
const CANONICAL_TENANT_SEGMENT = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_-])?$/

const defaultScope = (): string | undefined => {
  const tenant = tryCtx()?.['tenant'] as { id?: string } | undefined
  if (!tenant?.id) return undefined
  // The id must be exactly one canonical path segment. 'globex/files' would
  // scope into globex's tree, '..' would collapse onto the bucket root, and
  // 'Globex' would share globex's directory on a case-insensitive filesystem.
  if (!CANONICAL_TENANT_SEGMENT.test(tenant.id)) throw new StorageInvalidScopeError()
  return `tenants/${tenant.id}`
}

/**
 * Whether `key`, written to a central disk, lands in the `tenants/` tree.
 * Compared case-insensitively and past `.`/empty segments, because the local
 * driver resolves `./Tenants//globex` to the same directory as `tenants/globex`
 * on a case-insensitive filesystem.
 */
const isInTenantsTree = (key: string): boolean =>
  key
    .split(/[/\\]+/)
    .filter((segment) => segment !== '' && segment !== '.')[0]
    ?.toLowerCase() === 'tenants'


/** Any scope (default or custom) must be a relative, traversal-free prefix. */
function assertValidScope(scope: string): void {
  // Empty segments only come from a trailing separator here (a leading one is
  // refused and runs collapse in the split), so they are harmless.
  const segments = scope.split(/[/\\]+/).filter((segment) => segment !== '')
  if (scope.startsWith('/') || scope.startsWith('\\') || segments.some(isUnsafeScopeSegment)) {
    throw new StorageInvalidScopeError()
  }
}

/** A named disk: driver + tenant scoping. All app code talks to this API. */
export class Disk {
  private readonly scope: (() => string | undefined) | null
  private readonly onMissingScope: 'root' | 'error' | undefined
  private readonly maxTemporaryUrlTtl: number
  private readonly maxTemporaryUploadUrlTtl: number
  private readonly imageProcessor: ImageProcessor | undefined
  private readonly publicUrl: string | undefined

  constructor(
    readonly name: string,
    private readonly driver: StorageDriver,
    options: DiskOptions = {},
    /**
     * Whether the host app registered `@basaltkit/tenancy`. `storagePlugin`
     * wires this to the container's `'tenancy:active'` metadata marker. It is
     * read on every operation, not once at construction, so the fail-closed
     * default does not depend on plugin order (a disk resolved before
     * tenancy registers). Omitted (a hand-built disk), whether tenancy exists
     * is unknown, and a scoped disk fails closed without a tenant.
     */
    private readonly tenancyActive?: () => boolean,
  ) {
    this.scope = options.scope === undefined ? defaultScope : options.scope
    this.onMissingScope = options.onMissingScope
    this.maxTemporaryUrlTtl =
      options.maxTemporaryUrlTtl === undefined ? DEFAULT_MAX_TEMPORARY_URL_TTL : parseDuration(options.maxTemporaryUrlTtl)
    this.maxTemporaryUploadUrlTtl =
      options.maxTemporaryUploadUrlTtl === undefined
        ? Math.min(DEFAULT_MAX_TEMPORARY_UPLOAD_URL_TTL, this.maxTemporaryUrlTtl)
        : parseDuration(options.maxTemporaryUploadUrlTtl)
    this.imageProcessor = options.imageProcessor
    if (options.publicUrl !== undefined) {
      let parsed: URL
      try {
        parsed = new URL(options.publicUrl)
      } catch {
        throw new TypeError(`Disk "${name}": publicUrl must be an absolute URL, got ${JSON.stringify(options.publicUrl)}`)
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new TypeError(`Disk "${name}": publicUrl must be http(s)`)
      if (parsed.search !== '' || parsed.hash !== '') throw new TypeError(`Disk "${name}": publicUrl must not carry a query or a fragment`)
      this.publicUrl = parsed.href.endsWith('/') ? parsed.href.slice(0, -1) : parsed.href
    } else {
      this.publicUrl = undefined
    }
  }

  /**
   * Whether this disk's driver implements an optional capability, so callers
   * can take the streaming path where it exists and buffer where it does not
   * instead of catching a `STORAGE_*_UNSUPPORTED` error.
   *
   * ```ts
   * if (disk.supports('putStream')) await disk.putStream(key, body, { contentType })
   * else await disk.put(key, await buffer(body), { contentType })
   * ```
   */
  supports(capability: 'temporaryUrl' | 'temporaryUploadUrl' | 'putStream' | 'getStream' | 'copy' | 'stat' | 'url'): boolean {
    if (capability === 'url') return this.publicUrl !== undefined || typeof this.driver.url === 'function'
    return typeof this.driver[capability] === 'function'
  }

  /**
   * The key the driver stores `path` under: validated, with the disk's scope
   * in front (`tenants/acme/avatars/a.png`) — what to hand to a system that
   * reads the backend directly (BK-013). Throws like any operation when the
   * key is invalid or a scoped disk has no tenant.
   */
  resolveKey(path: string): string {
    return this.path(path)
  }

  /**
   * The public URL of an object (BK-013): `publicUrl` joined with the full key
   * (scope included), each segment percent-encoded — or the driver's own
   * `url(key)` when the disk has no `publicUrl`. It does not check that the
   * object exists or is public. Throws {@link PublicUrlUnsupportedError} when
   * the disk has neither; use `temporaryUrl()` for private objects.
   */
  url(path: string): string {
    const key = this.path(path)
    if (this.publicUrl !== undefined) return `${this.publicUrl}/${key.split('/').map(encodeURIComponent).join('/')}`
    if (this.driver.url) return this.driver.url(key)
    throw new PublicUrlUnsupportedError(this.name, this.driver.name)
  }

  /**
   * Opens a fluent image pipeline reading `path` from this disk:
   * `disk.image('a.png').resize(256, 256).webp().save('a.webp')`. Requires an
   * `imageProcessor` (from `@basaltkit/image-sharp`); otherwise the terminal
   * throws `ImageProcessingUnavailableError`.
   */
  image(path: string): ImagePipeline {
    return new ImagePipeline(
      () => this.get(path),
      this.imageProcessor,
      (target, content, options) => this.put(target, content, options),
    )
  }

  // async so a rejected path (this.path throws) surfaces as a rejected promise,
  // consistent with the driver's own async errors.
  async put(path: string, content: Buffer | string, options?: PutOptions): Promise<void> {
    const key = this.path(path)
    enforceUploadLimits(content, options)
    return this.driver.put(key, content, options)
  }

  /**
   * Streams a body straight to the backend: the bytes never sit in this
   * process as one buffer.
   *
   * ```ts
   * await disk.putStream('imports/2026.csv', request.raw, {
   *   contentType: 'text/csv',
   *   maxBytes: 200 * 1024 * 1024,
   * })
   * ```
   *
   * Same safety rules as {@link put}: the key is validated and tenant-prefixed
   * (fail-closed without a tenant), `allowedContentTypes` is checked before any
   * byte is read, and `maxBytes` is enforced WHILE the body arrives — past the
   * cap the upload is aborted with {@link StorageTooLargeError} and the source
   * is destroyed (Node `Readable`) or cancelled (web `ReadableStream`). A
   * partial object may remain on backends that cannot roll back a half-written
   * upload; delete the key when that matters.
   *
   * Pass `contentLength` whenever it is known — S3 streams it straight into
   * one `PutObject` (see the `@basaltkit/storage-s3` README). It is a promise
   * about the body, and it is held to it: a value that is not a non-negative
   * safe integer is refused before any byte is read
   * ({@link StorageContentLengthInvalidError}), and a body that carries more or
   * fewer bytes fails with {@link StorageContentLengthMismatchError} — before
   * its end reaches the driver, so a backend that commits on end (S3, GCS,
   * Azure) stores nothing and the local driver removes its partial file.
   *
   * Drivers without the capability throw {@link PutStreamUnsupportedError}.
   */
  async putStream(path: string, source: StreamSource, options: PutStreamInput): Promise<void> {
    if (!this.driver.putStream) throw new PutStreamUnsupportedError(this.driver.name)
    const key = this.path(path)
    // The declared type and length are judged before the body is touched: an
    // upload that cannot be accepted should never be read.
    if (options.allowedContentTypes && !options.allowedContentTypes.includes(options.contentType)) {
      throw new StorageContentTypeError(options.contentType, options.allowedContentTypes)
    }
    const { contentLength } = options
    if (contentLength !== undefined && !(Number.isSafeInteger(contentLength) && contentLength >= 0)) {
      throw new StorageContentLengthInvalidError(contentLength)
    }
    if (options.maxBytes !== undefined && contentLength !== undefined && contentLength > options.maxBytes) {
      throw new StorageTooLargeError(contentLength, options.maxBytes)
    }
    return this.driver.putStream(key, toLimitedReadable(source, options.maxBytes, contentLength), options)
  }

  async get(path: string): Promise<Buffer> {
    return this.driver.get(this.path(path))
  }

  /**
   * Reads an object as a stream. The caller MUST consume the returned readable
   * to completion or `destroy()` it — an abandoned stream holds a socket (S3,
   * Azure, GCS) or a file descriptor (local) open.
   *
   * ```ts
   * const body = await disk.getStream('reports/2026.csv')
   * await pipeline(body, createWriteStream('/tmp/2026.csv'))
   * ```
   *
   * Drivers without the capability throw {@link GetStreamUnsupportedError};
   * a missing object throws {@link StorageFileNotFoundError}, as `get` does.
   */
  async getStream(path: string): Promise<Readable> {
    if (!this.driver.getStream) throw new GetStreamUnsupportedError(this.driver.name)
    return this.driver.getStream(this.path(path))
  }

  /**
   * Copies an object without the bytes passing through this process, when the
   * driver can (S3 `CopyObject`, Azure copy-from-URL, GCS `file.copy`, local
   * `fs.copyFile`).
   *
   * ```ts
   * await disk.copy('drafts/a.pdf', 'final/a.pdf')
   * await disk.copy('drafts/a.pdf', 'archive/a.pdf', { disk: storage.disk('cold') })
   * ```
   *
   * Both keys are validated and tenant-prefixed — the destination against the
   * destination disk's own scope, so a copy can never write outside the tenant
   * it runs in. A central destination (`scope: null`) has no scope to hold the
   * key, so from a tenant-scoped disk a destination inside `tenants/` is
   * refused with {@link StorageCrossTenantCopyError}: it would name some
   * tenant's tree. Anywhere else on a central disk (`backups/…`) is allowed.
   *
   * Fallbacks, in order: a different driver (or one with no `copy`) is copied
   * with `getStream` → `putStream`, and a driver without those streams with
   * `get` → `put`, which does buffer the object. Both fallbacks move the bytes
   * through this process — for cross-cloud copies of large objects, prefer the
   * provider's own transfer service, or pass `{ requireServerSide: true }` to
   * make a fallback an error ({@link CopyUnsupportedError}) instead.
   */
  async copy(from: string, to: string, options: CopyOptions = {}): Promise<void> {
    const target = options.disk ?? this
    const source = this.path(from)
    if (this.scope !== null && target.scope === null && isInTenantsTree(to)) {
      throw new StorageCrossTenantCopyError(target.name, to)
    }
    const destination = target.path(to)
    const contentTypeOption = options.contentType !== undefined ? { contentType: options.contentType } : {}
    if (target.driver === this.driver && this.driver.copy) {
      return this.driver.copy(source, destination, contentTypeOption)
    }
    if (options.requireServerSide) {
      throw new CopyUnsupportedError(
        this.driver.name,
        target.driver === this.driver
          ? `The "${this.driver.name}" driver cannot copy server-side. Drop requireServerSide to copy through this process, or use a driver that implements copy (local, s3, azure, gcs).`
          : `A server-side copy needs one driver: "${this.driver.name}" (disk "${this.name}") and "${target.driver.name}" (disk "${target.name}") are different backends. Drop requireServerSide to copy through this process.`,
      )
    }
    if (this.driver.getStream && target.driver.putStream) {
      const stat = await this.driver.stat?.(source).catch(() => undefined)
      const contentType = options.contentType ?? stat?.contentType ?? 'application/octet-stream'
      const body = await this.driver.getStream(source)
      try {
        // The size stat() reported is declared to the target AND verified: an
        // object replaced mid-copy fails instead of landing truncated.
        await target.driver.putStream(destination, toLimitedReadable(body, options.maxBytes, stat?.size), {
          contentType,
          ...(stat?.size !== undefined ? { contentLength: stat.size } : {}),
          ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
        })
      } catch (error) {
        body.destroy()
        throw error
      }
      return
    }
    // Last resort: the whole object through memory. Kept so `copy` works on
    // any pair of drivers rather than failing where `get`/`put` would not.
    const content = await this.driver.get(source)
    if (options.maxBytes !== undefined && content.byteLength > options.maxBytes) {
      throw new StorageTooLargeError(content.byteLength, options.maxBytes)
    }
    await target.driver.put(destination, content, contentTypeOption)
  }

  /**
   * Object metadata — size, content type, etag, last-modified — without
   * downloading it (S3 `HeadObject`, Azure `getProperties`, GCS `getMetadata`).
   *
   * Drivers without the capability throw {@link StatUnsupportedError}; a
   * missing object throws {@link StorageFileNotFoundError}, as `get` does.
   */
  async stat(path: string): Promise<StorageStat> {
    if (!this.driver.stat) throw new StatUnsupportedError(this.driver.name)
    return this.driver.stat(this.path(path))
  }

  async exists(path: string): Promise<boolean> {
    return this.driver.exists(this.path(path))
  }

  async delete(path: string): Promise<boolean> {
    return this.driver.delete(this.path(path))
  }

  /**
   * Keys under `prefix`, recursive and sorted — RELATIVE to this disk's scope,
   * exactly as `put`/`get`/`delete` take them: a key from `list()` goes back
   * into `get()` as-is. (Before 5.0 a tenant-scoped disk returned
   * `tenants/<id>/…`, which `get()` then prefixed a second time.)
   *
   * The prefix is a directory on every driver: `list('a')` is `list('a/')`,
   * never `ab/…` — object stores match prefixes as plain strings, so without
   * this `list('tenants/acme')` on a central S3 disk also listed `acme2`.
   */
  async list(prefix = ''): Promise<string[]> {
    assertValidKey(prefix, 'prefix')
    const root = this.scopePrefix()
    const directory = prefix === '' || prefix.endsWith('/') ? prefix : `${prefix}/`
    const keys = await this.driver.list(root + prefix)
    return keys
      .filter((key) => key.startsWith(root + directory))
      .map((key) => key.slice(root.length))
      .sort()
  }

  /**
   * Pre-signed URL: `disk.temporaryUrl('report.pdf', '15m')`.
   *
   * Served as `Content-Disposition: attachment` by default (fail-closed
   * against uploaded HTML/SVG rendering on the storage origin); pass
   * `{ disposition: 'inline' }` when top-level rendering is deliberate.
   * Embedded uses (<img> etc.) render regardless of disposition.
   */
  async temporaryUrl(path: string, expiresIn: DurationInput, options: TemporaryUrlOptions = {}): Promise<string> {
    if (!this.driver.temporaryUrl) throw new TemporaryUrlUnsupportedError(this.driver.name)
    const ttl = parseDuration(expiresIn)
    // Capped here, for every driver: a signed URL is a bearer credential that
    // outlives the holder's membership and role, so it must not be long-lived.
    if (!(ttl > 0) || ttl > this.maxTemporaryUrlTtl) throw new TemporaryUrlTtlTooLongError(ttl, this.maxTemporaryUrlTtl)
    if (options.endpoint !== undefined) assertSigningEndpoint(options.endpoint)
    return this.driver.temporaryUrl(this.path(path), ttl, {
      disposition: options.disposition ?? 'attachment',
      ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
    })
  }

  /**
   * Pre-signed direct upload: the browser PUTs the file straight to the
   * bucket, never through the app server.
   *
   * ```ts
   * const upload = await disk.temporaryUploadUrl(`avatars/${randomUUID()}.png`, {
   *   expiresIn: '5m', contentType: 'image/png', contentLength: 48_213,
   * })
   * // client: fetch(upload.url, { method: upload.method, headers: upload.headers, body: file })
   * ```
   *
   * Same safety rules as {@link temporaryUrl}: the key is validated and
   * tenant-prefixed (fail-closed without a tenant), and the lifetime is capped
   * by `maxTemporaryUploadUrlTtl` (default 1 hour). `contentType` is required
   * and signed; `contentLength`/`checksumSha256` are signed where the backend
   * can. Generate the key server-side — never accept it from the client.
   */
  async temporaryUploadUrl(path: string, options: TemporaryUploadUrlOptions): Promise<TemporaryUploadUrl> {
    if (!this.driver.temporaryUploadUrl) throw new TemporaryUploadUrlUnsupportedError(this.driver.name)
    const ttl = parseDuration(options.expiresIn)
    if (!(ttl > 0) || ttl > this.maxTemporaryUploadUrlTtl) {
      throw new TemporaryUrlTtlTooLongError(ttl, this.maxTemporaryUploadUrlTtl)
    }
    const driverOptions = validateUploadUrlOptions(options)
    const key = this.path(path)
    const upload = await this.driver.temporaryUploadUrl(key, ttl, driverOptions)
    return { ...upload, key }
  }

  private path(path: string): string {
    // Validate the caller key BEFORE scoping, so it can never `..` its way out
    // of the tenant prefix and every driver — not just the local one, which
    // guards only the disk root — gets the same key guarantee (L-3).
    assertValidKey(path)
    return this.scopePrefix() + path
  }

  /** What this disk puts in front of every key: `'<scope>/'`, or `''` at the root. */
  private scopePrefix(): string {
    if (this.scope === null) return '' // deliberately central disk
    const scope = this.scope()
    if (!scope) {
      // Fail closed in a multi-tenant app: without a tenant the key would be
      // resolved against the bucket root, where `tenants/<victim>/…` is
      // reachable by name and `list('tenants')` enumerates every tenant.
      if (this.missingScopeMode() === 'error') throw new StorageTenantRequiredError(this.name)
      return ''
    }
    assertValidScope(scope)
    return `${scope}/`
  }

  /**
   * An explicit `onMissingScope` wins. Otherwise every scoped disk fails
   * closed — except a default-scope disk whose host told it tenancy is NOT
   * registered (`storagePlugin` in a single-tenant app), which uses the root.
   * A custom scope that resolves nothing, or a hand-built disk that cannot
   * know whether tenancy exists, never falls back to the root on its own.
   */
  private missingScopeMode(): 'root' | 'error' {
    if (this.onMissingScope !== undefined) return this.onMissingScope
    if (this.scope !== defaultScope || this.tenancyActive === undefined) return 'error'
    return this.tenancyActive() ? 'error' : 'root'
  }
}

export class Storage {
  private readonly disks = new Map<string, Disk>()

  constructor(private readonly defaultDisk?: string) {}

  add(disk: Disk): this {
    this.disks.set(disk.name, disk)
    return this
  }

  disk(name?: string): Disk {
    const diskName = name ?? this.defaultDisk ?? this.disks.keys().next().value
    const disk = diskName === undefined ? undefined : this.disks.get(diskName)
    if (!disk) throw new UnknownDiskError(String(diskName ?? '(none configured)'))
    return disk
  }
}

export const STORAGE = createToken<Storage>('storage')

export type DiskConfig =
  | ({ driver: 'local'; root: string } & DiskOptions)
  /**
   * A driver instance — every backend but `local` arrives this way:
   * `@basaltkit/storage-s3`, `-azure`, `-gcs`, or one you wrote.
   *
   * S3 used to have a `{ driver: 's3' }` shorthand here, which is why this
   * package depended on the AWS SDK and shipped 4.4 MB to consumers who never
   * touched S3. Use `s3Disk({ bucket })` from `@basaltkit/storage-s3` instead.
   */
  | ({ driver: StorageDriver } & DiskOptions)

export interface StoragePluginOptions {
  disks: Record<string, DiskConfig>
  /** Disk returned by `storage.disk()` with no argument. */
  default?: string
  /**
   * Image engine shared by every disk's `.image(...)` pipeline. Pass a
   * `SharpImageProcessor` from `@basaltkit/image-sharp` (native `sharp`) — kept
   * out of the core so apps that never process images carry no native dep.
   */
  imageProcessor?: ImageProcessor
}

export function storagePlugin(options: StoragePluginOptions) {
  const drivers: StorageDriver[] = []
  return definePlugin({
    name: 'basalt:storage',
    register({ container }) {
      container.singleton(STORAGE, () => {
        const storage = new Storage(options.default)
        // Fail closed by default in multi-tenant apps: when @basaltkit/tenancy
        // is registered (its 'tenancy:active' metadata marker), a disk on the
        // default tenant scope refuses to run without a tenant instead of
        // falling back to the bucket root. Same rule as @basaltkit/cache. A
        // custom `scope` always fails closed; `scope: null` or an explicit
        // `onMissingScope` wins.
        // Read lazily (per operation), so the marker is seen even when this
        // singleton is resolved before tenancyPlugin has registered.
        const tenancyActive = () => ensureMetadata(container).get('tenancy:active').length > 0
        for (const [name, config] of Object.entries(options.disks)) {
          // `local` is the only string left: it needs no client library, just
          // `fs`. Everything else arrives as an instance from its own package.
          const driver: StorageDriver =
            typeof config.driver === 'string'
              ? new LocalStorageDriver({ root: config.root })
              : config.driver
          drivers.push(driver)
          storage.add(
            new Disk(name, driver, {
              ...(config.scope !== undefined ? { scope: config.scope } : {}),
              ...(config.onMissingScope !== undefined ? { onMissingScope: config.onMissingScope } : {}),
              ...(config.maxTemporaryUrlTtl !== undefined ? { maxTemporaryUrlTtl: config.maxTemporaryUrlTtl } : {}),
              ...(config.maxTemporaryUploadUrlTtl !== undefined
                ? { maxTemporaryUploadUrlTtl: config.maxTemporaryUploadUrlTtl }
                : {}),
              ...(options.imageProcessor ? { imageProcessor: options.imageProcessor } : {}),
              ...(config.publicUrl !== undefined ? { publicUrl: config.publicUrl } : {}),
            }, tenancyActive),
          )
        }
        return storage
      })
    },
    async shutdown() {
      await Promise.all(drivers.map((driver) => driver.disconnect()))
    },
  })
}
