import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { Disk, StorageFileNotFoundError, StorageTooLargeError } from '@basaltkit/storage'
import { S3StorageDriver, type S3DriverOptions } from '../src/index.js'

const base = {
  bucket: 'test-bucket',
  region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
} satisfies S3DriverOptions

/** Replaces the client transport: every command is recorded, never sent. */
function mockSend(reply: (command: unknown) => unknown = () => ({})) {
  const sent: unknown[] = []
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    sent.push(command)
    return reply(command) as never
  })
  return sent
}

const notFound = () => {
  const error = new Error('NoSuchKey') as Error & { name: string }
  error.name = 'NoSuchKey'
  return error
}

const read = async (stream: Readable): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString()
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('S3StorageDriver.putStream (BK-019)', () => {
  it('forwards the stream to PutObject when the length is known — nothing is buffered', async () => {
    const sent = mockSend()
    const driver = new S3StorageDriver(base)
    const body = Readable.from([Buffer.from('abcde')])
    await driver.putStream('a.txt', body, { contentType: 'text/plain', contentLength: 5 })
    const command = sent[0] as PutObjectCommand
    expect(command).toBeInstanceOf(PutObjectCommand)
    expect(command.input.ContentLength).toBe(5)
    expect(command.input.ContentType).toBe('text/plain')
    // The SDK reads a relay the stream is piped into, so a failing source can
    // never reach the SDK's own body streams (G10); it is still a stream.
    expect(command.input.Body).toBeInstanceOf(Readable)
    expect(command.input.Body).not.toBe(body)
  })

  it('uploads an unknown-length stream through lib-storage instead of refusing it (BK-021)', async () => {
    const sent = mockSend()
    const driver = new S3StorageDriver(base)
    await driver.putStream('a.txt', Readable.from(['x']), { contentType: 'text/plain' })
    // One byte does not fill a part, so the multipart uploader sends it as a
    // single PutObject. STORAGE_STREAM_LENGTH_REQUIRED survives only when the
    // optional peer is absent — see multipart-missing.test.ts.
    expect(sent).toHaveLength(1)
    expect(sent[0]).toBeInstanceOf(PutObjectCommand)
    expect((sent[0] as PutObjectCommand).input.ContentType).toBe('text/plain')
  })

  it('does not buffer up to maxBytes when the length is unknown: a body under one part is one PutObject of that part', async () => {
    const sent = mockSend()
    const driver = new S3StorageDriver(base)
    await driver.putStream('a.txt', Readable.from([Buffer.from('ab'), Buffer.from('cd')]), {
      contentType: 'text/plain',
      maxBytes: 1024,
    })
    // lib-storage reads at most one part (5 MiB) before it decides; `maxBytes`
    // is a limit enforced by the Disk, never the size of a buffer here.
    expect(sent).toHaveLength(1)
    const command = sent[0] as PutObjectCommand
    expect(command).toBeInstanceOf(PutObjectCommand)
    expect(Buffer.from(command.input.Body as Uint8Array).toString()).toBe('abcd')
  })

  it('aborts mid-stream past maxBytes and sends nothing', async () => {
    const sent = mockSend()
    const disk = new Disk('uploads', new S3StorageDriver(base), { scope: null })
    const source = Readable.from(Array.from({ length: 10 }, () => Buffer.alloc(40)))
    await expect(disk.putStream('big.bin', source, { contentType: 'application/octet-stream', maxBytes: 100 })).rejects.toBeInstanceOf(
      StorageTooLargeError,
    )
    expect(sent).toHaveLength(0)
    expect(source.destroyed).toBe(true)
  })

  it('applies the tenant prefix and the configured server-side encryption', async () => {
    const sent = mockSend()
    const disk = new Disk('uploads', new S3StorageDriver({ ...base, serverSideEncryption: 'AES256' }), { scope: () => 'tenants/acme' })
    await disk.putStream('a.txt', Readable.from(['x']), { contentType: 'text/plain', contentLength: 1 })
    const command = sent[0] as PutObjectCommand
    expect(command.input.Key).toBe('tenants/acme/a.txt')
    expect(command.input.ServerSideEncryption).toBe('AES256')
  })
})

describe('S3StorageDriver.getStream (BK-019)', () => {
  it('returns the GetObject body as a Node Readable', async () => {
    mockSend(() => ({ Body: Readable.from([Buffer.from('hello s3')]) }))
    const driver = new S3StorageDriver(base)
    expect(await read(await driver.getStream('a.txt'))).toBe('hello s3')
  })

  it('wraps a web ReadableStream body', async () => {
    mockSend(() => ({ Body: ReadableStream.from([new Uint8Array(Buffer.from('web body'))]) }))
    const driver = new S3StorageDriver(base)
    expect(await read(await driver.getStream('a.txt'))).toBe('web body')
  })

  it('throws StorageFileNotFoundError for a missing key', async () => {
    mockSend(() => {
      throw notFound()
    })
    const driver = new S3StorageDriver(base)
    await expect(driver.getStream('missing')).rejects.toBeInstanceOf(StorageFileNotFoundError)
  })
})

