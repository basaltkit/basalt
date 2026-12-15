import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { inflateRawSync } from 'node:zlib'

/**
 * Plain text out of a document, for search and indexing.
 *
 * - **PDF** with `unpdf` (bundled pdf.js, pure JavaScript, an optional peer:
 *   `pnpm add unpdf`), in a worker thread with a real time ceiling (the thread
 *   is terminated) and a memory ceiling. Without `unpdf` a PDF is `unsupported`.
 * - **DOCX and ODT** with a built-in ZIP reader over `node:zlib`: only one
 *   entry is needed (`word/document.xml`, `content.xml`), and its decompressed
 *   size is capped — a 50 KB `.docx` that inflates to 4 GB is stopped.
 * - **RTF and plain text** (txt, md, csv) by hand.
 *
 * No OCR: a scanned PDF or an image comes back `no_text`.
 *
 * {@link extractText} never throws: a file that cannot be read is a status
 * (`failed`, `unsupported`, `too_large`…), so a background queue keeps going.
 */

export type TextStatus = 'extracted' | 'no_text' | 'unsupported' | 'too_large' | 'failed'

export interface TextPart {
  /** `page`: `number` is the PDF page. `chunk`: a slice of a format without pages, in order. */
  kind: 'page' | 'chunk'
  number: number
  text: string
}

export interface ExtractedText {
  status: TextStatus
  parts: TextPart[]
  /** PDF pages (all of them, read or not), or chunks. */
  pages: number
  /** Why there is no text, or what was left unread. */
  note?: string
}

export interface ExtractLimits {
  /** Largest input, in bytes. Default 25 MiB. */
  maxBytes: number
  /** PDF pages read at most. Default 2000. */
  maxPages: number
  /** Characters kept at most. Default 3 000 000. */
  maxChars: number
  /** Time a PDF may take; past it the worker is terminated. Default 60 s. */
  timeoutMs: number
  /** Heap ceiling of the PDF worker, MB. Default 512. */
  maxMemoryMb: number
  /** Size of one chunk for formats without pages. Default 3000 characters. */
  chunkSize: number
}

export const DEFAULT_EXTRACT_LIMITS: Readonly<ExtractLimits> = Object.freeze({
  maxBytes: 25 * 1024 * 1024,
  maxPages: 2000,
  maxChars: 3_000_000,
  timeoutMs: 60_000,
  maxMemoryMb: 512,
  chunkSize: 3000,
})

/** One PDF page longer than this is garbage or a giant table: it is cut. */
const MAX_PER_PART = 200_000
/** Fewer meaningful characters than this per page, on average, and the PDF is a scan. */
const MIN_PER_PAGE = 25

export type TextFormat = 'pdf' | 'docx' | 'odt' | 'rtf' | 'text' | 'image' | 'other'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const ODT = 'application/vnd.oasis.opendocument.text'

/** The format, from the content type and — when that is generic — the file name's extension. */
export function detectFormat(contentType: string, name = ''): TextFormat {
  const type = contentType.toLowerCase().split(';')[0]!.trim()
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (type === DOCX || ext === 'docx') return 'docx'
  if (type === ODT || ext === 'odt') return 'odt'
  if (type === 'application/rtf' || type === 'text/rtf' || ext === 'rtf') return 'rtf'
  if (type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'gif', 'bmp', 'webp'].includes(ext)) return 'image'
  if (['text/plain', 'text/markdown', 'text/csv'].includes(type) || ['txt', 'md', 'markdown', 'csv'].includes(ext)) return 'text'
  return 'other'
}

export interface ExtractInput {
  content: Uint8Array
  contentType: string
  /** The file name; its extension decides when the content type is generic. */
  name?: string
}

/** The text of a file. Never throws. */
export async function extractText(file: ExtractInput, limits: Partial<ExtractLimits> = {}): Promise<ExtractedText> {
  const l = resolveLimits(limits)
  const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content.buffer, file.content.byteOffset, file.content.byteLength)
  if (content.byteLength > l.maxBytes) {
    return { status: 'too_large', parts: [], pages: 0, note: `larger than ${l.maxBytes} bytes` }
  }
  const format = detectFormat(file.contentType, file.name)
  try {
    switch (format) {
      case 'pdf':
        return await readPdf(content, l)
      case 'docx':
        return chunks(docxToText(zipEntry(content, 'word/document.xml', l)), l)
      case 'odt':
        return chunks(odtToText(zipEntry(content, 'content.xml', l)), l)
      case 'rtf':
        return chunks(rtfToText(content.toString('latin1')), l)
      case 'text':
        return chunks(decode(content), l)
      case 'image':
        return { status: 'no_text', parts: [], pages: 0, note: 'image: needs OCR' }
      default:
        return { status: 'unsupported', parts: [], pages: 0, note: `format not read (${file.contentType})` }
    }
  } catch (error) {
    if (error instanceof TooLarge) return { status: 'too_large', parts: [], pages: 0, note: error.message }
    return { status: 'failed', parts: [], pages: 0, note: String((error as Error)?.message ?? error).slice(0, 500) }
  }
}

