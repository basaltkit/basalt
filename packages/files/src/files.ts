import { createHash, randomUUID } from 'node:crypto'
import { Transform, type Readable } from 'node:stream'
import { BasaltError, runWithContext, tryCtx, type DurationInput, type HookBus } from '@basaltkit/core'
import { StorageContentLengthInvalidError, StorageContentLengthMismatchError, type Disk } from '@basaltkit/storage'
import { scanFile, type FileScanner } from './scan.js'
import {
  MemoryFileStore,
  type FileMetadata,
  type FilePatch,
  type FileRecord,
  type FileStore,
} from './store.js'
import {
  SNIFF_WINDOW,
  isCompatibleType,
  isSignatureType,
  normalizeContentType,
  sniffContentType,
  isUndecidedZipDocument,
  type ContentSniffer,
} from './sniff.js'

/** Default upload cap (25 MiB) applied when `validate.maxSize` is not set. */
export const DEFAULT_MAX_FILE_SIZE = 25 * 1024 * 1024

export class FileTooLargeError extends BasaltError {
  readonly status = 413
  constructor(size: number, max: number) {
    super('FILE_TOO_LARGE', `File is ${size} bytes; the limit is ${max}.`)
  }
}

export class FileTypeNotAllowedError extends BasaltError {
  readonly status = 415
  constructor(contentType: string) {
    super('FILE_TYPE_NOT_ALLOWED', `Content type "${contentType}" is not allowed.`)
  }
}

/**
 * The bytes are not what the client declared: an HTML page sent as
 * `application/pdf`, an executable sent as `image/jpeg`. Raised only with
 * `validate.sniff` on.
 */
export class FileTypeMismatchError extends BasaltError {
  readonly status = 415
  constructor(
    readonly declared: string,
    readonly detected: string | null,
  ) {
    super(
      'FILE_TYPE_MISMATCH',
      detected === null
        ? `Declared content type "${declared}" does not match the file's content.`
        : `Declared content type "${declared}" does not match the file's content ("${detected}").`,
    )
  }
}

/**
 * `requireScan` is on and no scan has reported this file clean yet. Retry once
 * the scanner has run (`markScanned`).
 */
export class FileNotScannedError extends BasaltError {
  readonly status = 423
  constructor() {
    super('FILE_NOT_SCANNED', 'File is quarantined until it has been scanned.')
  }
}

/** `requireScan` is on and the last scan reported this file as not clean. It is never served. */
export class FileInfectedError extends BasaltError {
  readonly status = 403
  constructor() {
    super('FILE_INFECTED', 'File failed its scan and cannot be served.')
  }
}

/** An upload with `scan: 'reject'` was reported not clean by the scanner. Nothing was kept. */
export class FileRejectedInfectedError extends BasaltError {
  readonly status = 422
  constructor() {
    super('FILE_INFECTED', 'The file failed its scan and was not stored.')
  }
}

/** An upload with `scan: 'reject'` could not be scanned (scanner down, timeout). Nothing was kept; retry later. */
export class FileScanUnavailableError extends BasaltError {
  readonly status = 503
  constructor() {
    super('FILE_SCAN_UNAVAILABLE', 'The file could not be scanned and was not stored. Try again later.')
  }
}

/** The tenant's storage allowance is exhausted. */
export class StorageQuotaExceededError extends BasaltError {
  readonly status = 402
  constructor() {
    super('FILE_QUOTA_EXCEEDED', 'Storage quota exceeded for this tenant.')
  }
}

/**
 * The bytes read back do not hash to the checksum recorded at upload: the
 * stored object was altered or corrupted. Never served as if it were the file.
 */
export class FileIntegrityError extends BasaltError {
  readonly status = 500
  constructor(
    readonly fileId: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super('FILE_INTEGRITY_FAILED', 'The stored file does not match its checksum.')
  }
}

/** What {@link Files.verify} found. `unverifiable`: the record has no SHA-256 to compare (an import from elsewhere). */
export interface FileVerification {
  status: 'ok' | 'mismatch' | 'unverifiable'
  expected: string
  actual?: string
}

const SHA256_HEX = /^[0-9a-f]{64}$/

export class FileNotFoundError extends BasaltError {
  readonly status = 404
  constructor() {
    super('FILE_NOT_FOUND', 'File not found.')
  }
}

export class FileTenantRequiredError extends BasaltError {
  readonly status = 400
  constructor() {
    super('FILE_TENANT_REQUIRED', 'A tenant is required — pass tenantId or run inside a tenant context.')
  }
}

/**
 * An explicit `tenantId` named a different tenant than the one the call runs
 * in. The context tenant is authoritative; an argument may narrow to it, never
 * widen past it.
 */
export class FileTenantMismatchError extends BasaltError {
  readonly status = 403
  constructor() {
    super('FILE_TENANT_MISMATCH', 'The tenantId does not match the current tenant.')
  }
}

/**
 * A tenant id equal to {@link SINGLE_TENANT_SCOPE}. That string is the store
 * key of a single-tenant app's files, so a tenant carrying it would read and
 * delete them. The default tenancy grammar can never produce it; a custom one
 * that does must pick another id.
 */
export class FileTenantReservedError extends BasaltError {
  readonly status = 400
  constructor() {
    super('FILE_TENANT_RESERVED', `"${SINGLE_TENANT_SCOPE}" is reserved for single-tenant files and cannot be a tenant id.`)
  }
}

