import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Disk, StorageContentLengthMismatchError } from '@basaltkit/storage'
import { S3StorageDriver, S3_MIN_PART_SIZE_BYTES } from '../src/index.js'
import { startFakeS3, type FakeS3 } from './fake-s3-server.js'

/**
 * G10: a `putStream` with a known length whose body fails mid-way used to
 * take the process down (an `error` event nobody listened for, on the source
 * and on the SDK's own chunked-encoding wrapper) or leave the call hanging.
 *
 * Everything here goes through the SDK's real transport against a real HTTP
 * server: mocking `client.send` skips the streams where the failure lived.
 */

const here = dirname(fileURLToPath(import.meta.url))
const credentials = { accessKeyId: 'a', secretAccessKey: 'b' }
const KB = 1024
const MiB = 1024 * KB

let s3: FakeS3 | undefined

afterEach(async () => {
  vi.unstubAllEnvs()
  await s3?.close()
  s3 = undefined
})

const driverFor = (server: FakeS3, extra: { serverSideEncryption?: 'AES256' } = {}) =>
  new S3StorageDriver({ bucket: 'b', endpoint: server.endpoint, credentials, ...extra })

/** Rejects with whatever `promise` rejects with, or fails the test if it settles otherwise within `ms`. */
async function rejection(promise: Promise<unknown>, ms = 5_000): Promise<unknown> {
  const outcome = await Promise.race([
    promise.then(
      () => ({ kind: 'resolved' as const }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    ),
    new Promise<{ kind: 'hung' }>((resolve) => setTimeout(resolve, ms, { kind: 'hung' })),
  ])
  if (outcome.kind !== 'rejected') throw new Error(`expected a rejection, got: ${outcome.kind}`)
  return outcome.error
}

/** Yields `first`, waits until the request is on the wire, then fails like a client that hung up. */
const failingAfter = (first: Buffer, message = 'client gone') =>
  Readable.from(
    (async function* () {
      yield first
      await new Promise((resolve) => setTimeout(resolve, 100))
      throw new Error(message)
    })(),
  )

/** Decodes an `aws-chunked` body (`<hex>[;ext]\r\n<data>\r\n … 0\r\n<trailers>`), the SDK's default framing. */
function unchunk(wire: Buffer): Buffer {
  const parts: Buffer[] = []
  let at = 0
  for (;;) {
    const lineEnd = wire.indexOf('\r\n', at)
    const size = Number.parseInt(wire.subarray(at, lineEnd).toString().split(';')[0] ?? '', 16)
    if (!size) return Buffer.concat(parts)
    parts.push(wire.subarray(lineEnd + 2, lineEnd + 2 + size))
    at = lineEnd + 2 + size + 2
  }
}

describe.each(['WHEN_SUPPORTED', 'WHEN_REQUIRED'])('putStream with a known length, checksum %s (G10)', (mode) => {
  beforeEach(() => {
    vi.stubEnv('AWS_REQUEST_CHECKSUM_CALCULATION', mode)
  })

  it('rejects a body SHORTER than declared with the Disk error, and stores nothing', async () => {
    s3 = await startFakeS3()
    const disk = new Disk('u', driverFor(s3), { scope: null })
    const error = await rejection(
      disk.putStream('a.bin', Readable.from([Buffer.alloc(100_000)]), { contentType: 'application/octet-stream', contentLength: 150_000 }),
    )
    expect(error).toBeInstanceOf(StorageContentLengthMismatchError)
    expect(s3.stored.size).toBe(0)
  })

  it('rejects a body LONGER than declared with the Disk error, and stores nothing', async () => {
    s3 = await startFakeS3()
    const disk = new Disk('u', driverFor(s3), { scope: null })
    const error = await rejection(
      disk.putStream('a.bin', Readable.from([Buffer.alloc(100_000)]), { contentType: 'application/octet-stream', contentLength: 50_000 }),
    )
    expect(error).toBeInstanceOf(StorageContentLengthMismatchError)
    expect(s3.stored.size).toBe(0)
  })

  it('rejects with the source\'s own error when it fails mid-body, cancels the request, destroys the source', async () => {
    s3 = await startFakeS3()
    const disk = new Disk('u', driverFor(s3), { scope: null })
    const source = failingAfter(Buffer.alloc(100_000))
    const error = await rejection(disk.putStream('a.bin', source, { contentType: 'application/octet-stream', contentLength: 200_000 }))
    expect((error as Error).message).toBe('client gone')
    expect(source.destroyed).toBe(true)
    expect(s3.stored.size).toBe(0)
    await vi.waitFor(() => expect(s3?.requests.at(-1)?.cancelled).toBe(true))
  })

  it('rejects with the source\'s error when it fails before the request reaches S3', async () => {
    s3 = await startFakeS3()
    const disk = new Disk('u', driverFor(s3), { scope: null })
    const source = Readable.from(
      (async function* () {
        yield Buffer.alloc(10)
        throw new Error('gone at once')
      })(),
    )
    const error = await rejection(disk.putStream('a.bin', source, { contentType: 'application/octet-stream', contentLength: 200_000 }))
    expect((error as Error).message).toBe('gone at once')
    expect(source.destroyed).toBe(true)
    expect(s3.stored.size).toBe(0)
  })

  /** A body S3 refuses long before it ends: the source is still open then. */
  const slowBody = () =>
    Readable.from(
      (async function* () {
        for (let i = 0; i < 400; i++) {
          yield Buffer.alloc(64 * KB)
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      })(),
    )

  it('keeps S3\'s own error (a 403 before the body) instead of an AbortError, and destroys the source', async () => {
    s3 = await startFakeS3({ denyBeforeBody: true })
    const source = slowBody()
    const error = await rejection(driverFor(s3).putStream('a.bin', source, { contentLength: 400 * 64 * KB }))
    expect((error as { name?: string }).name).toBe('AccessDenied')
    expect(source.destroyed).toBe(true)
  })

  it('a 403 in the middle of the body is reported as S3 or the network gave it, never as an AbortError', async () => {
    s3 = await startFakeS3({ denyOnFirstChunk: true })
    const source = slowBody()
    const error = await rejection(driverFor(s3).putStream('a.bin', source, { contentLength: 400 * 64 * KB }))
    // S3 closes the connection after refusing, so the 403 can lose the race
    // to the reset (the SDK calls that a TimeoutError). Either is S3's answer;
    // what must never happen is the driver's own cancellation taking its place.
    expect(['AccessDenied', 'TimeoutError']).toContain((error as { name?: string }).name)
    expect(source.destroyed).toBe(true)
    expect(s3.stored.size).toBe(0)
  })

  it('refuses a source that already failed, and one already destroyed, without sending anything', async () => {
    s3 = await startFakeS3()
    const driver = driverFor(s3)
    const failed = new Readable({ read() {} })
    failed.on('error', () => undefined)
    failed.destroy(new Error('already broken'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(((await rejection(driver.putStream('a.bin', failed, { contentLength: 1 }))) as Error).message).toBe(
      'already broken',
    )
    const closed = new Readable({ read() {} })
    closed.destroy()
    expect(
      ((await rejection(driver.putStream('a.bin', closed, { contentLength: 1 }))) as { code?: string }).code,
    ).toBe('ERR_STREAM_PREMATURE_CLOSE')
    expect(s3.requests).toHaveLength(0)
  })

  it('rejects when the source closes without `error` or `end`', async () => {
    s3 = await startFakeS3()
    const driver = driverFor(s3)
    const source = new Readable({ read() {} })
    source.push(Buffer.alloc(10_000))
    setTimeout(() => source.destroy(), 50)
    const error = await rejection(driver.putStream('a.bin', source, { contentLength: 20_000 }))
    expect((error as { code?: string }).code).toBe('ERR_STREAM_PREMATURE_CLOSE')
    expect(s3.stored.size).toBe(0)
  })

  it('still sends a good body whole: same bytes, ContentType, ContentLength, SSE, the scoped key', async () => {
    s3 = await startFakeS3()
    const disk = new Disk('u', driverFor(s3, { serverSideEncryption: 'AES256' }), { scope: () => 'org-7' })
    const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251))
    await disk.putStream('docs/a.bin', Readable.from([bytes.subarray(0, 30_000), bytes.subarray(30_000)]), {
      contentType: 'application/pdf',
      contentLength: bytes.length,
    })
    const put = s3.requests.find((request) => request.method === 'PUT')
    expect(put?.path).toMatch(/\/b\/org-7\/docs\/a\.bin$/)
    expect(put?.headers['content-type']).toBe('application/pdf')
    expect(put?.headers['x-amz-server-side-encryption']).toBe('AES256')
    const declared = put?.headers['x-amz-decoded-content-length'] ?? put?.headers['content-length']
    expect(Number(declared)).toBe(bytes.length)
    const wire = s3.stored.get(put?.path ?? '') ?? Buffer.alloc(0)
    const body = put?.headers['content-encoding']?.includes('aws-chunked') ? unchunk(wire) : wire
    expect(body.equals(bytes)).toBe(true)
  })
})

describe('putStream with a known length — process safety and memory (G10)', () => {
  it('no uncaught exception or unhandled rejection, in a process of its own, under both checksum modes', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', join(here, 'fixtures/put-stream-failures.ts')], {
      cwd: join(here, '..'),
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(result.stderr).not.toMatch(/Unhandled|uncaughtException|unhandledRejection/)
    expect(result.stdout).toContain('clean')
    expect(result.status).toBe(0)
  })

  it('keeps backpressure through the relay: a slow S3 holds the source back', async () => {
    s3 = await startFakeS3({ holdBody: true })
    const driver = driverFor(s3)
    const total = 64 * MiB
    let produced = 0
    const source = Readable.from(
      (function* () {
        for (; produced < total; ) {
          produced += 64 * KB
          yield Buffer.alloc(64 * KB)
        }
      })(),
    )
    const upload = driver.putStream('big.bin', source, { contentLength: total })
    await new Promise((resolve) => setTimeout(resolve, 300))
    // Socket and stream buffers hold a few MiB at most; without backpressure
    // the whole 64 MiB would have been read by now.
    expect(produced).toBeLessThan(16 * MiB)
    s3.release()
    await upload
    expect(produced).toBe(total)
  })
})

describe('putStream with an unknown length (multipart) — failure after the first part', () => {
  it('rejects with the source error and aborts the multipart upload', async () => {
    // lib-storage is the real one: resolved the way the driver resolves it.
    createRequire(import.meta.url).resolve('@aws-sdk/lib-storage')
    s3 = await startFakeS3()
    const driver = driverFor(s3)
    const source = Readable.from(
      (async function* () {
        yield Buffer.alloc(S3_MIN_PART_SIZE_BYTES)
        yield Buffer.alloc(MiB)
        // Let the first part go out before the body fails.
        await new Promise((resolve) => setTimeout(resolve, 200))
        throw new Error('client gone')
      })(),
    )
    const error = await rejection(driver.putStream('a.bin', source, {}))
    expect((error as Error).message).toBe('client gone')
    expect(source.destroyed).toBe(true)
    // The first part went out, so the upload existed and must have been aborted.
    expect(s3.requests.some((request) => request.method === 'POST' && request.query.has('uploads'))).toBe(true)
    expect(s3.requests.some((request) => request.method === 'PUT' && request.query.get('partNumber') === '1')).toBe(true)
    await vi.waitFor(() =>
      expect(s3?.requests.some((request) => request.method === 'DELETE' && request.query.get('uploadId') === 'upload-1')).toBe(true),
    )
    expect(s3.requests.some((request) => request.method === 'POST' && request.query.has('uploadId'))).toBe(false)
  })
})
