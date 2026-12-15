import { describe, expect, it } from 'vitest'
import { createApp } from '@basaltkit/core'
import {
  FILES,
  FileRejectedInfectedError,
  FileScanUnavailableError,
  Files,
  filesPlugin,
  MemoryFileStore,
  type FileScanner,
} from '../src/index.js'
import { fakeDisk } from './fixtures.js'

const eicar: FileScanner = { scan: async (content) => (content.toString().includes('EICAR') ? { clean: false, detail: 'Eicar-Test-Signature' } : { clean: true }) }
const down: FileScanner = { scan: async () => { throw new Error('clamd down') } }

async function boot(scanner: FileScanner, extra: { requireScan?: boolean } = {}) {
  const fixture = fakeDisk()
  const store = new MemoryFileStore()
  const app = await createApp({ plugins: [filesPlugin({ disk: fixture.disk, store, scanner, ...extra })] }).boot()
  const events: string[] = []
  for (const name of ['file:uploaded', 'file:deleted', 'file:scanned', 'file:scan-failed'] as const) app.hooks.on(name, () => void events.push(name))
  return { app, files: app.container.get(FILES), store, fixture, events }
}

describe("upload({ scan: 'reject' }) — the scan decides the upload (LexFirma E23)", () => {
  it('a clean file is stored and returned with its verdict', async () => {
    const { app, files, events } = await boot(eicar)
    const record = await files.upload(Buffer.from('hello'), { name: 'a.txt', contentType: 'text/plain', scan: 'reject' })
    expect(record.metadata?.['scan']).toEqual({ clean: true })
    expect(record.scannedAt).toBeTypeOf('number')
    expect(events).toEqual(['file:scanned', 'file:uploaded'])
    await app.shutdown()
  })

  it('an infected file throws 422 and leaves neither record nor bytes', async () => {
    const { app, files, store, fixture, events } = await boot(eicar)
    const error = await files.upload(Buffer.from('X5O!EICAR'), { name: 'a.txt', contentType: 'text/plain', scan: 'reject' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(FileRejectedInfectedError)
    expect(error).toMatchObject({ status: 422, code: 'FILE_INFECTED' })
    expect(await store.list('@single')).toEqual([])
    expect(fixture.driver.files.size).toBe(0)
    expect(events).not.toContain('file:uploaded')
    expect(events).not.toContain('file:deleted')
    await app.shutdown()
  })

  it('a scanner that cannot judge throws 503 and keeps nothing', async () => {
    const { app, files, store, fixture, events } = await boot(down)
    await expect(files.upload(Buffer.from('x'), { name: 'a.txt', contentType: 'text/plain', scan: 'reject' })).rejects.toBeInstanceOf(FileScanUnavailableError)
    expect(await store.list('@single')).toEqual([])
    expect(fixture.driver.files.size).toBe(0)
    expect(events).toEqual(['file:scan-failed'])
    await app.shutdown()
  })

  it('needs a scanner; an unknown mode is refused', async () => {
    const f = new Files({ disk: fakeDisk().disk, store: new MemoryFileStore() })
    await expect(f.upload(Buffer.from('x'), { name: 'a.txt', contentType: 'text/plain', scan: 'reject' })).rejects.toThrow(/needs a scanner/)
    await expect(f.upload(Buffer.from('x'), { name: 'a.txt', contentType: 'text/plain', scan: 'nope' as 'skip' })).rejects.toThrow(/scan must be/)
  })
})

describe("upload({ scan: 'skip' }) — bytes the server produced", () => {
  it('is not scanned, and is served under requireScan', async () => {
    let scanned = 0
    const counting: FileScanner = { scan: async () => { scanned++; throw new Error('clamd down') } }
    const { app, files } = await boot(counting, { requireScan: true })
    const record = await files.upload(Buffer.from('%PDF sealed'), { name: 'sealed.pdf', contentType: 'application/pdf', scan: 'skip' })
    expect(scanned).toBe(0)
    expect(record.metadata?.['scan']).toEqual({ clean: true, detail: 'skipped' })
    expect((await files.download(record.id)).content.toString()).toBe('%PDF sealed')
    await app.shutdown()
  })
})

describe('the default mode returns the record with its verdict', () => {
  it('an infected file is kept (and quarantined), the returned record says so', async () => {
    const { app, files, events } = await boot(eicar, { requireScan: true })
    const record = await files.upload(Buffer.from('X5O!EICAR'), { name: 'a.txt', contentType: 'text/plain' })
    expect(record.metadata?.['scan']).toEqual({ clean: false, detail: 'Eicar-Test-Signature' })
    expect(events).toEqual(['file:uploaded', 'file:scanned'])
    await expect(files.download(record.id)).rejects.toMatchObject({ status: 403 })
    await app.shutdown()
  })
})

describe("requireScan: { since: 'scanner' } — no date for the app to keep", () => {
  it('serves files stored before there was a scanner; gates every upload made with one', async () => {
    const disk = fakeDisk().disk
    const store = new MemoryFileStore()
    const before = new Files({ disk, store })
    const old = await before.upload(Buffer.from('old'), { name: 'a.txt', contentType: 'text/plain' })

    const failing: FileScanner = { scan: async () => { throw new Error('clamd down') } }
    const after = new Files({ disk, store, scanner: failing, requireScan: { since: 'scanner' } })
    expect((await after.download(old.id)).content.toString()).toBe('old')
    const fresh = await after.upload(Buffer.from('new'), { name: 'b.txt', contentType: 'text/plain' })
    expect(fresh.metadata?.['scan']).toEqual({ pending: true })
    await expect(after.download(fresh.id)).rejects.toMatchObject({ status: 423 })
    // A later scan of an old file that finds it infected stops it being served.
    await after.markScanned(old.id, { clean: false, detail: 'Eicar' })
    await expect(after.download(old.id)).rejects.toMatchObject({ status: 403 })
  })

  it('needs a scanner', () => {
    expect(() => new Files({ disk: fakeDisk().disk, requireScan: { since: 'scanner' } })).toThrow(/needs a scanner/)
  })
})