export interface FileValidation {
  /** Max size in bytes. */
  maxSize?: number
  /** Allowed content types; supports `image/*` wildcards. */
  allowedTypes?: string[]
  /**
   * Check the real type of the bytes instead of trusting the declared one.
   *
   * `true` uses the built-in signature sniffer ({@link sniffContentType}); a
   * function is your own detector (it receives the file's first 64 KiB and
   * returns a MIME type, or `null` for "unknown"). With sniffing on, an upload
   * whose content contradicts its declared type is rejected with
   * {@link FileTypeMismatchError}, `allowedTypes` is checked against the
   * detected type, the record's `contentType` is the detected type, and the
   * declared one is kept in `metadata.declaredType`. Off by default —
   * consider enabling it whenever users upload files other users will open.
   */
  sniff?: boolean | ContentSniffer
}

/**
 * What {@link Files.upload} accepts: the whole file in memory, or a stream of
 * its bytes — a Node `Readable`, any `AsyncIterable<Uint8Array>`, or a web
 * `ReadableStream`. A stream is size-checked, hashed and sniffed as it arrives,
 * and abandoned the moment it passes `validate.maxSize`.
 */
export type UploadContent = Uint8Array | AsyncIterable<Uint8Array | string> | ReadableStream<Uint8Array>

export interface FilesOptions {
  disk: Disk
  store?: FileStore
  hooks?: HookBus
  validate?: FileValidation
  /** Max total bytes per tenant (a built-in quota). */
  maxTotalBytes?: number
  /** Custom quota check — throw to reject (e.g. wire @basaltkit/subscriptions). */
  checkQuota?: (tenantId: string, size: number) => Promise<void> | void
  /**
   * Quarantine until scanned: `download()` and `temporaryUrl()` throw
   * {@link FileNotScannedError} (423) until `markScanned` reports the file
   * clean, and {@link FileInfectedError} (403) once it reports it not clean.
   * Default `false` — scan results are recorded but do not gate access.
   *
   * `{ since }` turns the gate on for files uploaded from that moment (a `Date`
   * or epoch ms): files stored before the antivirus was switched on are served
   * unscanned — unless a later scan reported them not clean — while a job
   * scans the backlog with `scanFile()`.
   *
   * `{ since: 'scanner' }` needs no date: every upload made while a `scanner`
   * is configured is marked (`metadata.scan: { pending: true }` until its
   * verdict) and gated; a file stored before there was a scanner carries no
   * mark and is served until a scan says otherwise.
   */
  requireScan?: boolean | { since: Date | number | 'scanner' }
  /**
   * Hash every download and compare it with the SHA-256 recorded at upload.
   * A mismatch throws {@link FileIntegrityError} (buffered `download`) or
   * errors the stream at its end (`downloadStream` — the client sees a broken
   * transfer, never a silently wrong file), and emits `file:integrity-failed`.
   * Per call: `download(id, tenant, { verify })`. Default `false`.
   */
  verifyDownloads?: boolean
  /**
   * Scans every upload before `upload()` returns (e.g. `clamavScanner()`), and
   * records the verdict with `markScanned` — the record `upload()` returns
   * carries it. What a verdict or a scanner failure does is the upload's
   * {@link UploadInput.scan}; by default the file is kept either way (and,
   * under `requireScan`, served only once clean).
   */
  scanner?: FileScanner
  /**
   * Default-mode uploads the `scanner` could not judge: `'keep'` (default —
   * stored, unscanned) or `'delete'` (removed; `file:scan-failed` reports
   * `deleted: true`).
   */
  scanFailure?: 'keep' | 'delete'
  now?: () => number
}

export interface UploadInput {
  name: string
  contentType: string
  tenantId?: string
  uploadedBy?: string
  metadata?: FileMetadata
  /**
   * Exact body size in bytes when the client declared one (an HTTP
   * `Content-Length`). Passing it lets the upload stream straight into
   * backends that want a known length (S3 `PutObject`).
   *
   * A declaration, and held to it: a value that is not a non-negative safe
   * integer is refused before the body is read (400
   * `STORAGE_CONTENT_LENGTH_INVALID`), one past `validate.maxSize` is refused
   * with {@link FileTooLargeError} (413), and a body that carries a different
   * number of bytes fails with 400 `STORAGE_CONTENT_LENGTH_MISMATCH` — leaving
   * neither a record nor an object. The record's `size` is always the measured
   * one.
   */
  contentLength?: number
  /**
   * What the `scanner` does with this upload:
   *
   * - default — scanned, the verdict recorded; the upload succeeds whatever it
   *   says (an infected file is kept, and never served under `requireScan`);
   * - `'reject'` — scanned before `upload()` returns: not clean throws
   *   {@link FileRejectedInfectedError} (422), a scanner failure throws
   *   {@link FileScanUnavailableError} (503), and either way nothing is kept.
   *   Needs a `scanner`;
   * - `'skip'` — not scanned: for bytes the server produced itself (a sealed
   *   PDF, a generated report). Recorded as clean with
   *   `scan.detail: 'skipped'`, so `requireScan` serves it — never pass it
   *   for bytes a client sent.
   */
  scan?: 'reject' | 'skip'
}

/**
 * The tenant a file call is scoped to, or `undefined` when the app has no
 * tenancy.
 *
 * With `@basaltkit/tenancy` registered an unresolvable tenant is an error: an
 * unscoped read or write would cross tenants. Without it there is no tenant
 * dimension and nothing to cross.
 */
