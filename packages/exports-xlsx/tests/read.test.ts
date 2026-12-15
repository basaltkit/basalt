import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { defineExport, defineImport, Exports, readImport } from '@basaltkit/exports'
import { createXlsxFormatter, readXlsx, XlsxReadError, xlsxFormatter } from '../src/index.js'

/** A DEFLATE zip writer for fixtures (the package's own writer uses STORE). */
function zipDeflate(files: Record<string, string | Buffer>): Buffer {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content)
    const packed = deflateRawSync(data)
    const nameBuf = Buffer.from(name)
    const h = Buffer.alloc(30)
    h.writeUInt32LE(0x04034b50, 0)
    h.writeUInt16LE(20, 4)
    h.writeUInt16LE(8, 8)
    h.writeUInt32LE(packed.length, 18)
    h.writeUInt32LE(data.length, 22)
    h.writeUInt16LE(nameBuf.length, 26)
    local.push(h, nameBuf, packed)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(20, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt16LE(8, 10)
    c.writeUInt32LE(packed.length, 20)
    c.writeUInt32LE(data.length, 24)
    c.writeUInt16LE(nameBuf.length, 28)
    c.writeUInt32LE(offset, 42)
    central.push(c, nameBuf)
    offset += 30 + nameBuf.length + packed.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(central.length / 2, 8)
  end.writeUInt16LE(central.length / 2, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, dir, end])
}

const workbook = (sheetXml: string, extra: Record<string, string> = {}) =>
  zipDeflate({
    'xl/workbook.xml':
      '<workbook xmlns:r="r"><sheets><sheet name="Resumo" sheetId="1" r:id="rId1"/><sheet name="Clientes &amp; Co" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>NIF</t></si><si><t>Nome</t></si><si><r><t>AC</t></r><r><t>ME &amp; filhos</t></r></si></sst>',
    'xl/styles.xml':
      '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="&quot;Kz&quot; #,##0.00"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': sheetXml,
    ...extra,
  })

const sheet2 =
  '<worksheet><sheetData>' +
  '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Avença</t></is></c><c r="D1" t="inlineStr"><is><t>Desde</t></is></c></row>' +
  '<row r="3"><c r="A3"><v>5000</v></c><c r="B3" t="s"><v>2</v></c><c r="C3" s="2"><v>1250.5</v></c><c r="D3" s="1"><v>46053</v></c></row>' +
  '<row r="4"><c r="A4" t="str"><f>A3+1</f><v>5001</v></c><c r="B4" t="inlineStr"><is><t>Beta</t></is></c></row>' +
  '<row r="5"/>' +
  '</sheetData></worksheet>'

describe('readXlsx', () => {
  it('reads strings, numbers, dates and formulas, sparse cells and sheet choice', () => {
    const sheet = readXlsx(workbook(sheet2), { sheet: 'Clientes & Co' })
    expect(sheet.sheets).toEqual(['Resumo', 'Clientes & Co'])
    expect(sheet.records).toEqual([
      { line: 1, cells: ['NIF', 'Nome', 'Avença', 'Desde'], typed: [false, false, false, false] },
      { line: 3, cells: ['5000', 'ACME & filhos', '1250.5', '2026-01-31'], typed: [true, false, true, true] },
      { line: 4, cells: ['5001', 'Beta', '', ''], typed: [false, false, false, false] },
    ])
    expect(readXlsx(workbook(sheet2)).name).toBe('Resumo')
  })

  it('reads time-formatted cells as HH:MM:SS, not as a date (LexFirma round 4)', () => {
    const styles =
      '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="h:mm"/><numFmt numFmtId="165" formatCode="[h]:mm:ss"/><numFmt numFmtId="166" formatCode="dd/mm/yyyy hh:mm"/></numFmts>' +
      '<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="20"/><xf numFmtId="166"/></cellXfs></styleSheet>'
    const sheet =
      '<worksheet><sheetData><row r="1">' +
      '<c r="A1" s="1"><v>0.0625</v></c><c r="B1" s="2"><v>1.5</v></c><c r="C1" s="3"><v>0.75</v></c><c r="D1" s="4"><v>46053.5</v></c>' +
      '</row></sheetData></worksheet>'
    const read = readXlsx(workbook(sheet, { 'xl/styles.xml': styles }), { sheet: 'Clientes & Co' })
    expect(read.records[0]!.cells).toEqual(['01:30:00', '36:00:00', '18:00:00', '2026-01-31T12:00:00.000Z'])
  })

  it('feeds readImport, typed cells read canonically under a comma-decimal locale', async () => {
    const clients = defineImport<{ nif: string; name: string; fee: number | null; since: Date | null }>({
      name: 'clients',
      locale: { decimal: ',', date: 'dd/mm/yyyy' },
      columns: [
        { key: 'nif', headers: ['NIF'], required: true },
        { key: 'name', headers: ['Nome'], required: true },
        { key: 'fee', headers: ['Avença'], parse: 'decimal' },
        { key: 'since', headers: ['Desde'], parse: 'date' },
      ],
    })
    const { rows, errors } = await readImport(clients, readXlsx(workbook(sheet2), { sheet: 1 }))
    expect(errors).toEqual([])
    expect(rows).toEqual([
      { line: 3, value: { nif: '5000', name: 'ACME & filhos', fee: 1250.5, since: new Date(Date.UTC(2026, 0, 31)) } },
      { line: 4, value: { nif: '5001', name: 'Beta', fee: null, since: null } },
    ])
  })

  it('round-trips the package’s own .xlsx export', async () => {
    const def = defineExport<{ name: string; price: number; due: Date }>({
      name: 'orders',
      columns: [
        { header: 'Name', value: (r) => r.name },
        { header: 'Price', value: (r) => r.price, type: 'number' },
        { header: 'Due', value: (r) => r.due, type: 'date' },
      ],
    })
    const row = { name: 'Ada & Co', price: 29.5, due: new Date(Date.UTC(2026, 11, 15)) }
    // The plain formatter writes dates as ISO text; the configured one as native date cells.
    const plain = await new Exports({ formatters: [xlsxFormatter] }).run(def, [row], 'xlsx')
    expect(readXlsx(plain.content).records[1]!.cells).toEqual(['Ada & Co', '29.5', '2026-12-15T00:00:00.000Z'])
    const native = await new Exports({ formatters: [createXlsxFormatter()] }).run(def, [row], 'xlsx')
    expect(readXlsx(native.content).records[1]).toMatchObject({ cells: ['Ada & Co', '29.5', '2026-12-15'], typed: [false, true, true] })
  })

  it('refuses what is not a workbook, a missing sheet, and a zip bomb', () => {
    expect(() => readXlsx(Buffer.from('nope'))).toThrow(XlsxReadError)
    expect(() => readXlsx(zipDeflate({ 'a.txt': 'x' }))).toThrow(/not an \.xlsx/)
    expect(() => readXlsx(workbook(sheet2), { sheet: 'Nope' })).toThrow(/no sheet "Nope"/)
    const bomb = workbook(sheet2, { 'xl/worksheets/sheet2.xml': '<worksheet>' + ' '.repeat(2_000_000) + '</worksheet>' })
    try {
      readXlsx(bomb, { sheet: 1, maxEntryBytes: 1_000_000 })
      expect.unreachable()
    } catch (error) {
      expect((error as XlsxReadError).code).toBe('XLSX_TOO_LARGE')
    }
  })
})