function resolveLimits(limits: Partial<ExtractLimits>): ExtractLimits {
  const l = { ...DEFAULT_EXTRACT_LIMITS, ...limits }
  for (const [key, value] of Object.entries(l)) {
    if (!Number.isFinite(value) || value <= 0) throw new TypeError(`extractText: limit ${key} must be a positive number`)
  }
  return l
}

class TooLarge extends Error {}

/** Letters and digits: what counts as text. */
const meaningful = (s: string): number => (s.match(/[\p{L}\p{N}]/gu) ?? []).length

// ── PDF ───────────────────────────────────────────────────────────────────

type WorkerReply =
  | { ok: true; total: number; pages: string[]; truncated: boolean }
  | { ok: false; error: string; password?: boolean; timeout?: boolean }

/**
 * The worker, as source: evaluated (`eval: true`, CommonJS) so it runs the
 * same from `src` under a test runner and from `dist`, and with no loader
 * inherited from the parent (`execArgv: []`). `unpdf` is resolved by the
 * parent — from this package — and imported by absolute URL.
 */
const PDF_WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
const { unpdf, data, maxPages, maxChars } = workerData
async function read() {
  const { getDocumentProxy } = await import(unpdf)
  const pdf = await getDocumentProxy(new Uint8Array(data), {
    // No eval of file content (CVE-2024-4367), no system fonts: only the text is wanted.
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  })
  try {
    const total = pdf.numPages
    const pages = []
    let chars = 0
    let truncated = false
    for (let n = 1; n <= total; n++) {
      if (n > maxPages || chars >= maxChars) { truncated = true; break }
      const page = await pdf.getPage(n)
      const content = await page.getTextContent()
      let text = ''
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue
        text += item.str
        if (item.hasEOL) text += '\\n'
        else if (item.str && !item.str.endsWith(' ')) text += ' '
      }
      page.cleanup()
      chars += text.length
      pages.push(text)
    }
    return { ok: true, total, pages, truncated }
  } finally {
    await (pdf.destroy && pdf.destroy())
  }
}
read().then(
  (r) => parentPort.postMessage(r),
  (e) => parentPort.postMessage({
    ok: false,
    error: String((e && e.message) || e).slice(0, 500),
    password: !!e && e.name === 'PasswordException',
  }),
)
`

function resolveUnpdf(): string | undefined {
  try {
    return pathToFileURL(createRequire(import.meta.url).resolve('unpdf')).href
  } catch {
    return undefined
  }
}

async function readPdf(content: Buffer, l: ExtractLimits): Promise<ExtractedText> {
  const unpdf = resolveUnpdf()
  if (!unpdf) return { status: 'unsupported', parts: [], pages: 0, note: 'PDF needs the optional peer `unpdf` (pnpm add unpdf)' }
  const r = await runWorker(unpdf, content, l)
  if (!r.ok) {
    if (r.password) return { status: 'unsupported', parts: [], pages: 0, note: 'password-protected PDF' }
    if (r.timeout) return { status: 'too_large', parts: [], pages: 0, note: r.error }
    return { status: 'failed', parts: [], pages: 0, note: r.error }
  }
  const read = r.pages.length
  const total = r.pages.reduce((n, page) => n + meaningful(page), 0)
  if (read === 0 || total < MIN_PER_PAGE * read) {
    return { status: 'no_text', parts: [], pages: r.total, note: 'PDF without text (scanned?): needs OCR' }
  }
  const parts: TextPart[] = []
  r.pages.forEach((text, i) => {
    const clean = text.replace(/[ \t]+\n/g, '\n').trim()
    if (clean) parts.push({ kind: 'page', number: i + 1, text: clean.slice(0, MAX_PER_PART) })
  })
  return {
    status: 'extracted',
    parts,
    pages: r.total,
    ...(r.truncated ? { note: `only the first ${read} of ${r.total} pages were read` } : {}),
  }
}

function runWorker(unpdf: string, content: Buffer, l: ExtractLimits): Promise<WorkerReply> {
  return new Promise((resolve) => {
    // A copy: the Buffer may be a view on Node's shared pool, and a transferred buffer is gone on this side.
    const data = new Uint8Array(content).buffer
    const worker = new Worker(PDF_WORKER, {
      eval: true,
      workerData: { unpdf, data, maxPages: l.maxPages, maxChars: l.maxChars },
      transferList: [data],
      resourceLimits: { maxOldGenerationSizeMb: l.maxMemoryMb },
      execArgv: [],
    })
    let done = false
    const finish = (reply: WorkerReply): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      void worker.terminate()
      resolve(reply)
    }
    const timer = setTimeout(() => finish({ ok: false, timeout: true, error: `reading took longer than ${l.timeoutMs} ms` }), l.timeoutMs)
    worker.once('message', (m: WorkerReply) => finish(m))
    worker.once('error', (e: Error) => finish({ ok: false, error: String(e?.message ?? e).slice(0, 500) }))
    worker.once('exit', (code) => finish({ ok: false, error: `the reader exited without an answer (${code})` }))
  })
}

// ── ZIP (docx, odt) ────────────────────────────────────────────────────────

/**
 * One ZIP entry, inflated. Read through the central directory (the end of the
 * archive), which holds the real sizes. No ZIP64: a document over 4 GB is past
 * `maxBytes` anyway. The inflated size is capped at `maxChars × 8` (markup
 * around the text) so a decompression bomb stops.
 */
function zipEntry(zip: Buffer, name: string, l: ExtractLimits): string {
  const floor = Math.max(0, zip.length - 65_557)
  let eocd = -1
  for (let i = zip.length - 22; i >= floor; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('not a valid ZIP archive')
  const entries = zip.readUInt16LE(eocd + 10)
  let p = zip.readUInt32LE(eocd + 16)
  for (let n = 0; n < entries; n++) {
    if (p + 46 > zip.length || zip.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt ZIP directory')
    const method = zip.readUInt16LE(p + 10)
    const compressed = zip.readUInt32LE(p + 20)
    const nameLength = zip.readUInt16LE(p + 28)
    const extra = zip.readUInt16LE(p + 30)
    const comment = zip.readUInt16LE(p + 32)
    const local = zip.readUInt32LE(p + 42)
    const entryName = zip.toString('utf8', p + 46, p + 46 + nameLength)
    p += 46 + nameLength + extra + comment
    if (entryName !== name) continue

    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error('corrupt ZIP local header')
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const data = zip.subarray(start, start + compressed)
    const maxOutput = l.maxChars * 8
    if (method === 0) {
      if (data.length > maxOutput) throw new TooLarge('the document is larger than the ceiling')
      return data.toString('utf8')
    }
    if (method !== 8) throw new Error(`ZIP compression method ${method} is not supported`)
    try {
      return inflateRawSync(data, { maxOutputLength: maxOutput }).toString('utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new TooLarge('the inflated content is larger than the ceiling')
      throw error
    }
  }
  throw new Error(`the archive has no ${name}`)
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''
    }
    return ENTITIES[e.toLowerCase()] ?? match
  })
}

/**
 * XML as tags and text, in one linear pass: a tag is `<…>` with no `<` or `>`
 * inside, a stray `<` is text. No backtracking regex runs over file content,
 * and the output is built from text tokens only — never by stripping tags.
 */
function* xmlTokens(xml: string): Generator<{ tag: string; close: boolean; attrs: string } | { text: string }> {
  for (const m of xml.matchAll(/<[^<>]*>|<|[^<]+/g)) {
    const token = m[0]
    if (token.length > 1 && token.startsWith('<')) {
      const close = token[1] === '/'
      const name = /^<\/?([A-Za-z_][\w:.-]*)/.exec(token)
      if (name) {
        yield { tag: name[1]!, close, attrs: token.slice(name[0].length) }
        continue
      }
      if (token.startsWith('<?') || token.startsWith('<!')) continue
    }
    yield { text: token }
  }
}

/** `word/document.xml` → paragraphs, one per line. */
export function docxToText(xml: string): string {
  const paragraphs: string[] = []
  let line = ''
  let inText = false
  for (const t of xmlTokens(xml)) {
    if ('text' in t) {
      if (inText) line += unescapeXml(t.text)
      continue
    }
    if (t.tag === 'w:t') inText = !t.close && !t.attrs.trimEnd().endsWith('/')
    else if (!t.close && t.tag === 'w:tab') line += '\t'
    else if (!t.close && t.tag === 'w:br') line += '\n'
    else if (t.close && t.tag === 'w:p') {
      if (line.trim()) paragraphs.push(line)
      line = ''
    }
  }
  if (line.trim()) paragraphs.push(line)
  return paragraphs.join('\n')
}

/** An ODT's `content.xml` → paragraphs and headings, one per line. */
export function odtToText(xml: string): string {
  const at = xml.indexOf('<office:body')
  let out = ''
  for (const t of xmlTokens(at === -1 ? xml : xml.slice(at))) {
    if ('text' in t) out += unescapeXml(t.text)
    else if (t.close) {
      if (t.tag === 'text:p' || t.tag === 'text:h') out += '\n'
    } else if (t.tag === 'text:tab') out += '\t'
    else if (t.tag === 'text:line-break') out += '\n'
    else if (t.tag === 'text:s') {
      const n = /text:c="(\d{1,3})"/.exec(t.attrs)?.[1]
      out += ' '.repeat(Math.min(Number(n ?? 1), 100))
    }
  }
  return out
}

const RTF_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'themedata',
  'colorschememapping', 'datastore', 'latentstyles', 'listtable', 'listoverridetable',
  'rsidtbl', 'generator', 'xmlnstbl', 'header', 'footer', 'headerl', 'headerr', 'footerl', 'footerr',
])

/**
 * RTF → text. Not an RTF reader: the minimum for search. Destination groups
 * (font and colour tables, pictures, metadata) are skipped, control words
 * dropped, `\par` is a new line, `\'e9` and `\u233` are the character they encode.
 */