function isClean(record: FileRecord): boolean {
  const scan = record.metadata?.['scan']
  return scan !== null && typeof scan === 'object' && !Array.isArray(scan) && scan['clean'] === true
}

export function resolveFileTenant(explicit: string | undefined, tenancyActive: boolean): string | undefined {
  // The context tenant wins: an explicit value is only honoured when it agrees
  // with it, or when there is no context tenant at all (jobs, CLI, scripts).
  // Letting the argument override the context let a caller that forwards
  // client input (`?tenantId=`) read and write another tenant's files.
  const ambient = (tryCtx()?.['tenant'] as { id?: string } | undefined)?.id
  if (ambient) {
    if (explicit !== undefined && explicit !== ambient) throw new FileTenantMismatchError()
    return assertNotReserved(ambient)
  }
  if (explicit) return assertNotReserved(explicit)
  if (tenancyActive) throw new FileTenantRequiredError()
  return undefined
}

function assertNotReserved(tenantId: string): string {
  if (tenantId === SINGLE_TENANT_SCOPE) throw new FileTenantReservedError()
  return tenantId
}

/**
 * The store key for a file call: the resolved tenant, or
 * {@link SINGLE_TENANT_SCOPE}.
 *
 * Exported so that anything storing rows alongside files — `FileVersions`, an
 * application's own table — keys them identically. Two implementations of this
 * rule is one implementation too many: the first divergence wrote versions
 * under the context tenant and read them back under `'default'`, which answers
 * "no such document" about a document that exists.
 */
export function fileScope(explicit: string | undefined, tenancyActive: boolean): string {
  return resolveFileTenant(explicit, tenancyActive) ?? SINGLE_TENANT_SCOPE
}

/** An upload that passed validation: its bytes, their SHA-256, and the type to store it as. */
interface Accepted {
  content: Buffer
  checksum: string
  contentType: string
}

const isWebStream = (value: unknown): value is ReadableStream<Uint8Array> =>
  typeof (value as { getReader?: unknown }).getReader === 'function'

/** A web `ReadableStream` as an async iterable whose early exit cancels the stream. */
async function* readWebStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader()
  let finished = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        finished = true
        return
      }
      yield value
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

const toAsyncIterable = (source: Exclude<UploadContent, Uint8Array>): AsyncIterable<Uint8Array | string> =>
  isWebStream(source) ? readWebStream(source) : source

const asBuffer = (piece: Uint8Array | string): Buffer =>
  typeof piece === 'string' ? Buffer.from(piece) : Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength)

const matchesType = (contentType: string, allowed: string[]): boolean =>
  allowed.some((a) => a === contentType || (a.endsWith('/*') && contentType.startsWith(a.slice(0, -1))))

const storagePath = (id: string): string => `files/${id}`

/**
 * Store key every record is filed under when the app has no tenancy at all.
 * The {@link FileStore} contract is tenant-keyed, so a single-tenant app still
 * needs one stable key — it just shouldn't have to invent it.
 *
 * A sentinel no tenant id can equal: `@` is outside `@basaltkit/tenancy`'s
 * grammar, and a context or explicit tenant carrying it is refused with
 * {@link FileTenantReservedError}. It used to be `'default'` — a perfectly
 * valid tenant id, so a tenant named `default` read (and orphaned, on delete)
 * the single-tenant files. Rows written under `'default'` by a single-tenant
 * app must be re-keyed once (see the changelog for the migration).
 */
export const SINGLE_TENANT_SCOPE = '@single'

/**
 * Upload pipeline over a storage {@link Disk}: validates size/type, enforces a
 * per-tenant quota, writes the bytes, records metadata, and emits hooks. Every
 * operation is tenant-scoped; storage access runs in the resolved tenant's
 * context so files are isolated whether called from a request or a job.
 */
export class Files {
  private readonly disk: Disk
  private readonly store: FileStore
  private readonly hooks: HookBus | undefined
  private readonly validation: FileValidation
  private readonly maxTotalBytes: number | undefined
  private readonly checkQuota: FilesOptions['checkQuota']
  private readonly requireScan: boolean
  /** Files created before this (epoch ms) are served without a clean scan. */
  private readonly requireScanSince: number | undefined
  /** `requireScan: { since: 'scanner' }`: only uploads marked by a scanner are gated. */
  private readonly requireScanMarked: boolean
  private readonly verifyDownloads: boolean
  private readonly scanner: FileScanner | undefined
  private readonly scanFailure: 'keep' | 'delete'
  private readonly now: () => number
  /** Per-scope tail of the upload chain — see {@link Files.serialized}. */
  private readonly quotaQueues = new Map<string, Promise<unknown>>()

