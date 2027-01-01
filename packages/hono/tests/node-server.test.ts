import { request as httpRequest } from 'node:http'
import type { AddressInfo, Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { createApp, definePlugin } from '@basaltkit/core'
import { HTTP_SERVER, route } from '@basaltkit/http'
import { HONO, honoPlugin } from '../src/index.js'

/**
 * The adapter behind a real @hono/node-server, where it reads a request body
 * straight from the Node `IncomingMessage` (see `unreadNodeIncoming`). The
 * other suites drive `app.request()`, which only ever takes the portable path.
 */
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))))
})

const routes = [
  route({
    method: 'POST',
    url: '/echo',
    body: z.object({ name: z.string(), n: z.number() }),
    handler: ({ body }) => ({ hello: body.name, doubled: body.n * 2 }),
  }),
  route({ method: 'POST', url: '/any', handler: ({ request }) => ({ body: request.body ?? null }) }),
  route({
    method: 'POST',
    url: '/path-taken',
    handler: ({ request }) => {
      const incoming = (request.raw as { env: { incoming: { rawBody?: unknown } } }).env.incoming
      return { fast: Buffer.isBuffer(incoming.rawBody), body: request.body ?? null }
    },
  }),
  route({ method: 'GET', url: '/url', handler: ({ request }) => ({ url: request.url, raw: (request.raw as { req: { url: string } }).req.url }) }),
  route({
    method: 'GET',
    url: '/html',
    handler: ({ reply }) => {
      reply.header('content-type', 'text/html; charset=utf-8')
      reply.header('set-cookie', 'a=1')
      reply.header('set-cookie', 'b=2')
      return '<p>hi</p>'
    },
  }),
  route({ method: 'GET', url: '/text', handler: () => 'plain' }),
  route({ method: 'GET', url: '/empty', handler: ({ reply }) => void reply.code(204) }),
]

const withHeader = definePlugin({
  name: 'test-pre-hook',
  register({ container }) {
    container.get(HTTP_SERVER).use(({ reply }) => void reply.header('x-pre-hook', 'yes'))
  },
})

async function start(options: { bodyLimit?: number; preHook?: boolean; before?: (app: Hono) => void } = {}) {
  const hono = new Hono()
  options.before?.(hono)
  const app = await createApp({
    plugins: [honoPlugin({ routes, app: hono, ...(options.bodyLimit ? { bodyLimit: options.bodyLimit } : {}) }), ...(options.preHook ? [withHeader] : [])],
  }).boot()
  const server = await new Promise<Server>((resolve) => {
    const s = serve({ fetch: app.container.get(HONO).fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s))
  })
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** A request whose body is written in chunks, without Content-Length (chunked). */
function chunked(base: string, path: string, chunks: string[], contentType = 'application/json'): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method: 'POST', headers: { 'content-type': contentType, 'transfer-encoding': 'chunked' } }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode!, body }))
    })
    req.on('error', reject)
    for (const chunk of chunks) req.write(chunk)
    req.end()
  })
}

