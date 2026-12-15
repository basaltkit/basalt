import { inflateRawSync } from 'node:zlib'

/** Why an archive could not be read. */
export type UnzipErrorCode = 'NOT_A_ZIP' | 'UNSUPPORTED' | 'TOO_LARGE' | 'TOO_MANY_ENTRIES' | 'CORRUPT'

export class UnzipError extends Error {
  constructor(
    readonly code: UnzipErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'UnzipError'
  }
}

export interface UnzipLimits {
  /** Most entries in the archive. Default 10 000. */
  maxEntries?: number
  /** Most bytes one entry may inflate to. Default 64 MiB. */
  maxEntryBytes?: number
  /** Most bytes all the entries read may inflate to, together. Default 256 MiB. */
  maxTotalBytes?: number
}

interface Entry {
  method: number
  compressedSize: number
  size: number
  offset: number
}

/**
 * A minimal ZIP reader: the central directory, STORE and DEFLATE entries,
 * inflated lazily and only when asked for. Bounded against zip bombs — the
 * declared sizes are checked and inflation stops at `maxEntryBytes` whatever
 * the header claims. No ZIP64, no encryption (neither appears in an .xlsx).
 */
export class ZipReader {
  private readonly entries = new Map<string, Entry>()
  private readonly maxEntryBytes: number
  private readonly maxTotalBytes: number
  private inflated = 0

  constructor(
    private readonly data: Buffer,
    limits: UnzipLimits = {},
  ) {
    const maxEntries = limits.maxEntries ?? 10_000
    this.maxEntryBytes = limits.maxEntryBytes ?? 64 * 1024 * 1024
    this.maxTotalBytes = limits.maxTotalBytes ?? 256 * 1024 * 1024
    // End of central directory: the last 22 bytes, plus up to 64 KiB of comment.
    let eocd = -1
    for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 0xffff); i--) {
      if (data.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw new UnzipError('NOT_A_ZIP', 'Not a ZIP archive (no end of central directory).')
    const count = data.readUInt16LE(eocd + 10)
    const dirOffset = data.readUInt32LE(eocd + 16)
    if (count === 0xffff || dirOffset === 0xffffffff) throw new UnzipError('UNSUPPORTED', 'ZIP64 archives are not supported.')
    if (count > maxEntries) throw new UnzipError('TOO_MANY_ENTRIES', `The archive has more than ${maxEntries} entries.`)
    let p = dirOffset
    for (let i = 0; i < count; i++) {
      if (p + 46 > data.length || data.readUInt32LE(p) !== 0x02014b50) throw new UnzipError('CORRUPT', 'Corrupt central directory.')
      const flags = data.readUInt16LE(p + 8)
      const method = data.readUInt16LE(p + 10)
      const compressedSize = data.readUInt32LE(p + 20)
      const size = data.readUInt32LE(p + 24)
      const nameLength = data.readUInt16LE(p + 28)
      const extraLength = data.readUInt16LE(p + 30)
      const commentLength = data.readUInt16LE(p + 32)
      const offset = data.readUInt32LE(p + 42)
      const name = data.toString('utf8', p + 46, p + 46 + nameLength)
      if ((flags & 0x1) === 0) this.entries.set(name, { method, compressedSize, size, offset })
      p += 46 + nameLength + extraLength + commentLength
    }
  }

  has(name: string): boolean {
    return this.entries.has(name)
  }

  /** The entry's bytes, or `undefined` if the archive has no such entry. */
  read(name: string): Buffer | undefined {
    const entry = this.entries.get(name)
    if (!entry) return undefined
    if (entry.size > this.maxEntryBytes) throw new UnzipError('TOO_LARGE', `"${name}" is larger than ${this.maxEntryBytes} bytes.`)
    const p = entry.offset
    const data = this.data
    if (p + 30 > data.length || data.readUInt32LE(p) !== 0x04034b50) throw new UnzipError('CORRUPT', `Corrupt local header for "${name}".`)
    const start = p + 30 + data.readUInt16LE(p + 26) + data.readUInt16LE(p + 28)
    const end = start + entry.compressedSize
    if (end > data.length) throw new UnzipError('CORRUPT', `"${name}" runs past the end of the archive.`)
    const raw = data.subarray(start, end)
    let out: Buffer
    if (entry.method === 0) out = Buffer.from(raw)
    else if (entry.method === 8) {
      try {
        out = inflateRawSync(raw, { maxOutputLength: this.maxEntryBytes })
      } catch (error) {
        const tooLarge = (error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
        throw new UnzipError(tooLarge ? 'TOO_LARGE' : 'CORRUPT', tooLarge ? `"${name}" inflates past ${this.maxEntryBytes} bytes.` : `"${name}" could not be inflated.`)
      }
    } else throw new UnzipError('UNSUPPORTED', `"${name}" uses compression method ${entry.method}.`)
    this.inflated += out.length
    if (this.inflated > this.maxTotalBytes) throw new UnzipError('TOO_LARGE', `The archive inflates past ${this.maxTotalBytes} bytes.`)
    return out
  }
}