export function rtfToText(rtf: string): string {
  const cp1252 = new TextDecoder('windows-1252')
  const stack: Array<{ skip: boolean; uc: number }> = []
  let skip = false
  let uc = 1
  let skipChars = 0
  let out = ''
  let bytes: number[] = []
  const flush = (): void => {
    if (bytes.length) {
      if (!skip) out += cp1252.decode(new Uint8Array(bytes))
      bytes = []
    }
  }
  let i = 0
  while (i < rtf.length) {
    const c = rtf[i]!
    if (c === '{') {
      flush()
      stack.push({ skip, uc })
      i++
      // `{\*\destination …}`: a group a reader that does not know it must ignore.
      if (rtf.startsWith('\\*', i)) skip = true
      continue
    }
    if (c === '}') {
      flush()
      const previous = stack.pop()
      if (previous) ({ skip, uc } = previous)
      i++
      continue
    }
    if (c === '\\') {
      const next = rtf[i + 1]
      if (next === "'") {
        const hex = rtf.slice(i + 2, i + 4)
        i += 4
        if (skipChars > 0) {
          skipChars--
          continue
        }
        bytes.push(parseInt(hex, 16))
        continue
      }
      flush()
      if (next === '\\' || next === '{' || next === '}') {
        if (!skip) out += next
        i += 2
        continue
      }
      if (next === '~') {
        if (!skip) out += ' '
        i += 2
        continue
      }
      const m = /^([a-z]+)(-?\d+)? ?/i.exec(rtf.slice(i + 1, i + 40))
      if (!m) {
        i += 2
        continue
      }
      i += 1 + m[0].length
      const word = m[1]!
      const n = m[2] !== undefined ? Number(m[2]) : undefined
      if (RTF_DESTINATIONS.has(word)) skip = true
      else if (word === 'uc' && n !== undefined) uc = n
      else if (word === 'u' && n !== undefined) {
        if (!skip) out += String.fromCharCode(n < 0 ? n + 65536 : n)
        skipChars = uc
      } else if (!skip && (word === 'par' || word === 'line' || word === 'sect' || word === 'row')) out += '\n'
      else if (!skip && (word === 'tab' || word === 'cell')) out += '\t'
      continue
    }
    if (c === '\r' || c === '\n') {
      i++
      continue
    }
    flush()
    if (skipChars > 0) skipChars--
    else if (!skip) out += c
    i++
  }
  flush()
  return out
}

