/**
 * Content sniffing — the real type of an upload, read from its first bytes.
 *
 * The content type a client declares is a claim, not a fact: an HTML page sent
 * as `application/pdf` passes an allowlist that only reads the header. This
 * module recognises a small, deliberate set of formats by their signatures
 * (magic bytes) with no dependency, so `validate.sniff` can check what the file
 * *is* rather than what it says it is.
 *
 * It detects two kinds of thing:
 * - formats apps accept on purpose (PDF, images, ZIP/OOXML), and
 * - formats that are dangerous when disguised (HTML, SVG, XML, executables),
 *   so an upload that claims to be something else is rejected.
 */

/** How many leading bytes the sniffer reads. Streams are sniffed once this much has arrived. */
export const SNIFF_WINDOW = 64 * 1024

/** A content detector: the real MIME type of `bytes` (the file's head), or `null` when unknown. */
export type ContentSniffer = (bytes: Uint8Array) => string | null

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean => {
  if (bytes.length < offset + signature.length) return false
  for (let i = 0; i < signature.length; i++) if (bytes[offset + i] !== signature[i]) return false
  return true
}

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0))

const PDF = ascii('%PDF-')
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG = [0xff, 0xd8, 0xff]
const GIF87 = ascii('GIF87a')
const GIF89 = ascii('GIF89a')
const RIFF = ascii('RIFF')
const WEBP = ascii('WEBP')
const TIFF_LE = [0x49, 0x49, 0x2a, 0x00]
const TIFF_BE = [0x4d, 0x4d, 0x00, 0x2a]
const ZIP_LOCAL = [0x50, 0x4b, 0x03, 0x04]
const ZIP_EMPTY = [0x50, 0x4b, 0x05, 0x06]
const ZIP_SPANNED = [0x50, 0x4b, 0x07, 0x08]
const ELF = [0x7f, 0x45, 0x4c, 0x46]
const MZ = [0x4d, 0x5a]
const MACH_O = [
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe], // universal ("fat") binary
]
const SHEBANG = ascii('#!')

export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

/** OpenDocument types, named by the `mimetype` entry every ODF package opens with. */
const ODF = new Set([
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/vnd.oasis.opendocument.graphics',
  'application/vnd.oasis.opendocument.text-template',
  'application/vnd.oasis.opendocument.spreadsheet-template',
  'application/vnd.oasis.opendocument.presentation-template',
])

/** Types the built-in sniffer recognises by signature — a declared one of these MUST match its bytes. */
const SIGNATURE_TYPES = new Set([
  ...ODF,
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/tiff',
  'application/zip',
  DOCX,
  XLSX,
  PPTX,
])

/**
 * Names of the entries whose ZIP local file headers start within `bytes`.
 *
 * Scans for every local-header signature instead of walking header to header:
 * writers that stream (bit 3, sizes in a trailing data descriptor) leave no
 * size to skip by, and the office parts must still be found.
 */
function zipEntryNames(bytes: Uint8Array): string[] {
  const names: string[] = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let offset = 0; offset + 30 <= bytes.length && names.length < 256; offset++) {
    if (!startsWith(bytes, ZIP_LOCAL, offset)) continue
    const nameLength = view.getUint16(offset + 26, true)
    const nameEnd = offset + 30 + nameLength
    if (nameLength === 0 || nameEnd > bytes.length) continue
    names.push(new TextDecoder().decode(bytes.subarray(offset + 30, nameEnd)))
    offset = nameEnd - 1
  }
  return names
}

/**
 * The type an ODF package names in its first entry: `mimetype`, stored
 * uncompressed (the spec requires both), its content the media type.
 */
function odfType(bytes: Uint8Array): string | undefined {
  if (bytes.length < 38) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const method = view.getUint16(8, true)
  const size = view.getUint32(18, true)
  const nameLength = view.getUint16(26, true)
  const extraLength = view.getUint16(28, true)
  if (method !== 0 || nameLength !== 8 || size === 0 || size > 128) return undefined
  if (new TextDecoder().decode(bytes.subarray(30, 38)) !== 'mimetype') return undefined
  const start = 30 + nameLength + extraLength
  if (start + size > bytes.length) return undefined
  const type = new TextDecoder().decode(bytes.subarray(start, start + size)).trim()
  return ODF.has(type) ? type : undefined
}

