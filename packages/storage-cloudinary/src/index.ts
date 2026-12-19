import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { BasaltError } from '@basaltkit/core'
import {
  StorageFileNotFoundError,
  TemporaryUrlUnsupportedError,
  type PutOptions,
  type StorageDriver,
  type StorageStat,
  type TemporaryUrlOptions,
} from '@basaltkit/storage'

/**
 * Cloudinary as a `@basaltkit/storage` disk (BK-012), over Cloudinary's Upload
 * API (writes, deletes, private downloads) and Admin API (exists, stat, list),
 * with `fetch` and no SDK.
 *
 * - A storage key is a Cloudinary `public_id`, as given. The Disk layer puts
 *   the tenant scope in front of it (`tenants/acme/…`), which Cloudinary keeps
 *   as folders.
 * - `access: 'authenticated'` (the default) stores every asset as an
 *   authenticated asset: nothing is served without a signature, and
 *   `temporaryUrl()` hands out an expiring private download URL. `'public'`
 *   stores `upload` assets, served by anyone who has the URL — `disk.url()`
 *   works for those only.
 * - `resourceType: 'raw'` (the default) keeps the bytes and the key exactly as
 *   given, for any file. `'image'` / `'video'` let Cloudinary treat the asset
 *   as media (transformations, format conversion); see the README for how
 *   Cloudinary names media assets.
 *
 * Not offered, because Cloudinary has no equivalent the contract can promise:
 * `putStream` (chunked upload is a different protocol), `copy` (Cloudinary
 * renames, it does not copy) and `temporaryUploadUrl` (a direct upload is a
 * signed POST form, not a PUT URL). The Disk reports them through
 * `supports()`.
 */

export interface CloudinaryDriverOptions {
  /** The account's cloud name (Dashboard → Product environment). */
  cloudName: string
  apiKey: string
  /** Never sent: it only signs. */
  apiSecret: string
  /** @default 'authenticated' */
  access?: 'authenticated' | 'public'
  /** @default 'raw' */
  resourceType?: 'raw' | 'image' | 'video'
  /** The account's signature algorithm (Settings → Security). @default 'sha1' */
  signatureAlgorithm?: 'sha1' | 'sha256'
  /** Test seam. @default globalThis.fetch */
  fetch?: typeof fetch
  /** Test seam: seconds since the epoch. */
  now?: () => number
  /** @default 'https://api.cloudinary.com' */
  apiBase?: string
  /** @default 'https://res.cloudinary.com' */
  deliveryBase?: string
}

/** Cloudinary refused a request; the body's message, never the credentials. */
export class CloudinaryRequestError extends BasaltError {
  constructor(what: string, status: number, message: string) {
    super('STORAGE_CLOUDINARY_REQUEST_FAILED', `Cloudinary ${what} failed (HTTP ${status}): ${message.slice(0, 300)}`)
  }
}

const CLOUD_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i
/** Admin API pages are at most 500 entries. */
const PAGE = 500

/**
 * Cloudinary's request signature: every signed parameter but `file`,
 * `cloud_name`, `resource_type` and `api_key`, sorted by name, as
 * `name=value` joined by `&`, followed by the API secret, hashed.
 */
export function cloudinarySignature(params: Record<string, string>, apiSecret: string, algorithm: 'sha1' | 'sha256' = 'sha1'): string {
  const signed = Object.keys(params)
    .filter((key) => !['file', 'cloud_name', 'resource_type', 'api_key', 'signature'].includes(key) && params[key] !== '')
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&')
  return createHash(algorithm).update(signed + apiSecret).digest('hex')
}

export class CloudinaryStorageDriver implements StorageDriver {
  readonly name = 'cloudinary'
  /** Present for `access: 'public'` only: an authenticated asset has no public URL. */
  readonly url?: (path: string) => string
  private readonly options: Required<Pick<CloudinaryDriverOptions, 'access' | 'resourceType' | 'signatureAlgorithm' | 'apiBase' | 'deliveryBase'>> & CloudinaryDriverOptions
  private readonly fetch: typeof fetch
  private readonly now: () => number