  constructor(
    options: FilesOptions,
    /**
     * Whether the host app registered `@basaltkit/tenancy`. `filesPlugin` wires
     * this to the container's `'tenancy:active'` metadata marker — a signal,
     * not an import, so this generic package never depends on the opt-in SaaS
     * layer. Defaults to `false` (single-tenant).
     */
    private readonly tenancyActive: () => boolean = () => false,
  ) {
    this.disk = options.disk
    this.store = options.store ?? new MemoryFileStore()
    this.hooks = options.hooks
    // Secure by default (review 2026-08-b, S-3): uploads are capped even when
    // the app configures nothing. Raise (or set Infinity) via validate.maxSize.
    this.validation = { maxSize: DEFAULT_MAX_FILE_SIZE, ...options.validate }
    this.maxTotalBytes = options.maxTotalBytes
    this.checkQuota = options.checkQuota
    const rs = options.requireScan
    this.requireScan = rs === true || (typeof rs === 'object' && rs !== null)
    this.requireScanMarked = typeof rs === 'object' && rs !== null && rs.since === 'scanner'
    if (this.requireScanMarked && !options.scanner) throw new TypeError("Files: requireScan: { since: 'scanner' } needs a scanner")
    this.requireScanSince =
      typeof rs === 'object' && rs !== null && rs.since !== 'scanner' ? (rs.since instanceof Date ? rs.since.getTime() : rs.since) : undefined
    if (this.requireScanSince !== undefined && !Number.isFinite(this.requireScanSince)) {
      throw new TypeError('Files: requireScan.since must be a valid date')
    }
    this.verifyDownloads = options.verifyDownloads === true
    this.scanner = options.scanner
    this.scanFailure = options.scanFailure === 'delete' ? 'delete' : 'keep'
    this.now = options.now ?? Date.now
  }

  /**
   * Validates, enforces the quota, stores and records one file.
   *
   * `content` is a buffer or a stream ({@link UploadContent}). A stream is read
   * once: its size is enforced while it arrives (the source is cancelled past
   * `validate.maxSize`), its SHA-256 computed on the fly and — with
   * `validate.sniff` — its type checked on the first 64 KiB.
   *
   * On a disk whose driver implements `putStream` (BK-019) the bytes go
   * straight to the backend: this class holds only the sniff window (64 KiB),
   * and the driver only what its upload protocol needs (one S3 multipart part
   * per slot, the Azure SDK's block buffers) — never up to `maxSize`.
   * Otherwise — a driver with no streaming capability, an unbounded
   * `validate.maxSize` with no declared `contentLength`, or a custom
   * `checkQuota`, which needs the size before the write — the accepted bytes
   * are buffered (at most `maxSize` of them) and written with `disk.put`.
   */
  async upload(content: UploadContent, input: UploadInput): Promise<FileRecord> {
    if (input.scan !== undefined && input.scan !== 'reject' && input.scan !== 'skip') {
      throw new TypeError(`Files: scan must be 'reject' or 'skip', got ${String(input.scan)}`)
    }
    if (input.scan === 'reject' && !this.scanner) throw new TypeError("Files: scan: 'reject' needs a scanner (filesPlugin({ scanner }))")
    // Marked as awaiting its verdict: what `requireScan: { since: 'scanner' }` gates on.
    if (this.scanner && input.scan !== 'skip') input = { ...input, metadata: { ...(input.metadata ?? {}), scan: { pending: true } } }
    const tenantId = this.tenant(input.tenantId)
    const scope = tenantId ?? SINGLE_TENANT_SCOPE
    const declared = input.contentLength
    // A declared length is judged before the body is touched. The streaming
    // path then has the Disk verify it byte for byte; the buffered path
    // compares it with what it measured.
    if (declared !== undefined) {
      if (!(Number.isSafeInteger(declared) && declared >= 0)) throw new StorageContentLengthInvalidError(declared)
      this.checkSize(declared)
    }
    if (!(content instanceof Uint8Array) && this.canStream(input)) {
      return this.uploadStreaming(content, input, tenantId, scope)
    }
    const accepted = content instanceof Uint8Array ? this.acceptBuffer(content, input) : await this.acceptStream(content, input)
    const size = accepted.content.length
    if (declared !== undefined && size !== declared) throw new StorageContentLengthMismatchError(declared, size, size < declared)

    const quotaEnforced = this.maxTotalBytes !== undefined || this.checkQuota !== undefined
    const store = async (): Promise<FileRecord> => {
      await this.enforceQuota(scope, size)
      const record = await this.write(accepted, input, tenantId, scope)
      // Re-checked after the insert: the in-process queue cannot see uploads
      // handled by another instance against the same store. An overrun found
      // here is rolled back rather than kept.
      if (this.maxTotalBytes !== undefined && (await this.store.totalSize(scope)) > this.maxTotalBytes) {
        await this.store.delete(scope, record.id)
        await this.inTenant(tenantId, () => this.disk.delete(record.path))
        throw new StorageQuotaExceededError()
      }
      return record
    }

    const record = quotaEnforced ? await this.serialized(scope, store) : await store()
    return this.afterWrite(record, input, tenantId)
  }

  /**
   * Whether this upload can go straight to the backend.
   *
   * A custom `checkQuota` cannot: it is asked to approve a size, and a stream
   * has none until it has been read. The built-in `maxTotalBytes` quota can —
   * the remaining allowance becomes one more mid-stream limit. An unbounded
   * `maxSize` with no declared `contentLength` also cannot, because a backend
   * that needs a length (S3) would have nothing to bound the upload with.
   */
  private canStream(input: UploadInput): boolean {
    if (this.checkQuota !== undefined || !this.disk.supports('putStream')) return false
    const max = this.validation.maxSize
    return input.contentLength !== undefined || (max !== undefined && Number.isFinite(max))
  }