/** UTF-8 when it is; otherwise Windows-1252, what an old `.txt` usually is. */
function decode(b: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b).replace(/^﻿/, '')
  } catch {
    return new TextDecoder('windows-1252').decode(b)
  }
}

/**
 * Running text → chunks of about `chunkSize` characters, cut between
 * paragraphs: a short context for an excerpt, and a size a full-text column
 * accepts (Postgres caps a `tsvector` at 1 MB).
 */
function chunks(text: string, l: ExtractLimits): ExtractedText {
  const truncated = text.length > l.maxChars
  const body = text.slice(0, l.maxChars)
  if (meaningful(body) === 0) return { status: 'no_text', parts: [], pages: 0, note: 'empty document' }
  const parts: TextPart[] = []
  let current = ''
  const close = (): void => {
    const t = current.trim()
    if (t) parts.push({ kind: 'chunk', number: parts.length + 1, text: t })
    current = ''
  }
  for (const paragraph of body.split(/\n/)) {
    if (current.length + paragraph.length > l.chunkSize && current) close()
    // A huge paragraph (a `.txt` without line breaks) is split by force.
    for (let i = 0; i < paragraph.length; i += l.chunkSize) {
      current += paragraph.slice(i, i + l.chunkSize)
      if (current.length >= l.chunkSize) close()
    }
    current += '\n'
  }
  close()
  return {
    status: 'extracted',
    parts,
    pages: parts.length,
    ...(truncated ? { note: `only the first ${l.maxChars} characters were read` } : {}),
  }
}
