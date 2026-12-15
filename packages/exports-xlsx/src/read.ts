import type { ImportRecord, ImportRecordSource } from '@basaltkit/exports'
import { UnzipError, ZipReader, type UnzipLimits } from './unzip.js'

export interface ReadXlsxOptions extends UnzipLimits {
  /** The sheet to read: its name, or its position (0-based). Default: the first sheet. */
  sheet?: string | number
}

export interface XlsxSheet extends ImportRecordSource {
  /** The sheet that was read. */
  name: string
  /** Every sheet of the workbook, in order — for a "which sheet?" choice. */
  sheets: string[]
  records: ImportRecord[]
}

/** A workbook that could not be read. `code` is `XLSX_<reason>`. */
export class XlsxReadError extends Error {
  readonly code: string
  constructor(
    readonly reason: 'NOT_A_ZIP' | 'UNSUPPORTED' | 'TOO_LARGE' | 'TOO_MANY_ENTRIES' | 'CORRUPT' | 'NOT_A_WORKBOOK' | 'NO_SUCH_SHEET',
    message: string,
  ) {
    super(message)
    this.name = 'XlsxReadError'
    this.code = `XLSX_${reason}`
  }
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return ENTITY[body] ?? whole
  })
}

const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)
  return m ? decode(m[1]!) : undefined
}

/** The text of every `<t>` inside a fragment (a shared string or an inline string, rich runs joined). */
function textOf(fragment: string): string {
  let out = ''
  for (const m of fragment.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += decode(m[1]!)
  return out
}

/** Built-in number formats that display a date or time. */
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47])
/** Of those, the ones that show only a time of day or a duration (`h:mm`, `[h]:mm:ss`…). */
const TIME_FORMAT_IDS = new Set([18, 19, 20, 21, 45, 46, 47])

/** Whether a date/time format shows only a time: hours or seconds, and no day or year. */
function isTimeFormat(code: string): boolean {
  const bare = code.replace(/"[^"]*"/g, '').replace(/\[(?!h|m|s)[^\]]*\]/gi, '').replace(/\\./g, '')
  return /[hs]/i.test(bare) && !/[dy]/i.test(bare)
}