  /**
   * Streams an upload to the disk: the bytes are size-checked, hashed and
   * sniffed as they pass through, and never collected into one buffer.
   *
   * A failure mid-stream (over the size limit, over the quota, a type the
   * bytes contradict, a backend error) deletes whatever reached the disk, so a
   * rejected upload leaves neither a record nor a half-written object.
   */
  private async uploadStreaming(
    content: Exclude<UploadContent, Uint8Array>,
    input: UploadInput,
    tenantId: string | undefined,
    scope: string,
  ): Promise<FileRecord> {
    const store = async (): Promise<FileRecord> => {
      // The built-in quota becomes a second mid-stream limit: what is left of
      // the tenant's allowance right now.
      const remaining =
        this.maxTotalBytes === undefined ? undefined : this.maxTotalBytes - (await this.store.totalSize(scope))
      if (remaining !== undefined && remaining <= 0) throw new StorageQuotaExceededError()
      const record = await this.writeStreamed(content, input, tenantId, scope, remaining)
      // Re-checked after the insert, exactly as the buffered path does: the
      // in-process queue cannot see uploads handled by another instance.
      if (this.maxTotalBytes !== undefined && (await this.store.totalSize(scope)) > this.maxTotalBytes) {
        await this.store.delete(scope, record.id)
        await this.inTenant(tenantId, () => this.disk.delete(record.path))
        throw new StorageQuotaExceededError()
      }
      return record
    }

    const record = this.maxTotalBytes !== undefined ? await this.serialized(scope, store) : await store()
    return this.afterWrite(record, input, tenantId)
  }