function sniffZip(bytes: Uint8Array): string {
  const odf = odfType(bytes)
  if (odf) return odf
  const names = zipEntryNames(bytes)
  if (names.includes('[Content_Types].xml') || names.some((n) => /^(word|xl|ppt)\//.test(n))) {
    if (names.some((n) => n.startsWith('word/'))) return DOCX
    if (names.some((n) => n.startsWith('xl/'))) return XLSX
    if (names.some((n) => n.startsWith('ppt/'))) return PPTX
  }
  return 'application/zip'
}

/** HTML tags whose presence at the start of a document makes browsers render it as HTML (WHATWG sniffing). */
const HTML_OPENERS = [
  '<!doctype html',
  '<html',
  '<head',
  '<body',
  '<script',
  '<iframe',
  '<h1',
  '<div',
  '<font',
  '<table',
  '<a',
  '<style',
  '<title',
  '<b',
  '<br',
  '<p',
  '<img',
  '<object',
  '<embed',
  '<meta',
  '<link',
  '<form',
  '<!--',
]

function sniffText(bytes: Uint8Array): string | null {
  // Only the first 1 KiB decides, like browsers; skip a UTF-8 BOM and leading whitespace.
  let start = startsWith(bytes, [0xef, 0xbb, 0xbf]) ? 3 : 0
  while (start < bytes.length && [0x09, 0x0a, 0x0c, 0x0d, 0x20].includes(bytes[start]!)) start++
  if (bytes[start] !== 0x3c /* < */) return null
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(start, start + 1024)).toLowerCase()
  if (head.startsWith('<svg') || /^<\?xml[^>]*>[\s\S]*?<svg[\s/>]/.test(head) || /<!doctype svg/.test(head)) {
    return 'image/svg+xml'
  }
  // The window beyond the opener: an SVG root may follow a long prolog.
  if (head.startsWith('<?xml')) {
    const wider = new TextDecoder().decode(bytes.subarray(start, start + SNIFF_WINDOW)).toLowerCase()
    if (/<svg[\s/>]/.test(wider)) return 'image/svg+xml'
    if (/<html[\s/>]/.test(wider)) return 'text/html'
    return 'application/xml'
  }
  for (const opener of HTML_OPENERS) {
    if (!head.startsWith(opener)) continue
    const next = head.charAt(opener.length)
    // `<a` must be a tag, not `<abbr`/`<applet` prose: a tag ends in a space or `>`.
    if (opener === '<!--' || next === '' || next === ' ' || next === '>' || next === '\t' || next === '\n' || next === '\r' || next === '/') {
      return 'text/html'
    }
  }
  return null
}

/**
 * `MZ` alone is two printable letters a CSV can start with. A real DOS/PE
 * header is binary: its `e_lfanew` points at `PE\0\0`, or — for a head too
 * short to reach it — its 64-byte header holds a NUL no text file has.
 */
function isPortableExecutable(bytes: Uint8Array): boolean {
  if (bytes.length >= 64) {
    const peOffset = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0x3c, true)
    if (startsWith(bytes, [0x50, 0x45, 0x00, 0x00], peOffset)) return true
  }
  return bytes.subarray(0, 64).includes(0)
}

/**
 * The built-in sniffer. Recognises PDF, PNG, JPEG, GIF, WebP, TIFF (both byte
 * orders), ZIP, OOXML (docx/xlsx/pptx) and OpenDocument (odt/ods/odp/…), HTML, SVG and XML text, and native
 * executables (PE/`MZ`, ELF, Mach-O, `#!` scripts). Returns `null` for anything
 * else — plain text, CSV, and formats it has no signature for.
 */
