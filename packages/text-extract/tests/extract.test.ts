import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { detectFormat, docxToText, extractText, odtToText, rtfToText } from '../src/index.js'

/** A real one-page-per-entry PDF, Helvetica, with a correct xref table. */
function pdf(pages: string[]): Buffer {
  const objects: string[] = []
  const add = (body: string): number => objects.push(body)
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('PAGES')
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const kids: number[] = []
  for (const text of pages) {
    const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`
    const content = add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`)
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`))
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out)
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

/** A minimal ZIP (deflate), enough for a .docx/.odt. */
function zip(entries: Record<string, string | Buffer>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, value] of Object.entries(entries)) {
    const raw = Buffer.isBuffer(value) ? value : Buffer.from(value)
    const data = deflateRawSync(raw)
    const nameBuf = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBuf, data)
    centrals.push(central, nameBuf)
    offset += 30 + nameBuf.length + data.length
  }
  const dir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(dir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, eocd])
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const docxXml = (paragraphs: string[]) =>
  `<w:document><w:body>${paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`

describe('extractText', () => {
  it('reads a PDF page by page, in a worker', async () => {
    const r = await extractText({ content: pdf(['Contrato de arrendamento entre as partes', 'Segunda pagina com a clausula penal']), contentType: 'application/pdf' })
    expect(r.status).toBe('extracted')
    expect(r.pages).toBe(2)
    expect(r.parts.map((p) => [p.kind, p.number])).toEqual([['page', 1], ['page', 2]])
    expect(r.parts[0]!.text).toContain('Contrato de arrendamento')
    expect(r.parts[1]!.text).toContain('clausula penal')
  })

  it('stops at maxPages and says so', async () => {
    const r = await extractText({ content: pdf(['Primeira pagina com bastante texto', 'Segunda pagina com bastante texto']), contentType: 'application/pdf' }, { maxPages: 1 })
    expect(r.parts).toHaveLength(1)
    expect(r.pages).toBe(2)
    expect(r.note).toMatch(/first 1 of 2/)
  })

  it('a PDF with almost no text is no_text (a scan); a broken PDF is failed, never a throw', async () => {
    expect((await extractText({ content: pdf(['7']), contentType: 'application/pdf' })).status).toBe('no_text')
    const broken = await extractText({ content: Buffer.from('%PDF-1.4 garbage'), contentType: 'application/pdf' })
    expect(broken.status).toBe('failed')
  })

  it('the time ceiling terminates the worker', async () => {
    const r = await extractText({ content: pdf(['Uma pagina qualquer com texto']), contentType: 'application/pdf' }, { timeoutMs: 1 })
    expect(r.status).toBe('too_large')
    expect(r.note).toMatch(/longer than 1 ms/)
  })

  it('reads a DOCX and an ODT through the ZIP reader, by type or by extension', async () => {
    const docx = zip({ '[Content_Types].xml': '<x/>', 'word/document.xml': docxXml(['Primeiro paragrafo', 'Tom &amp; Jerry']) })
    const r = await extractText({ content: docx, contentType: DOCX })
    expect(r.status).toBe('extracted')
    expect(r.parts[0]!.text).toBe('Primeiro paragrafo\nTom & Jerry')
    expect((await extractText({ content: docx, contentType: 'application/octet-stream', name: 'peticao.DOCX' })).status).toBe('extracted')
    const odt = zip({ 'content.xml': '<office:document><office:body><text:h>Titulo</text:h><text:p>Corpo<text:s text:c="2"/>aqui</text:p></office:body></office:document>' })
    const o = await extractText({ content: odt, contentType: 'application/vnd.oasis.opendocument.text' })
    expect(o.parts[0]!.text).toBe('Titulo\nCorpo  aqui')
  })

  it('a decompression bomb is too_large, not 4 GB of memory', async () => {
    const bomb = zip({ 'word/document.xml': Buffer.alloc(20 * 1024 * 1024, 0x61) })
    expect(bomb.length).toBeLessThan(100_000)
    const r = await extractText({ content: bomb, contentType: DOCX }, { maxChars: 100_000 })
    expect(r.status).toBe('too_large')
  })

  it('maxBytes is checked first; text is decoded as UTF-8 or Windows-1252 and chunked', async () => {
    expect((await extractText({ content: Buffer.alloc(11), contentType: 'text/plain' }, { maxBytes: 10 })).status).toBe('too_large')
    const latin = await extractText({ content: Buffer.from([0x63, 0x61, 0x66, 0xe9]), contentType: 'text/plain' })
    expect(latin.parts[0]!.text).toBe('café')
    const long = await extractText({ content: Buffer.from(('palavra '.repeat(50) + '\n').repeat(40)), contentType: 'text/plain' }, { chunkSize: 1000 })
    expect(long.parts.length).toBeGreaterThan(5)
    expect(long.parts.every((p) => p.kind === 'chunk' && p.text.length <= 1000)).toBe(true)
  })

  it('images need OCR; unknown formats are unsupported', async () => {
    expect((await extractText({ content: Buffer.from('x'), contentType: 'image/png' })).status).toBe('no_text')
    expect((await extractText({ content: Buffer.from('x'), contentType: 'application/zip' })).status).toBe('unsupported')
  })

  it('rejects a non-positive limit', async () => {
    await expect(extractText({ content: Buffer.from('x'), contentType: 'text/plain' }, { maxChars: 0 })).rejects.toThrow(TypeError)
  })
})

describe('converters', () => {
  it('RTF: skips destinations, decodes \\\'xx and \\u', () => {
    const rtf = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}{\*\generator Word;}Caf\'e9 \u233? fim\par linha}`
    expect(rtfToText(rtf)).toBe('Café é fim\nlinha')
  })

  it('DOCX: tabs and breaks', () => {
    expect(docxToText('<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t></w:r></w:p>')).toBe('a\tb\nc')
  })

  it('detectFormat', () => {
    expect(detectFormat('application/pdf; charset=binary')).toBe('pdf')
    expect(detectFormat('application/octet-stream', 'a.md')).toBe('text')
    expect(detectFormat('text/rtf')).toBe('rtf')
  })
})

describe('converters on hostile input (linear, no tag stripping)', () => {
  it('many unterminated tags finish quickly', () => {
    const evil = '<w:t\t'.repeat(50_000)
    const t0 = Date.now()
    docxToText(evil)
    odtToText(evil)
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('markup never comes out as text; escaped text stays escaped-decoded', () => {
    expect(docxToText('<w:p><w:r><w:t>a &lt;b&gt;</w:t></w:r><w:r><w:t/></w:r></w:p>')).toBe('a <b>')
    expect(odtToText('<office:body><text:p>x<script>y</script></text:p></office:body>')).toBe('xy\n')
  })
})