  constructor(options: CloudinaryDriverOptions) {
    if (!CLOUD_NAME.test(options.cloudName)) throw new TypeError(`cloudinary: cloudName "${options.cloudName}" is not a cloud name`)
    if (!options.apiKey || !options.apiSecret) throw new TypeError('cloudinary: apiKey and apiSecret are required')
    this.options = {
      access: 'authenticated',
      resourceType: 'raw',
      signatureAlgorithm: 'sha1',
      apiBase: 'https://api.cloudinary.com',
      deliveryBase: 'https://res.cloudinary.com',
      ...options,
    }
    this.fetch = options.fetch ?? globalThis.fetch
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000))
    if (this.options.access === 'public') this.url = (path) => this.deliveryUrl(path)
  }

  private get type(): 'authenticated' | 'upload' {
    return this.options.access === 'public' ? 'upload' : 'authenticated'
  }

  private endpoint(action: string): string {
    return `${this.options.apiBase}/v1_1/${this.options.cloudName}/${this.options.resourceType}/${action}`
  }

  /** Signs `params` with a fresh timestamp, adding `api_key` and `signature`. */
  private sign(params: Record<string, string>): Record<string, string> {
    const withTime = { ...params, timestamp: String(this.now()) }
    return {
      ...withTime,
      api_key: this.options.apiKey,
      signature: cloudinarySignature(withTime, this.options.apiSecret, this.options.signatureAlgorithm),
      ...(this.options.signatureAlgorithm === 'sha256' ? { signature_algorithm: 'sha256' } : {}),
    }
  }

  private adminHeaders(): Record<string, string> {
    return { authorization: `Basic ${Buffer.from(`${this.options.apiKey}:${this.options.apiSecret}`).toString('base64')}` }
  }

  private async fail(what: string, response: Response): Promise<never> {
    let message = response.statusText
    try {
      const body = (await response.json()) as { error?: { message?: unknown } }
      if (typeof body.error?.message === 'string') message = body.error.message
    } catch {
      // not JSON: keep the status text
    }
    throw new CloudinaryRequestError(what, response.status, message)
  }

  async put(path: string, content: Buffer | string, options: PutOptions = {}): Promise<void> {
    const form = new FormData()
    // overwrite + invalidate: a put replaces the object and the CDN stops serving the old bytes.
    for (const [key, value] of Object.entries(this.sign({ public_id: path, type: this.type, overwrite: 'true', invalidate: 'true' }))) form.set(key, value)
    const bytes = typeof content === 'string' ? Buffer.from(content) : content
    form.set('file', new Blob([new Uint8Array(bytes)], options.contentType ? { type: options.contentType } : {}), path.split('/').pop() ?? 'file')
    const response = await this.fetch(this.endpoint('upload'), { method: 'POST', body: form })
    if (!response.ok) await this.fail('upload', response)
  }

  async get(path: string): Promise<Buffer> {
    const response = await this.download(path)
    return Buffer.from(await response.arrayBuffer())
  }

  async getStream(path: string): Promise<Readable> {
    const response = await this.download(path)
    if (!response.body) return Readable.from([])
    return Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)
  }

  private async download(path: string): Promise<Response> {
    const url = this.options.access === 'public' ? this.deliveryUrl(path) : this.privateDownloadUrl(path, 60, false)
    const response = await this.fetch(url)
    if (response.status === 404) throw new StorageFileNotFoundError(path)
    if (!response.ok) await this.fail('download', response)
    return response
  }

  async exists(path: string): Promise<boolean> {
    return (await this.resource(path)) !== undefined
  }

  async stat(path: string): Promise<StorageStat> {
    const found = await this.resource(path)
    if (!found) throw new StorageFileNotFoundError(path)
    return {
      size: typeof found.bytes === 'number' ? found.bytes : 0,
      ...(typeof found.etag === 'string' ? { etag: found.etag } : {}),
      ...(typeof found.created_at === 'string' ? { lastModified: new Date(found.created_at) } : {}),
    }
  }

  /** Admin API: the asset's details, or `undefined` for a 404. */
  private async resource(path: string): Promise<{ bytes?: unknown; etag?: unknown; created_at?: unknown } | undefined> {
    const url = `${this.options.apiBase}/v1_1/${this.options.cloudName}/resources/${this.options.resourceType}/${this.type}/${path.split('/').map(encodeURIComponent).join('/')}`
    const response = await this.fetch(url, { headers: this.adminHeaders() })
    if (response.status === 404) return undefined
    if (!response.ok) await this.fail('resource lookup', response)
    return (await response.json()) as { bytes?: unknown; etag?: unknown; created_at?: unknown }
  }

  async delete(path: string): Promise<boolean> {
    const body = new URLSearchParams(this.sign({ public_id: path, type: this.type, invalidate: 'true' }))
    const response = await this.fetch(this.endpoint('destroy'), { method: 'POST', body })
    if (!response.ok) await this.fail('destroy', response)
    const result = ((await response.json()) as { result?: unknown }).result
    return result === 'ok'
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = []
    let cursor: string | undefined
    do {
      const query = new URLSearchParams({ prefix, max_results: String(PAGE), ...(cursor ? { next_cursor: cursor } : {}) })
      const response = await this.fetch(`${this.options.apiBase}/v1_1/${this.options.cloudName}/resources/${this.options.resourceType}/${this.type}?${query}`, { headers: this.adminHeaders() })
      if (!response.ok) await this.fail('list', response)
      const page = (await response.json()) as { resources?: Array<{ public_id?: unknown }>; next_cursor?: unknown }
      for (const resource of page.resources ?? []) if (typeof resource.public_id === 'string' && resource.public_id.startsWith(prefix)) keys.push(resource.public_id)
      cursor = typeof page.next_cursor === 'string' && page.next_cursor !== '' ? page.next_cursor : undefined
    } while (cursor)
    return keys
  }

  async temporaryUrl(path: string, expiresInMs: number, options: TemporaryUrlOptions = {}): Promise<string> {
    if (options.endpoint !== undefined) {
      throw new TemporaryUrlUnsupportedError(this.name, 'The "cloudinary" driver cannot sign a URL for a different endpoint: the download URL is signed for api.cloudinary.com.')
    }
    return this.privateDownloadUrl(path, Math.max(1, Math.ceil(expiresInMs / 1000)), options.disposition !== 'inline')
  }

  /**
   * Cloudinary's private download URL (what its SDKs call
   * `private_download_url`): signed, expiring at `expires_at`, served as an
   * attachment unless `attachment` is false.
   */
  private privateDownloadUrl(path: string, seconds: number, attachment: boolean): string {
    const params = this.sign({
      public_id: path,
      type: this.type,
      expires_at: String(this.now() + seconds),
      ...(attachment ? { attachment: 'true' } : {}),
    })
    return `${this.endpoint('download')}?${new URLSearchParams(params)}`
  }

  private deliveryUrl(path: string): string {
    return `${this.options.deliveryBase}/${this.options.cloudName}/${this.options.resourceType}/upload/${path.split('/').map(encodeURIComponent).join('/')}`
  }

  async disconnect(): Promise<void> {}
}

/** `storagePlugin({ disks: { media: { driver: cloudinaryDisk({ … }) } } })`. */
export function cloudinaryDisk(options: CloudinaryDriverOptions): CloudinaryStorageDriver {
  return new CloudinaryStorageDriver(options)
}