/** Excel serial → `HH:MM:SS`: the time of day, or the elapsed hours of a duration over a day. */
function serialToTime(serial: number): string | undefined {
  if (!Number.isFinite(serial) || serial < 0) return undefined
  const total = Math.round(serial * 86_400)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`
}

/** Whether a custom number format displays a date: d/m/y/h/s outside quotes and brackets. */
function isDateFormat(code: string): boolean {
  const bare = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '')
  return /[dmyhs]/i.test(bare) && !/^general$/i.test(bare.trim())
}

const columnIndex = (ref: string): number => {
  let n = 0
  for (const ch of ref) {
    const c = ch.charCodeAt(0)
    if (c < 65 || c > 90) break
    n = n * 26 + (c - 64)
  }
  return n - 1
}

/** Excel serial day → ISO text: a date for a whole day, the instant (UTC) otherwise. */
function serialToIso(serial: number, date1904: boolean): string | undefined {
  if (!Number.isFinite(serial)) return undefined
  // 1900 system: day 0 is 1899-12-30 (Excel's fictitious 29 Feb 1900 included).
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  const ms = Math.round(serial * 86_400_000)
  const date = new Date(epoch + ms)
  if (!Number.isFinite(date.getTime())) return undefined
  const iso = date.toISOString()
  return ms % 86_400_000 === 0 ? iso.slice(0, 10) : iso
}

/**
 * Reads one sheet of an .xlsx into import records — pass it to `readImport`
 * from `@basaltkit/exports` exactly like a CSV file:
 *
 * ```ts
 * const sheet = readXlsx(upload)
 * const { rows, errors } = await readImport(clients, sheet)
 * ```
 *
 * Cell values come as text: shared and inline strings as written, numbers as
 * `String(n)`, dates (numbers with a date format) as ISO `yyyy-mm-dd` and times
 * (a time-only format such as `h:mm`) as `HH:MM:SS` — all
 * marked `typed`, so `readImport` reads them canonically whatever the import's
 * locale. Formulas give their cached value. Trailing empty cells are dropped and
 * rows are padded to the header's width; wholly empty rows are skipped. Zero
 * dependencies; bounded against zip bombs (see the limits). Throws
 * `XlsxReadError` for a file that is not a readable workbook.
 */
export function readXlsx(input: Uint8Array, options: ReadXlsxOptions = {}): XlsxSheet {
  try {
    return read(Buffer.from(input.buffer, input.byteOffset, input.byteLength), options)
  } catch (error) {
    if (error instanceof UnzipError) throw new XlsxReadError(error.code, error.message)
    throw error
  }
}

function read(data: Buffer, options: ReadXlsxOptions): XlsxSheet {
  const zip = new ZipReader(data, options)
  const workbook = zip.read('xl/workbook.xml')?.toString('utf8')
  if (workbook === undefined) throw new XlsxReadError('NOT_A_WORKBOOK', 'The file is not an .xlsx workbook (no xl/workbook.xml).')
  const date1904 = /<workbookPr\b[^>]*\bdate1904="(1|true)"/.test(workbook)

  const sheets: { name: string; rid: string }[] = []
  for (const m of workbook.matchAll(/<sheet\b[^>]*\/?>/g)) {
    const name = attr(m[0], 'name')
    const rid = attr(m[0], 'r:id')
    if (name !== undefined && rid !== undefined) sheets.push({ name, rid })
  }
  if (sheets.length === 0) throw new XlsxReadError('NOT_A_WORKBOOK', 'The workbook has no sheets.')
  const wanted = options.sheet ?? 0
  const chosen = typeof wanted === 'number' ? sheets[wanted] : sheets.find((s) => s.name === wanted)
  if (!chosen) throw new XlsxReadError('NO_SUCH_SHEET', `The workbook has no sheet ${typeof wanted === 'number' ? `#${wanted}` : `"${wanted}"`}.`)

  const rels = zip.read('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? ''
  let target: string | undefined
  for (const m of rels.matchAll(/<Relationship\b[^>]*\/?>/g)) {
    if (attr(m[0], 'Id') === chosen.rid) target = attr(m[0], 'Target')
  }
  if (target === undefined) throw new XlsxReadError('NOT_A_WORKBOOK', `Sheet "${chosen.name}" has no part.`)
  const path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`

  const shared: string[] = []
  const sst = zip.read('xl/sharedStrings.xml')?.toString('utf8')
  if (sst) for (const m of sst.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]!))

  const dateStyles = new Set<number>()
  const timeStyles = new Set<number>()
  const styles = zip.read('xl/styles.xml')?.toString('utf8')
  if (styles) {
    const custom = new Map<number, string>()
    for (const m of styles.matchAll(/<numFmt\b[^>]*\/?>/g)) {
      const id = Number(attr(m[0], 'numFmtId'))
      const code = attr(m[0], 'formatCode')
      if (Number.isInteger(id) && code !== undefined) custom.set(id, code)
    }
    const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? ''
    let index = 0
    for (const m of xfs.matchAll(/<xf\b[^>]*?(?:\/>|>)/g)) {
      const id = Number(attr(m[0], 'numFmtId') ?? 0)
      const code = custom.get(id)
      if (DATE_FORMAT_IDS.has(id) || (code !== undefined && isDateFormat(code))) {
        dateStyles.add(index)
        if (code !== undefined ? isTimeFormat(code) : TIME_FORMAT_IDS.has(id)) timeStyles.add(index)
      }
      index += 1
    }
  }

  const sheetXml = zip.read(path)?.toString('utf8')
  if (sheetXml === undefined) throw new XlsxReadError('NOT_A_WORKBOOK', `Sheet "${chosen.name}" is missing (${path}).`)
  const records: ImportRecord[] = []
  let width = 0
  let rowNumber = 0
  for (const rowMatch of sheetXml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const r = Number(attr(rowMatch[1]!, 'r'))
    rowNumber = Number.isInteger(r) && r > 0 ? r : rowNumber + 1
    const cells: string[] = []
    const typed: boolean[] = []
    let next = 0
    for (const c of (rowMatch[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const head = c[1]!
      const ref = attr(head, 'r')
      const at = ref !== undefined ? columnIndex(ref) : next
      next = at + 1
      const body = c[2] ?? ''
      const type = attr(head, 't') ?? 'n'
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1]
      let text = ''
      let isTyped = false
      if (type === 's') text = shared[Number(v)] ?? ''
      else if (type === 'inlineStr') text = textOf(body)
      else if (type === 'str' || type === 'e') text = v === undefined ? '' : decode(v)
      else if (type === 'b') text = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : ''
      else if (v !== undefined) {
        const n = Number(decode(v))
        const style = Number(attr(head, 's') ?? 0)
        const iso = timeStyles.has(style) ? serialToTime(n) : dateStyles.has(style) ? serialToIso(n, date1904) : undefined
        if (iso !== undefined) {
          text = iso
          isTyped = true
        } else if (Number.isFinite(n)) {
          text = String(n)
          isTyped = true
        } else text = decode(v)
      }
      while (cells.length < at) {
        cells.push('')
        typed.push(false)
      }
      cells[at] = text
      typed[at] = isTyped
    }
    while (cells.length > 0 && cells[cells.length - 1] === '') {
      cells.pop()
      typed.pop()
    }
    if (cells.length === 0) continue
    if (records.length === 0) width = cells.length
    while (cells.length < width) {
      cells.push('')
      typed.push(false)
    }
    records.push({ line: rowNumber, cells, typed })
  }
  return { name: chosen.name, sheets: sheets.map((s) => s.name), records }
}
