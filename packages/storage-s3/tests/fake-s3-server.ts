import http from 'node:http'
import type { AddressInfo } from 'node:net'

/** One request as the fake S3 saw it. */
export interface SeenRequest {
  method: string
  /** Path without the query string, e.g. `/bucket/key`. */
  path: string
  query: URLSearchParams
  headers: http.IncomingHttpHeaders
  /** Bytes of the body received so far (the raw wire body, chunk framing included). */
  received: number
  /** The body reached its end. */
  completed: boolean
  /** The connection went away before the body ended. */
  cancelled: boolean
  body: Buffer
}

export interface FakeS3Options {
  /** Answer 403 AccessDenied to a PUT as soon as the first body bytes arrive. */
  denyOnFirstChunk?: boolean
  /**
   * Answer 403 AccessDenied to a PUT that asks `Expect: 100-continue`, before
   * any body is sent: what S3 does when it refuses a large upload up front.
   */
  denyBeforeBody?: boolean
  /** Do not read the body until `release()` is called. */
  holdBody?: boolean
}

export interface FakeS3 {
  endpoint: string
  requests: SeenRequest[]
  /** Objects whose `PutObject` body arrived whole, by path (removed by `DeleteObject`). */
  stored: Map<string, Buffer>
  release(): void
  close(): Promise<void>
}

const accessDenied =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>'

/**
 * A real HTTP server that answers just enough of the S3 protocol for
 * `PutObject` and the multipart handshake.
 *
 * Tests must go through the SDK's real transport: a mocked `client.send`
 * skips the SDK's body streams, which is exactly where an unhandled stream
 * error comes from.
 */
export async function startFakeS3(options: FakeS3Options = {}): Promise<FakeS3> {
  const requests: SeenRequest[] = []
  const stored = new Map<string, Buffer>()
  const held: http.IncomingMessage[] = []
  let released = !options.holdBody

  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const seen: SeenRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      received: 0,
      completed: false,
      cancelled: false,
      body: Buffer.alloc(0),
    }
    requests.push(seen)
    const chunks: Buffer[] = []
    let answered = false
    const answer = (status: number, body = '', headers: Record<string, string> = {}) => {
      if (answered) return
      answered = true
      res.writeHead(status, { 'content-type': 'application/xml', ...headers })
      res.end(body)
    }

    req.on('data', (chunk: Buffer) => {
      seen.received += chunk.length
      chunks.push(chunk)
      if (options.denyOnFirstChunk && seen.method === 'PUT') {
        // Refused while the body is still arriving. Node, like S3, then closes
        // the connection, so the client may see the 403 or a reset (which the
        // SDK names TimeoutError): which one is a matter of timing.
        answer(403, accessDenied)
      }
    })
    req.on('close', () => {
      if (!seen.completed) seen.cancelled = true
    })
    req.on('end', () => {
      seen.completed = true
      seen.body = Buffer.concat(chunks)
      if (url.searchParams.has('uploads')) {
        answer(200, '<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>k</Key><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>')
      } else if (url.searchParams.has('partNumber')) {
        answer(200, '', { etag: `"part-${url.searchParams.get('partNumber')}"` })
      } else if (seen.method === 'POST' && url.searchParams.has('uploadId')) {
        answer(200, '<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>')
      } else if (seen.method === 'DELETE') {
        stored.delete(seen.path)
        answer(204)
      } else if (seen.method === 'PUT') {
        stored.set(seen.path, seen.body)
        answer(200, '', { etag: '"x"' })
      } else if (stored.has(seen.path)) {
        answer(200, seen.method === 'HEAD' ? '' : stored.get(seen.path)?.toString('latin1'), { etag: '"x"' })
      } else {
        answer(404, seen.method === 'HEAD' ? '' : '<Error><Code>NoSuchKey</Code></Error>')
      }
    })
    if (released) req.resume()
    else {
      req.pause()
      held.push(req)
    }
  }
  const server = http.createServer(handle)
  server.on('checkContinue', (req, res) => {
    if (options.denyBeforeBody && req.method === 'PUT') {
      const url = new URL(req.url ?? '/', 'http://localhost')
      requests.push({
        method: 'PUT',
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        received: 0,
        completed: false,
        cancelled: false,
        body: Buffer.alloc(0),
      })
      res.writeHead(403, { 'content-type': 'application/xml', connection: 'close' })
      res.end(accessDenied)
      return
    }
    res.writeContinue()
    handle(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    stored,
    release() {
      released = true
      for (const req of held.splice(0)) req.resume()
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
