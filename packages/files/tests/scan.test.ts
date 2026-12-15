import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

import {
  Files,
  FileNotScannedError,
  MemoryFileStore,
  clamavScanner,
  isCompatibleType,
  isSignatureType,
  parseClamdReply,
  scanFile,
  type FileScanner,
} from '../src/index.js'
import { fakeDisk } from './fixtures.js'

const png = Buffer.from('fake-png-bytes')

/** A tiny clamd: reads a zINSTREAM, answers what `verdict(bytes)` says. */
function fakeClamd(verdict: (bytes: Buffer) => string): Promise<{ server: Server; port: number; seen: Buffer[] }> {
  const seen: Buffer[] = []
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0)
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data])
      const command = 'zINSTREAM\0'
      if (buffer.length < command.length) return
      let offset = command.length
      const chunks: Buffer[] = []
      for (;;) {
        if (buffer.length < offset + 4) return
        const size = buffer.readUInt32BE(offset)
        if (size === 0) break
        if (buffer.length < offset + 4 + size) return
        chunks.push(buffer.subarray(offset + 4, offset + 4 + size))
        offset += 4 + size
      }
      const bytes = Buffer.concat(chunks)
      seen.push(bytes)
      socket.end(`${verdict(bytes)}\0`)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port, seen })))
}

let server: Server | undefined
afterEach(() => {
  server?.close()
  server = undefined
})

describe('LexFirma E10 · type helpers are public', () => {
  it('exports isCompatibleType and isSignatureType', () => {
    expect(isCompatibleType('image/png', 'image/png')).toBe(true)
    expect(isCompatibleType('image/png', 'application/pdf')).toBe(false)
    expect(isSignatureType('application/pdf')).toBe(true)
  })
})

describe('LexFirma E10 · clamavScanner', () => {
  it('parses the three kinds of clamd reply', () => {
    expect(parseClamdReply('stream: OK\0')).toEqual({ clean: true })
    expect(parseClamdReply('stream: Eicar-Test-Signature FOUND\0')).toEqual({ clean: false, detail: 'Eicar-Test-Signature' })
    expect(() => parseClamdReply('INSTREAM size limit exceeded. ERROR\0')).toThrow(/could not scan/)
  })

  it('streams the bytes in chunks and reads the verdict', async () => {
    const clamd = await fakeClamd((bytes) => (bytes.includes('EICAR') ? 'stream: Eicar FOUND' : 'stream: OK'))
    server = clamd.server
    const scanner = clamavScanner({ port: clamd.port, chunkSize: 3 })
    const record = {} as never
    expect(await scanner.scan(png, record)).toEqual({ clean: true })
    expect(clamd.seen[0]).toEqual(png)
    expect(await scanner.scan(Buffer.from('xx EICAR xx'), record)).toEqual({ clean: false, detail: 'Eicar' })
  })

  it('a daemon that is not there is a failure, never a clean verdict', async () => {
    const scanner = clamavScanner({ port: 1, timeoutMs: 2000 })
    await expect(scanner.scan(png, {} as never)).rejects.toThrow()
  })
})

describe('LexFirma E10 · scanFile and filesPlugin({ scanner })', () => {
  it('scanFile reads past the quarantine and records the verdict', async () => {
    const { disk } = fakeDisk()
    const files = new Files({ disk, store: new MemoryFileStore(), requireScan: true })
    const record = await files.upload(png, { name: 'a.png', contentType: 'image/png', tenantId: 'acme' })
    const scanner: FileScanner = { scan: async () => ({ clean: true }) }
    const scanned = await scanFile(files, scanner, record.id, 'acme')
    expect(scanned.scannedAt).toBeTypeOf('number')
    expect((await files.download(record.id, 'acme')).content).toEqual(png)
  })

  it('a scanner that throws leaves the file quarantined and emits file:scan-failed', async () => {
    const { filesPlugin, FILES } = await import('../src/index.js')
    const { createApp } = await import('@basaltkit/core')
    const { disk } = fakeDisk()
    const failures: unknown[] = []
    const app = await createApp({
      plugins: [
        filesPlugin({
          disk,
          store: new MemoryFileStore(),
          requireScan: true,
          scanner: { scan: async () => { throw new Error('clamd down') } },
        }),
      ],
    }).boot()
    app.hooks.on('file:scan-failed', ({ error }) => void failures.push(error))
    const files = app.container.get(FILES)
    const record = await files.upload(png, { name: 'a.png', contentType: 'image/png' })
    expect(failures).toHaveLength(1)
    await expect(files.download(record.id)).rejects.toBeInstanceOf(FileNotScannedError)
    await app.shutdown()
  })

  it('a clean scanner releases the upload on its own', async () => {
    const { filesPlugin, FILES } = await import('../src/index.js')
    const { createApp } = await import('@basaltkit/core')
    const { disk } = fakeDisk()
    const app = await createApp({
      plugins: [filesPlugin({ disk, store: new MemoryFileStore(), requireScan: true, scanner: { scan: async () => ({ clean: true }) } })],
    }).boot()
    const files = app.container.get(FILES)
    const record = await files.upload(png, { name: 'a.png', contentType: 'image/png' })
    expect((await files.download(record.id)).content).toEqual(png)
    await app.shutdown()
  })
})

