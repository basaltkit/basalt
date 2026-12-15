import { describe, expect, it } from 'vitest'
import { createApp } from '@basaltkit/core'
import {
  Files,
  FILES,
  FileNotScannedError,
  FileTypeMismatchError,
  filesPlugin,
  MemoryFileStore,
  scanFile,
  sniffContentType,
} from '../src/index.js'
import { fakeDisk } from './fixtures.js'

/** Stored ZIP entries with real bodies, and a central directory record at the end. */
function zipOf(entries: Array<[string, Buffer | string]>, central = true): Buffer {
  const parts: Buffer[] = []
  for (const [name, raw] of entries) {
    const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt32LE(body.length, 18)
    header.writeUInt32LE(body.length, 22)
    header.writeUInt16LE(Buffer.byteLength(name), 26)
    parts.push(header, Buffer.from(name), body)
  }
  if (central) parts.push(Buffer.from([0x50, 0x4b, 0x01, 0x02]), Buffer.alloc(42))
  parts.push(Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18))
  return Buffer.concat(parts)
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const ODT = 'application/vnd.oasis.opendocument.text'
const files = () => new Files({ disk: fakeDisk().disk, store: new MemoryFileStore(), validate: { sniff: true } })

describe('type detection: OpenDocument and large Office files (LexFirma round 3)', () => {
  it('recognises OpenDocument by its mimetype entry', async () => {
    const odt = zipOf([['mimetype', ODT], ['content.xml', '<office:document-content/>']])
    expect(sniffContentType(odt)).toBe(ODT)
    expect((await files().upload(odt, { name: 'peticao.odt', contentType: ODT, tenantId: 'acme' })).contentType).toBe(ODT)
    expect((await files().upload(odt, { name: 'a.zip', contentType: 'application/zip', tenantId: 'acme' })).contentType).toBe(ODT)
    // A plain ZIP is not an ODT.
    await expect(files().upload(zipOf([['readme.txt', 'x']]), { name: 'x.odt', contentType: ODT, tenantId: 'acme' })).rejects.toBeInstanceOf(FileTypeMismatchError)
  })

  it('keeps a DOCX whose parts lie past the sniff window, and still refuses a whole ZIP', async () => {
    const big = zipOf([['docProps/thumbnail.jpeg', Buffer.alloc(80 * 1024, 7)], ['[Content_Types].xml', '<Types/>'], ['word/document.xml', '<w:document/>']])
    expect((await files().upload(big, { name: 'contrato.docx', contentType: DOCX, tenantId: 'acme' })).contentType).toBe(DOCX)
    // Under the window, a ZIP seen whole with no Word parts is a disguise.
    const small = zipOf([['readme.txt', 'x']])
    await expect(files().upload(small, { name: 'x.docx', contentType: DOCX, tenantId: 'acme' })).rejects.toBeInstanceOf(FileTypeMismatchError)
  })
})

describe('requireScan: { since } and scanFailure: "delete"', () => {
  it('serves files stored before the gate, quarantines new ones', async () => {
    let now = 1_000
    const f = new Files({ disk: fakeDisk().disk, store: new MemoryFileStore(), requireScan: { since: 2_000 }, now: () => now })
    const old = await f.upload(Buffer.from('old'), { name: 'a.txt', contentType: 'text/plain', tenantId: 'acme' })
    now = 3_000
    const fresh = await f.upload(Buffer.from('new'), { name: 'b.txt', contentType: 'text/plain', tenantId: 'acme' })
    expect((await f.download(old.id, 'acme')).content.toString()).toBe('old')
    await expect(f.download(fresh.id, 'acme')).rejects.toBeInstanceOf(FileNotScannedError)
    // An old file a later scan found infected is not served.
    await scanFile(f, { scan: async () => ({ clean: false, detail: 'Eicar' }) }, old.id, 'acme')
    await expect(f.download(old.id, 'acme')).rejects.toMatchObject({ code: expect.stringMatching(/INFECTED/) })
  })

  it('deletes an upload the scanner could not judge', async () => {
    const app = await createApp({
      plugins: [filesPlugin({ disk: fakeDisk().disk, store: new MemoryFileStore(), scanner: { scan: async () => { throw new Error('clamd down') } }, scanFailure: 'delete' })],
    }).boot()
    const seen: Array<boolean | undefined> = []
    app.hooks.on('file:scan-failed', ({ deleted }) => void seen.push(deleted))
    const f = app.container.get(FILES)
    const record = await f.upload(Buffer.from('x'), { name: 'a.txt', contentType: 'text/plain' })
    expect(seen).toEqual([true])
    await expect(f.download(record.id)).rejects.toMatchObject({ status: 404 })
    await app.shutdown()
  })
})
