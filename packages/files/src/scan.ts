import { connect, type Socket } from 'node:net'
import type { Files } from './files.js'
import type { FileRecord } from './store.js'

/** What a scanner says about one file's bytes. */
export interface ScanResult {
  clean: boolean
  /** The scanner's own words — a signature name, a reason. Stays server-side. */
  detail?: string
}

/**
 * Judges a file's bytes: antivirus, content moderation, a DLP check. Throwing
 * means "could not judge" — the file stays unscanned, and with `requireScan`
 * it stays quarantined: a scanner that is down never lets a file through.
 */
export interface FileScanner {
  scan(content: Buffer, record: FileRecord): Promise<ScanResult>
}

/**
 * Scans one stored file and records the verdict (`markScanned`). Reads the
 * bytes past the quarantine — the scanner must see what it judges — and
 * returns the updated record. A scanner error propagates and records nothing.
 */
export async function scanFile(files: Files, scanner: FileScanner, id: string, tenantId?: string): Promise<FileRecord> {
  const { record, content } = await files.download(id, tenantId, { bypassQuarantine: true })
  const result = await scanner.scan(content, record)
  if (typeof result?.clean !== 'boolean') throw new TypeError('FileScanner.scan() must resolve to { clean: boolean }')
  return files.markScanned(id, result.detail !== undefined ? { clean: result.clean, detail: result.detail } : { clean: result.clean }, tenantId)
}

export interface ClamavScannerOptions {
  /** clamd's TCP host. Default `127.0.0.1`. Ignored when `socket` is set. */
  host?: string
  /** clamd's TCP port (`TCPSocket` in clamd.conf). Default `3310`. */
  port?: number
  /** A Unix socket path (`LocalSocket` in clamd.conf), used instead of TCP. */
  socket?: string
  /** Whole-scan deadline, connect included. Default 30 s. */
  timeoutMs?: number
  /**
   * Bytes per INSTREAM chunk. Default 64 KiB. Keep it under clamd's
   * `StreamMaxLength` — a file larger than that is answered with an error,
   * which this scanner reports as a failure, never as clean.
   */
  chunkSize?: number
}

/**
 * A {@link FileScanner} over ClamAV's daemon, speaking clamd's `zINSTREAM`
 * protocol directly — no client library, no temp file: the bytes are streamed
 * in length-prefixed chunks and clamd answers `stream: OK` or
 * `stream: <Signature> FOUND`.
 *
 * Anything else — a size-limit error, a closed socket, a timeout — throws, so
 * the file is never marked clean by a scan that did not happen.
 */
export function clamavScanner(options: ClamavScannerOptions = {}): FileScanner {
  const timeoutMs = options.timeoutMs ?? 30_000
  const chunkSize = options.chunkSize ?? 64 * 1024
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) throw new RangeError('clamavScanner: chunkSize must be a positive integer')
  return {
    scan(content) {
      return new Promise<ScanResult>((resolve, reject) => {
        const socket: Socket = options.socket
          ? connect(options.socket)
          : connect(options.port ?? 3310, options.host ?? '127.0.0.1')
        const replies: Buffer[] = []
        let settled = false
        const finish = (error: Error | null, result?: ScanResult) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          socket.destroy()
          if (error) reject(error)
          else resolve(result!)
        }
        const timer = setTimeout(() => finish(new Error(`clamd did not answer within ${timeoutMs} ms`)), timeoutMs)
        socket.on('error', (error) => finish(error))
        socket.on('data', (data: Buffer) => replies.push(data))
        socket.on('end', () => {
          try {
            finish(null, parseClamdReply(Buffer.concat(replies).toString('utf8')))
          } catch (error) {
            finish(error as Error)
          }
        })
        socket.on('close', () => finish(new Error('clamd closed the connection without a verdict')))
        socket.on('connect', () => {
          socket.write('zINSTREAM\0')
          for (let offset = 0; offset < content.length; offset += chunkSize) {
            const chunk = content.subarray(offset, offset + chunkSize)
            const size = Buffer.alloc(4)
            size.writeUInt32BE(chunk.length)
            socket.write(size)
            socket.write(chunk)
          }
          socket.write(Buffer.alloc(4)) // zero-length chunk: end of stream
        })
      })
    },
  }
}

/**
 * clamd's answer to one INSTREAM: `stream: OK`, `stream: <name> FOUND`, or an
 * error (`INSTREAM size limit exceeded. ERROR`). Exported for tests.
 */
export function parseClamdReply(raw: string): ScanResult {
  const reply = raw.replace(/\0/g, '').trim()
  if (/^stream: OK$/.test(reply)) return { clean: true }
  const found = /^stream: (.+) FOUND$/.exec(reply)
  if (found) return { clean: false, detail: found[1]! }
  throw new Error(`clamd could not scan the file: ${reply || '(empty reply)'}`)
}