describe('S3StorageDriver.copy (BK-019)', () => {
  it('sends CopyObject with an encoded CopySource — the bytes never reach this process', async () => {
    const sent = mockSend()
    const driver = new S3StorageDriver(base)
    await driver.copy('drafts/a b.pdf', 'final/a b.pdf')
    const command = sent[0] as CopyObjectCommand
    expect(command).toBeInstanceOf(CopyObjectCommand)
    expect(command.input.Bucket).toBe('test-bucket')
    expect(command.input.Key).toBe('final/a b.pdf')
    expect(command.input.CopySource).toBe(encodeURIComponent('test-bucket/drafts/a b.pdf'))
    expect(command.input.MetadataDirective).toBeUndefined()
  })

  it('replaces the metadata when a content type is given', async () => {
    const sent = mockSend()
    await new S3StorageDriver(base).copy('a', 'b', { contentType: 'application/pdf' })
    const command = sent[0] as CopyObjectCommand
    expect(command.input.ContentType).toBe('application/pdf')
    expect(command.input.MetadataDirective).toBe('REPLACE')
  })

  it('scopes both keys to the tenant through the Disk facade', async () => {
    const sent = mockSend()
    const disk = new Disk('uploads', new S3StorageDriver(base), { scope: () => 'tenants/acme' })
    await disk.copy('drafts/a.pdf', 'final/a.pdf')
    const command = sent[0] as CopyObjectCommand
    expect(command.input.Key).toBe('tenants/acme/final/a.pdf')
    expect(command.input.CopySource).toBe(encodeURIComponent('test-bucket/tenants/acme/drafts/a.pdf'))
  })

  it('throws StorageFileNotFoundError when the source is missing', async () => {
    mockSend(() => {
      throw notFound()
    })
    await expect(new S3StorageDriver(base).copy('missing', 'b')).rejects.toBeInstanceOf(StorageFileNotFoundError)
  })
})

describe('S3StorageDriver.stat (BK-019)', () => {
  it('maps HeadObject onto the shared stat shape', async () => {
    const lastModified = new Date('2026-09-01T10:00:00Z')
    const sent = mockSend(() => ({ ContentLength: 4096, ContentType: 'application/pdf', ETag: '"abc"', LastModified: lastModified }))
    const stat = await new S3StorageDriver(base).stat('a.pdf')
    expect(sent[0]).toBeInstanceOf(HeadObjectCommand)
    expect(stat).toEqual({ size: 4096, contentType: 'application/pdf', etag: '"abc"', lastModified })
  })

  it('throws StorageFileNotFoundError for a missing key', async () => {
    mockSend(() => {
      const error = new Error('NotFound') as Error & { $metadata: { httpStatusCode: number } }
      error.$metadata = { httpStatusCode: 404 }
      throw error
    })
    await expect(new S3StorageDriver(base).stat('missing')).rejects.toBeInstanceOf(StorageFileNotFoundError)
  })

  it('is reachable from the Disk facade, tenant-scoped', async () => {
    const sent = mockSend(() => ({ ContentLength: 1 }))
    const disk = new Disk('uploads', new S3StorageDriver(base), { scope: () => 'tenants/acme' })
    expect((await disk.stat('a.pdf')).size).toBe(1)
    expect((sent[0] as GetObjectCommand).input.Key).toBe('tenants/acme/a.pdf')
  })
})

describe('S3StorageDriver.list behind the Disk contract (audit: files/storage item 7)', () => {
  it('returns scope-relative keys, and a prefix never matches a sibling that merely starts the same', async () => {
    // ListObjectsV2 matches `Prefix` as a plain string and returns full keys.
    const keys = ['tenants/acme/docs/1.txt', 'tenants/acme/docs2/x.txt', 'tenants/acme2/docs/1.txt']
    const sent = mockSend((command) => {
      const prefix = (command as ListObjectsV2Command).input.Prefix ?? ''
      return { Contents: keys.filter((key) => key.startsWith(prefix)).map((Key) => ({ Key })) }
    })
    const disk = new Disk('uploads', new S3StorageDriver(base), { scope: () => 'tenants/acme' })
    expect(await disk.list('docs')).toEqual(['docs/1.txt'])
    expect(await disk.list()).toEqual(['docs/1.txt', 'docs2/x.txt'])
    expect((sent[0] as ListObjectsV2Command).input.Prefix).toBe('tenants/acme/docs')
    const central = new Disk('uploads', new S3StorageDriver(base), { scope: null })
    expect(await central.list('tenants/acme')).toEqual(['tenants/acme/docs/1.txt', 'tenants/acme/docs2/x.txt'])
  })
})
