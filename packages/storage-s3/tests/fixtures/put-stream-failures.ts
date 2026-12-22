/**
 * Runs every failing `putStream` with a known length in a process of its own,
 * under both checksum modes, and exits 0 only if each one rejected and nothing
 * escaped as an uncaught exception or unhandled rejection.
 *
 * A separate process because an unhandled stream `error` terminates Node, and
 * a test runner that intercepts it would hide exactly that.
 */
import { Readable } from 'node:stream'
import { Disk } from '@basaltkit/storage'
import { S3StorageDriver } from '../../src/index.js'
import { startFakeS3 } from '../fake-s3-server.js'

process.on('uncaughtException', (error) => {
  console.error('uncaughtException', error)
  process.exit(2)
})
process.on('unhandledRejection', (error) => {
  console.error('unhandledRejection', error)
  process.exit(3)
})

const chunk = Buffer.alloc(100_000)
const cases: Record<string, () => [Readable, number]> = {
  short: () => [Readable.from([chunk]), 150_000],
  long: () => [Readable.from([chunk]), 50_000],
  cut: () => [
    Readable.from(
      (async function* () {
        yield chunk
        throw new Error('client gone')
      })(),
    ),
    200_000,
  ],
}

const s3 = await startFakeS3()
for (const mode of ['WHEN_SUPPORTED', 'WHEN_REQUIRED']) {
  process.env.AWS_REQUEST_CHECKSUM_CALCULATION = mode
  const driver = new S3StorageDriver({
    bucket: 'b',
    endpoint: s3.endpoint,
    credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
  })
  const disk = new Disk('u', driver, { scope: null })
  for (const [name, make] of Object.entries(cases)) {
    const [body, contentLength] = make()
    const outcome = await Promise.race([
      disk.putStream(`${name}.bin`, body, { contentType: 'application/octet-stream', contentLength }).then(
        () => 'resolved',
        () => 'rejected',
      ),
      new Promise((resolve) => setTimeout(resolve, 5_000, 'hung')),
    ])
    if (outcome !== 'rejected') {
      console.error(`${mode} ${name}: ${String(outcome)}`)
      process.exit(4)
    }
  }
}
// Let any late stream error surface before declaring the process clean.
await new Promise((resolve) => setTimeout(resolve, 200))
await s3.close()
console.log('clean')
process.exit(0)