export function sniffContentType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, PDF)) return 'application/pdf'
  if (startsWith(bytes, PNG)) return 'image/png'
  if (startsWith(bytes, JPEG)) return 'image/jpeg'
  if (startsWith(bytes, GIF87) || startsWith(bytes, GIF89)) return 'image/gif'
  if (startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8)) return 'image/webp'
  if (startsWith(bytes, TIFF_LE) || startsWith(bytes, TIFF_BE)) return 'image/tiff'
  if (startsWith(bytes, ZIP_LOCAL)) return sniffZip(bytes)
  if (startsWith(bytes, ZIP_EMPTY) || startsWith(bytes, ZIP_SPANNED)) return 'application/zip'
  if (startsWith(bytes, ELF)) return 'application/x-elf'
  if (startsWith(bytes, MZ) && isPortableExecutable(bytes)) return 'application/x-msdownload'
  if (MACH_O.some((sig) => startsWith(bytes, sig))) return 'application/x-mach-binary'
  if (startsWith(bytes, SHEBANG)) return 'text/x-shellscript'
  return sniffText(bytes)
}

/** Spellings clients send for the same type. */
const ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'application/x-pdf': 'application/pdf',
  'application/x-zip-compressed': 'application/zip',
  'text/xml': 'application/xml',
  'application/x-msdos-program': 'application/x-msdownload',
  'application/vnd.microsoft.portable-executable': 'application/x-msdownload',
}

/** The bare, lowercase, canonical form of a content type (`Image/JPG; q=1` → `image/jpeg`). */
export function normalizeContentType(contentType: string): string {
  const bare = contentType.split(';')[0]!.trim().toLowerCase()
  return ALIASES[bare] ?? bare
}

const OOXML = new Set([DOCX, XLSX, PPTX])
/** Document formats that are ZIP packages: OOXML and OpenDocument. */
const ZIP_DOCUMENTS = new Set([...OOXML, ...ODF])

const ZIP_CENTRAL = [0x50, 0x4b, 0x01, 0x02]

/**
 * Whether `head` (the first {@link SNIFF_WINDOW} bytes) is a ZIP declared as an
 * office document (`declared`: docx/xlsx/pptx/odt/…) whose parts the window
 * did not reach: a large first entry pushes `word/…` past it, and the sniffer
 * then only sees "a ZIP". It is not a disguise when the window is full and no
 * central directory — the end of the archive — is in it. A ZIP seen whole
 * without office parts still is.
 */
export function isUndecidedZipDocument(declared: string, head: Uint8Array): boolean {
  if (!ZIP_DOCUMENTS.has(normalizeContentType(declared))) return false
  if (!startsWith(head, ZIP_LOCAL) || head.length < SNIFF_WINDOW || sniffZip(head) !== 'application/zip') return false
  for (let i = 0; i + 4 <= head.length; i++) if (startsWith(head, ZIP_CENTRAL, i)) return false
  return true
}

/**
 * Whether `detected` is a passive format a browser displays or downloads but
 * never executes: the signature formats (PDF, raster images, ZIP/OOXML), any
 * other raster `image/*`, `audio/*` and `video/*`. HTML, SVG, XML, scripts and
 * executables are not — they run code in the page or on the machine.
 */
export function isInertType(detected: string): boolean {
  const type = normalizeContentType(detected)
  if (SIGNATURE_TYPES.has(type)) return true
  if (type === 'image/svg+xml') return false
  return /^(image|audio|video)\/[a-z0-9!#$&^_.+-]+$/.test(type) && !type.endsWith('+xml')
}

/**
 * Whether bytes detected as `detected` may be stored under the client's
 * `declared` type. Identity (after normalisation) always is; so is a ZIP-based
 * office document declared as a plain ZIP. A client that declared nothing
 * specific (`application/octet-stream`, or no type) is promoted to what the
 * bytes are only when that is an inert format ({@link isInertType}): an HTML
 * page, an SVG or an executable sent as "some bytes" is refused, never
 * relabelled into a type a browser would render or run. Storing one of those
 * takes declaring it — and the allowlist then judges that declared type.
 * Everything else is a disguise.
 */
export function isCompatibleType(declared: string, detected: string): boolean {
  const d = normalizeContentType(declared)
  if (d === detected) return true
  if (d === 'application/octet-stream' || d === '') return isInertType(detected)
  if (d === 'application/zip' && ZIP_DOCUMENTS.has(detected)) return true
  return false
}

/** Whether `declared` is a type the built-in sniffer can verify — so bytes that don't match it are a lie. */
export function isSignatureType(declared: string): boolean {
  return SIGNATURE_TYPES.has(normalizeContentType(declared))
}
