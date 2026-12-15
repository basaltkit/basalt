import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { HookBus } from '@basaltkit/core'
import { FileIntegrityError, Files } from '../src/index.js'
import { fakeDisk } from './fixtures.js'

const read = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks)
}

async function setup(verifyDownloads?: boolean) {
  const { driver, disk } = fakeDisk()
  const hooks = new HookBus()
  const failures: string[] = []
  hooks.on('file:integrity-failed', ({ file, actual }) => {
    failures.push(`${file.id}:${actual.slice(0, 8)}`)
  })
  const files = new Files({ disk, hooks, ...(verifyDownloads !== undefined ? { verifyDownloads } : {}) })
  const record = await files.upload(Buffer.from('%PDF-1.7 original'), { name: 'a.pdf', contentType: 'application/pdf', tenantId: 'acme' })
  const tamper = () => {
    for (const key of driver.files.keys()) if (key.endsWith(record.path)) driver.files.set(key, Buffer.from('%PDF-1.7 tampered'))
  }
  return { files, record, tamper, failures }
}

describe('download integrity', () => {
  it('serves untouched bytes with verification on', async () => {
    const { files, record } = await setup(true)
    expect((await files.download(record.id, 'acme')).content.toString()).toBe('%PDF-1.7 original')
    expect((await read((await files.downloadStream(record.id, 'acme')).stream)).toString()).toBe('%PDF-1.7 original')
    expect(await files.verify(record.id, 'acme')).toMatchObject({ status: 'ok' })
  })

  it('refuses altered bytes: buffered throws, streamed breaks at the end, verify reports', async () => {
    const { files, record, tamper, failures } = await setup(true)
    tamper()
    const error = await files.download(record.id, 'acme').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(FileIntegrityError)
    expect(error).toMatchObject({ code: 'FILE_INTEGRITY_FAILED', status: 500, expected: record.checksum })
    await expect(read((await files.downloadStream(record.id, 'acme')).stream)).rejects.toBeInstanceOf(FileIntegrityError)
    expect(await files.verify(record.id, 'acme')).toMatchObject({ status: 'mismatch', expected: record.checksum })
    expect(failures).toHaveLength(3)
  })

  it('is off by default and per call', async () => {
    const { files, record, tamper } = await setup()
    tamper()
    expect((await files.download(record.id, 'acme')).content.toString()).toBe('%PDF-1.7 tampered')
    await expect(files.download(record.id, 'acme', { verify: true })).rejects.toBeInstanceOf(FileIntegrityError)
  })
})