describe('@basaltkit/hono on @hono/node-server', () => {
  it('takes the fast path on an untouched request (a node-server internals change would show here)', async () => {
    const base = await start()
    const res = await fetch(`${base}/path-taken`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' })
    expect(await res.json()).toEqual({ fast: true, body: { a: 1 } })
  })

  it('parses and validates a JSON body (fast path), with pre-hook headers', async () => {
    const base = await start({ preHook: true })
    const res = await fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x', n: 21 }) })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('x-pre-hook')).toBe('yes')
    expect(await res.json()).toEqual({ hello: 'x', doubled: 42 })
  })

  it('answers a body that fails the schema with 400, and a malformed one too', async () => {
    const base = await start()
    const bad = await fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 1 }) })
    expect(bad.status).toBe(400)
    const malformed = await fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":' })
    expect(malformed.status).toBe(400)
  })

  it('counts the bytes actually received: a chunked body over the limit is a 413, at the limit it passes', async () => {
    const base = await start({ bodyLimit: 64 })
    const at = JSON.stringify({ body: 'x'.repeat(64 - 11) }) // exactly 64 bytes
    expect(at.length).toBe(64)
    expect((await chunked(base, '/any', [at.slice(0, 30), at.slice(30)])).status).toBe(200)
    const over = await chunked(base, '/any', [at.slice(0, 30), `${at.slice(30)} `])
    expect(over.status).toBe(413)
    expect(JSON.parse(over.body).error.code).toBe('PAYLOAD_TOO_LARGE')
    // The server is still serving afterwards.
    expect((await chunked(base, '/any', ['{"a":1}'])).body).toBe('{"body":{"a":1}}')
  })

  it('refuses a declared Content-Length over the limit without reading', async () => {
    const base = await start({ bodyLimit: 16 })
    const res = await fetch(`${base}/any`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ long: 'x'.repeat(100) }) })
    expect(res.status).toBe(413)
  })

  it('treats an empty POST body as no body', async () => {
    const base = await start()
    const res = await fetch(`${base}/any`, { method: 'POST', headers: { 'content-type': 'application/json' } })
    expect(await res.json()).toEqual({ body: null })
  })

  it('reads url-encoded and text bodies through the buffered copy', async () => {
    const base = await start()
    const form = await fetch(`${base}/any`, { method: 'POST', body: new URLSearchParams({ a: '1', b: 'two' }) })
    expect(await form.json()).toEqual({ body: { a: '1', b: 'two' } })
    const text = await fetch(`${base}/any`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello' })
    expect(await text.json()).toEqual({ body: 'hello' })
  })

  it('falls back to the portable path when a middleware built the web Request first', async () => {
    const base = await start({
      before: (hono) =>
        hono.use(async (c, next) => {
          void c.req.raw.body // materialises the web Request (and its stream) before the adapter
          await next()
        }),
    })
    const res = await fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'y', n: 1 }) })
    expect(await res.json()).toEqual({ hello: 'y', doubled: 2 })
    const path = await fetch(`${base}/path-taken`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"b":2}' })
    expect(await path.json()).toEqual({ fast: false, body: { b: 2 } })
  })

  it('does not hang when the client goes away mid-body, and keeps serving', async () => {
    const base = await start()
    await new Promise<void>((resolve) => {
      const req = httpRequest(`${base}/any`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } })
      req.on('error', () => resolve())
      req.write('{"a":')
      setTimeout(() => {
        req.destroy()
        resolve()
      }, 50)
    })
    const res = await fetch(`${base}/any`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ok":true}' })
    expect(await res.json()).toEqual({ body: { ok: true } })
  })

  it('handles concurrent requests with different bodies independently', async () => {
    const base = await start({ preHook: true })
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `u${i}`, n: i }) }).then((r) => r.json()),
      ),
    )
    results.forEach((r, i) => expect(r).toEqual({ hello: `u${i}`, doubled: 2 * i }))
  })

  it('request.url is pathname + search of the request URL, for plain and unusual targets', async () => {
    const base = await start()
    for (const target of ['/url', '/url?a=1&b=%20x', '/url?q=caf%C3%A9&a=1&a=2', '/./url?x', '/url?'] as const) {
      const res = await new Promise<string>((resolve, reject) => {
        httpRequest(`${base}${target}`, (r) => {
          let body = ''
          r.on('data', (c) => (body += c))
          r.on('end', () => resolve(body))
        })
          .on('error', reject)
          .end()
      })
      const { url, raw } = JSON.parse(res) as { url: string; raw: string }
      const parsed = new URL(raw)
      expect(url, target).toBe(`${parsed.pathname}${parsed.search}`)
    }
  })

  it('keeps a content type the handler set, every set-cookie, and the defaults', async () => {
    const base = await start({ preHook: true })
    const html = await fetch(`${base}/html`)
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(html.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
    expect(html.headers.get('x-pre-hook')).toBe('yes')
    expect(await html.text()).toBe('<p>hi</p>')
    const text = await fetch(`${base}/text`)
    expect(text.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    const empty = await fetch(`${base}/empty`)
    expect(empty.status).toBe(204)
    expect(await empty.text()).toBe('')
  })
})