  private async writeStreamed(
    content: Exclude<UploadContent, Uint8Array>,
    input: UploadInput,
    tenantId: string | undefined,
    scope: string,
    quotaRemaining: number | undefined,
  ): Promise<FileRecord> {
    const iterator = toAsyncIterable(content)[Symbol.asyncIterator]()
    const { contentType, head } = await this.sniffHead(iterator, input)
    const hash = createHash('sha256')
    const measured = { size: 0 }
    const maxSize = this.validation.maxSize
    const admit = (chunk: Buffer): void => {
      measured.size += chunk.length
      if (maxSize !== undefined && measured.size > maxSize) throw new FileTooLargeError(measured.size, maxSize)
      if (quotaRemaining !== undefined && measured.size > quotaRemaining) throw new StorageQuotaExceededError()
      hash.update(chunk)
    }
    async function* body(): AsyncGenerator<Uint8Array> {
      let drained = false
      try {
        for (const chunk of head) {
          admit(chunk)
          yield chunk
        }
        for (;;) {
          const next = await iterator.next()
          if (next.done) break
          const chunk = asBuffer(next.value)
          admit(chunk)
          yield chunk
        }
        drained = true
      } finally {
        // Anything but a clean end — the limits above, a backend error, the
        // consumer giving up — returns the source so it is destroyed/cancelled.
        if (!drained) await iterator.return?.().catch(() => undefined)
      }
    }

    const id = randomUUID()
    const path = storagePath(id)
    try {
      await this.inTenant(tenantId, () =>
        this.disk.putStream(path, body(), {
          contentType,
          ...(input.contentLength !== undefined ? { contentLength: input.contentLength } : {}),
          // Lets a backend that needs a bound (S3 without a contentLength)
          // know how far it may go; the generator above still fails first.
          ...(maxSize !== undefined && Number.isFinite(maxSize) ? { maxBytes: maxSize } : {}),
        }),
      )
    } catch (error) {
      await this.inTenant(tenantId, () => this.disk.delete(path)).catch(() => undefined)
      throw error
    }

    const metadata: FileMetadata | undefined = this.validation.sniff
      ? { ...input.metadata, declaredType: input.contentType }
      : input.metadata
    const record: FileRecord = {
      id,
      tenantId: scope,
      name: input.name,
      contentType,
      size: measured.size,
      path,
      checksum: hash.digest('hex'),
      createdAt: this.now(),
      ...(input.uploadedBy !== undefined ? { uploadedBy: input.uploadedBy } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    }
    await this.createRecord(record, tenantId)
    return record
  }

  /**
   * Pulls only the sniff window (64 KiB) off the stream, decides the content
   * type from it, and hands the pulled chunks back so the body can be replayed
   * from its first byte. Refusing here closes the source without reading the
   * rest — nothing has been written yet.
   */
  private async sniffHead(
    iterator: AsyncIterator<Uint8Array | string>,
    input: UploadInput,
  ): Promise<{ contentType: string; head: Buffer[] }> {
    // Without sniffing the declared type is all there is: refuse it before
    // reading a single byte.
    if (!this.validation.sniff) return { contentType: this.resolveType(input.contentType, new Uint8Array()), head: [] }
    const head: Buffer[] = []
    let size = 0
    try {
      while (size < SNIFF_WINDOW) {
        const next = await iterator.next()
        if (next.done) break
        const chunk = asBuffer(next.value)
        head.push(chunk)
        size += chunk.length
        // The window is small, but an upload already past the cap is refused
        // here rather than after it has been handed to the backend.
        this.checkSize(size)
      }
      return { contentType: this.resolveType(input.contentType, Buffer.concat(head, size).subarray(0, SNIFF_WINDOW)), head }
    } catch (error) {
      await iterator.return?.().catch(() => undefined)
      throw error
    }
  }

  private async write(
    accepted: Accepted,
    input: UploadInput,
    tenantId: string | undefined,
    scope: string,
  ): Promise<FileRecord> {
    const id = randomUUID()
    const path = storagePath(id)
    const { content, checksum, contentType } = accepted
    await this.inTenant(tenantId, () => this.disk.put(path, content, { contentType }))

    // Sniffing on: the record carries what the bytes are, and remembers the
    // claim — set last so caller metadata cannot overwrite it.
    const metadata: FileMetadata | undefined = this.validation.sniff
      ? { ...input.metadata, declaredType: input.contentType }
      : input.metadata
    const record: FileRecord = {
      id,
      tenantId: scope,
      name: input.name,
      contentType,
      size: content.length,
      path,
      checksum,
      createdAt: this.now(),
      ...(input.uploadedBy !== undefined ? { uploadedBy: input.uploadedBy } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    }
    await this.createRecord(record, tenantId)
    return record
  }

  /**
   * Inserts the record of bytes that are already on the disk. When the insert
   * fails, the object is deleted (best effort) before the error propagates: a
   * failed upload leaves neither a record nor an object nobody can list, count
   * against the quota, or delete.
   */
  private async createRecord(record: FileRecord, tenantId: string | undefined): Promise<void> {
    try {
      await this.store.create(record)
    } catch (error) {
      await this.inTenant(tenantId, () => this.disk.delete(record.path)).catch(() => undefined)
      throw error
    }
  }

  /**
   * Runs quota-checked uploads of one scope one at a time.
   *
   * The quota is check-then-act: read the total, then write. Run concurrently,
   * every upload reads the same total and all of them pass, so twenty parallel
   * uploads could each fit a quota that only one of them fits.
   */
  private serialized<T>(scope: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.quotaQueues.get(scope) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const tail = run.catch(() => undefined)
    this.quotaQueues.set(scope, tail)
    void tail.then(() => {
      if (this.quotaQueues.get(scope) === tail) this.quotaQueues.delete(scope)
    })
    return run
  }

  async get(id: string, tenantId?: string): Promise<FileRecord | null> {
    return this.store.find(this.scope(tenantId), id)
  }

  async list(tenantId?: string): Promise<FileRecord[]> {
    return this.store.list(this.scope(tenantId))
  }

  /**
   * The file's bytes and record. With `requireScan`, throws while the file is
   * quarantined — except for `{ bypassQuarantine: true }`, which is for the
   * scanner itself (it must read the bytes it is about to judge). Never pass it
   * on a path that serves users.
   */
  async download(
    id: string,
    tenantId?: string,
    options: { bypassQuarantine?: boolean; verify?: boolean } = {},
  ): Promise<{ record: FileRecord; content: Buffer }> {
    const resolved = this.tenant(tenantId)
    const record = await this.store.find(resolved ?? SINGLE_TENANT_SCOPE, id)
    if (!record) throw new FileNotFoundError()
    if (options.bypassQuarantine !== true) this.assertServable(record)
    const content = await this.inTenant(resolved, () => this.disk.get(record.path))
    if ((options.verify ?? this.verifyDownloads) && SHA256_HEX.test(record.checksum)) {
      const actual = createHash('sha256').update(content).digest('hex')
      if (actual !== record.checksum) throw await this.integrityFailed(record, actual)
    }
    return { record, content }
  }

  /**
   * Re-reads a stored file and compares it with its recorded SHA-256 — for a
   * periodic integrity sweep. Ignores quarantine (it only hashes), streams
   * when the disk can, and emits `file:integrity-failed` on a mismatch.
   */
  async verify(id: string, tenantId?: string): Promise<FileVerification> {
    const resolved = this.tenant(tenantId)
    const record = await this.store.find(resolved ?? SINGLE_TENANT_SCOPE, id)
    if (!record) throw new FileNotFoundError()
    if (!SHA256_HEX.test(record.checksum)) return { status: 'unverifiable', expected: record.checksum }
    const hash = createHash('sha256')
    if (this.canStreamDownloads()) {
      const source = await this.inTenant(resolved, () => this.disk.getStream(record.path))
      for await (const chunk of source) hash.update(chunk as Buffer)
    } else {
      hash.update(await this.inTenant(resolved, () => this.disk.get(record.path)))
    }
    const actual = hash.digest('hex')
    if (actual === record.checksum) return { status: 'ok', expected: record.checksum, actual }
    await this.integrityFailed(record, actual)
    return { status: 'mismatch', expected: record.checksum, actual }
  }

  private async integrityFailed(record: FileRecord, actual: string): Promise<FileIntegrityError> {
    await this.hooks?.emit('file:integrity-failed', { file: record, actual })
    return new FileIntegrityError(record.id, record.checksum, actual)
  }

  /**
   * Whether {@link downloadStream} works on this disk — i.e. its driver
   * implements `getStream` (local, S3, Azure, GCS do; a custom one may not).
   * Lets a caller take the streaming path where it exists and buffer where it
   * does not, instead of catching `STORAGE_GET_STREAM_UNSUPPORTED`.
   */
  canStreamDownloads(): boolean {
    return this.disk.supports('getStream')
  }

  /**
   * The file's record and a stream of its bytes — the same contract as
   * {@link download} (quarantine included), without holding the file in
   * memory. Requires a disk whose driver implements `getStream`; otherwise the
   * disk throws `STORAGE_GET_STREAM_UNSUPPORTED`.
   *
   * ```ts
   * const { record, stream } = await files.downloadStream(id)
   * reply.header('content-type', record.contentType)
   * await pipeline(stream, reply.raw)
   * ```
   *
   * The caller MUST consume the stream or `destroy()` it — an abandoned stream
   * holds a connection (S3, Azure, GCS) or a file descriptor (local) open.
   */
  async downloadStream(
    id: string,
    tenantId?: string,
    options: { bypassQuarantine?: boolean; verify?: boolean } = {},
  ): Promise<{ record: FileRecord; stream: Readable }> {
    const resolved = this.tenant(tenantId)
    const record = await this.store.find(resolved ?? SINGLE_TENANT_SCOPE, id)
    if (!record) throw new FileNotFoundError()
    if (options.bypassQuarantine !== true) this.assertServable(record)
    const source = await this.inTenant(resolved, () => this.disk.getStream(record.path))
    if (!(options.verify ?? this.verifyDownloads) || !SHA256_HEX.test(record.checksum)) return { record, stream: source }
    // Hash as the bytes pass; the last callback fails the stream on a
    // mismatch, so the transfer breaks instead of completing with a wrong file.
    const hash = createHash('sha256')
    const checked = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk)
        callback(null, chunk)
      },
      flush: (callback) => {
        const actual = hash.digest('hex')
        if (actual === record.checksum) return callback()
        this.integrityFailed(record, actual).then(callback, callback)
      },
    })
    source.on('error', (error) => checked.destroy(error))
    checked.on('close', () => {
      if (!source.destroyed) source.destroy()
    })
    return { record, stream: source.pipe(checked) }
  }

  /**
   * Signed download URL — served `Content-Disposition: attachment` by default
   * so an uploaded HTML/SVG file can never render top-level on the storage
   * origin; pass `{ disposition: 'inline' }` when in-browser rendering is
   * deliberate (embedded <img>/<video> uses render regardless).
   */
  async temporaryUrl(
    id: string,
    expiresIn: DurationInput,
    tenantId?: string,
    options: { disposition?: 'attachment' | 'inline' } = {},
  ): Promise<string> {
    const resolved = this.tenant(tenantId)
    const record = await this.store.find(resolved ?? SINGLE_TENANT_SCOPE, id)
    if (!record) throw new FileNotFoundError()
    this.assertServable(record)
    return this.inTenant(resolved, () => this.disk.temporaryUrl(record.path, expiresIn, options))
  }

  async delete(id: string, tenantId?: string): Promise<void> {
    const resolved = this.tenant(tenantId)
    const scope = resolved ?? SINGLE_TENANT_SCOPE
    const record = await this.store.find(scope, id)
    if (!record) return
    await this.inTenant(resolved, () => this.disk.delete(record.path))
    await this.store.delete(scope, id)
    await this.hooks?.emit('file:deleted', { tenantId: scope, id })
  }

  /**
   * After the bytes and the record are stored: the upload's scan, then
   * `file:uploaded` for what was kept. A rejected upload is removed without
   * `file:uploaded` or `file:deleted` — as far as listeners know, it never was.
   */
  private async afterWrite(record: FileRecord, input: UploadInput, tenantId: string | undefined): Promise<FileRecord> {
    if (input.scan === 'skip') {
      const marked = await this.markScanned(record.id, { clean: true, detail: 'skipped' }, tenantId)
      await this.hooks?.emit('file:uploaded', { file: marked })
      return marked
    }
    const scanner = this.scanner
    if (!scanner) {
      await this.hooks?.emit('file:uploaded', { file: record })
      return record
    }
    const discard = async () => {
      const scope = tenantId ?? SINGLE_TENANT_SCOPE
      await this.inTenant(tenantId, () => this.disk.delete(record.path))
      await this.store.delete(scope, record.id)
    }
    if (input.scan === 'reject') {
      let scanned: FileRecord
      try {
        scanned = await scanFile(this, scanner, record.id, tenantId)
      } catch (error) {
        await discard()
        await this.hooks?.emit('file:scan-failed', { file: record, error, deleted: true })
        throw new FileScanUnavailableError()
      }
      if (!isClean(scanned)) {
        await discard()
        throw new FileRejectedInfectedError()
      }
      await this.hooks?.emit('file:uploaded', { file: scanned })
      return scanned
    }
    // Default: announced first (as before the scan moved here), then judged.
    await this.hooks?.emit('file:uploaded', { file: record })
    try {
      return await scanFile(this, scanner, record.id, tenantId)
    } catch (error) {
      let deleted = false
      if (this.scanFailure === 'delete') {
        try {
          await this.delete(record.id, tenantId)
          deleted = true
        } catch {
          // Kept after all: still unscanned, still quarantined under requireScan.
        }
      }
      await this.hooks?.emit('file:scan-failed', { file: record, error, ...(deleted ? { deleted } : {}) })
      return record
    }
  }

  /** Records the result of an out-of-band scan (antivirus, moderation, …). */
  async markScanned(id: string, result: { clean: boolean; detail?: string }, tenantId?: string): Promise<FileRecord> {
    const resolved = this.scope(tenantId)
    const record = await this.store.find(resolved, id)
    if (!record) throw new FileNotFoundError()
    const patch: FilePatch = {
      scannedAt: this.now(),
      metadata: { ...record.metadata, scan: { ...result } },
    }
    const updated = (await this.store.update(resolved, id, patch)) ?? record
    await this.hooks?.emit('file:scanned', { file: updated })
    return updated
  }

  /** With `requireScan`, only a file whose last scan reported it clean is served. */
  private assertServable(record: FileRecord): void {
    if (!this.requireScan) return
    const scan = record.metadata?.['scan']
    const clean = scan !== null && typeof scan === 'object' && !Array.isArray(scan) ? scan['clean'] : undefined
    if (clean === false) throw new FileInfectedError()
    // Stored before the gate existed: served until a scan says otherwise.
    if (this.requireScanSince !== undefined && record.createdAt < this.requireScanSince) return
    // Stored before there was a scanner: no mark, served until a scan says otherwise.
    if (this.requireScanMarked && (scan === null || typeof scan !== 'object' || Array.isArray(scan))) return
    // Fail closed: a timestamp without a clean verdict is not a clean scan.
    if (record.scannedAt === undefined || record.scannedAt === null || clean !== true) throw new FileNotScannedError()
  }

  private checkSize(size: number): void {
    const max = this.validation.maxSize
    if (max !== undefined && size > max) throw new FileTooLargeError(size, max)
  }

  private checkAllowed(contentType: string): void {
    if (this.validation.allowedTypes && !matchesType(contentType, this.validation.allowedTypes)) {
      throw new FileTypeNotAllowedError(contentType)
    }
  }

  /**
   * The type the file is stored as. Without sniffing, the declared type
   * (allowlisted). With it, the type the bytes' `head` proves — a declared
   * type the content contradicts is refused, and the allowlist judges the
   * detected type, not the claim.
   */
  private resolveType(declared: string, head: Uint8Array): string {
    const sniff = this.validation.sniff
    if (!sniff) {
      this.checkAllowed(declared)
      return declared
    }
    const found = (sniff === true ? sniffContentType : sniff)(head)
    let effective: string
    if (found !== null) {
      const detected = normalizeContentType(found)
      if (sniff === true && detected === 'application/zip' && isUndecidedZipDocument(declared, head)) {
        // An office document whose parts lie past the sniff window.
        effective = normalizeContentType(declared)
      } else {
        if (!isCompatibleType(declared, detected)) throw new FileTypeMismatchError(declared, detected)
        effective = detected
      }
    } else {
      // The built-in sniffer knows these signatures: bytes it can't place are
      // not the PDF/PNG/… they claim to be (a renamed file, a truncated one).
      if (sniff === true && isSignatureType(declared)) throw new FileTypeMismatchError(declared, null)
      effective = declared
    }
    this.checkAllowed(effective)
    return effective
  }

  private acceptBuffer(content: Uint8Array, input: UploadInput): Accepted {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content.buffer, content.byteOffset, content.byteLength)
    this.checkSize(buffer.length)
    const contentType = this.resolveType(input.contentType, buffer.subarray(0, SNIFF_WINDOW))
    const checksum = createHash('sha256').update(buffer).digest('hex')
    return { content: buffer, checksum, contentType }
  }

  /**
   * Reads a stream once, enforcing `maxSize` as it arrives. Throwing out of the
   * `for await` returns the iterator, which destroys a Node `Readable` and
   * cancels a web `ReadableStream` — nothing past the limit is read, and
   * nothing has been written to the disk yet, so there is nothing to clean up.
   */
  private async acceptStream(source: Exclude<UploadContent, Uint8Array>, input: UploadInput): Promise<Accepted> {
    // Without sniffing the declared type is all there is: refuse it before
    // reading a single byte.
    let contentType: string | undefined = this.validation.sniff ? undefined : this.resolveType(input.contentType, new Uint8Array())
    const hash = createHash('sha256')
    const chunks: Buffer[] = []
    let size = 0
    for await (const piece of toAsyncIterable(source)) {
      const chunk = typeof piece === 'string' ? Buffer.from(piece) : Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength)
      size += chunk.length
      this.checkSize(size)
      hash.update(chunk)
      chunks.push(chunk)
      if (contentType === undefined && size >= SNIFF_WINDOW) {
        contentType = this.resolveType(input.contentType, Buffer.concat(chunks).subarray(0, SNIFF_WINDOW))
      }
    }
    const content = Buffer.concat(chunks, size)
    contentType ??= this.resolveType(input.contentType, content.subarray(0, SNIFF_WINDOW))
    return { content, checksum: hash.digest('hex'), contentType }
  }

  private async enforceQuota(tenantId: string, size: number): Promise<void> {
    if (this.maxTotalBytes !== undefined) {
      const total = await this.store.totalSize(tenantId)
      if (total + size > this.maxTotalBytes) throw new StorageQuotaExceededError()
    }
    await this.checkQuota?.(tenantId, size)
  }

  private tenant(explicit?: string): string | undefined {
    return resolveFileTenant(explicit, this.tenancyActive())
  }

  /** The {@link FileStore} key: the tenant, or {@link SINGLE_TENANT_SCOPE}. */
  private scope(explicit?: string): string {
    return fileScope(explicit, this.tenancyActive())
  }

  /**
   * Runs a storage op in the resolved tenant's context so the disk scopes
   * correctly. With no tenancy there is no tenant context to synthesize — the
   * disk keeps its own (unscoped) default, so paths match plain `@basaltkit/storage`.
   */
  private inTenant<T>(tenantId: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (tenantId === undefined) return fn()
    return runWithContext({ tenant: { id: tenantId } } as never, fn)
  }
}
