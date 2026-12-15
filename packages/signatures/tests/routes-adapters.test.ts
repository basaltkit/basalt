import { createHmac, timingSafeEqual } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serve } from '@hono/node-server'
import { createApp, type BasaltPlugin } from '@basaltkit/core'
import { FASTIFY, fastifyPlugin } from '@basaltkit/fastify'
import { EXPRESS, expressPlugin } from '@basaltkit/express'
import { HONO, honoPlugin } from '@basaltkit/hono'
import {
  linkDriver,
  SignatureError,
  SIGNATURES,
  signatureWebhookRoutes,
  signaturesPlugin,
  signingRoutes,
  type SignatureDriver,
} from '../src/index.js'

/** Adapter parity: the signer's page, the document, signing, and a provider webhook on Fastify, Express and Hono. */
const pdf = { bytes: Buffer.from('%PDF-1.7 contrato de avença'), name: 'avença "2026".pdf', contentType: 'application/pdf' }
const SECRET = 'whsec_signatures_test_0001'

const provider: SignatureDriver = {
  name: 'acmesign',
  async send(request) {
    return { providerRef: `env_${request.id}` }
  },
  async parseWebhook({ headers, body }) {
    const expected = createHmac('sha256', SECRET).update(body).digest()
    const given = Buffer.from(String(headers['x-signature'] ?? ''), 'hex')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new SignatureError('BAD_SIGNATURE', 'bad signature', 401)
    return JSON.parse(body.toString('utf8')) as never
  },
}

type Live = { base: string; app: Awaited<ReturnType<ReturnType<typeof createApp>['boot']>>; tokens: Record<string, string>; close: () => Promise<void> }

async function boot(kind: 'fastify' | 'express' | 'hono'): Promise<Live> {
  const tokens: Record<string, string> = {}
  const drivers = [linkDriver({ url: (token, { signer }) => ((tokens[signer.email] = token), `https://firm.example/sign/${token}`) }), provider]
  const routes = [...signingRoutes(), ...signatureWebhookRoutes(drivers)]
  const adapter: BasaltPlugin =
    kind === 'fastify' ? fastifyPlugin({ routes }) : kind === 'express' ? expressPlugin({ routes }) : honoPlugin({ routes })
  const app = await createApp({ plugins: [signaturesPlugin({ drivers, loadDocument: async () => pdf }), adapter] }).boot()
  let port = 0
  let close: () => Promise<void>
  if (kind === 'fastify') {
    const server = app.container.get(FASTIFY)
    await server.listen({ port: 0, host: '127.0.0.1' })
    const address = server.server.address()
    port = typeof address === 'object' && address ? address.port : 0
    close = () => app.shutdown()
  } else if (kind === 'express') {
    const server = app.container.get(EXPRESS).listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const address = server.address()
    port = typeof address === 'object' && address ? address.port : 0
    close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  } else {
    const server = await new Promise<{ close: (cb: () => void) => void }>((resolve) => {
      const instance = serve({ fetch: app.container.get(HONO).fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
        port = info.port
        resolve(instance as unknown as { close: (cb: () => void) => void })
      })
    })
    close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return { base: `http://127.0.0.1:${port}`, app, tokens, close: close! }
}

for (const kind of ['fastify', 'express', 'hono'] as const) {
  describe(`signature routes on ${kind}`, () => {
    let live: Live
    beforeAll(async () => {
      live = await boot(kind)
    })
    afterAll(async () => {
      await live.close()
    })

    it('shows, serves and signs through the link; a bad token is a plain 404', async () => {
      const signatures = live.app.container.get(SIGNATURES)
      const { request } = await signatures.request({ title: 'Avença 2026', document: pdf, signers: [{ name: 'Cliente', email: 'c@acme.ao' }] })
      const token = live.tokens['c@acme.ao']!
      const page = await fetch(`${live.base}/signatures/sign/${token}`)
      expect(page.status).toBe(200)
      expect(page.headers.get('cache-control')).toBe('no-store')
      expect(page.headers.get('referrer-policy')).toBe('no-referrer')
      expect(await page.json()).toMatchObject({ title: 'Avença 2026', status: 'sent', yourTurn: true, signer: { name: 'Cliente' }, consent: expect.any(String) })

      const doc = await fetch(`${live.base}/signatures/sign/${token}/document`)
      expect(doc.headers.get('content-type')).toMatch(/^application\/pdf/)
      expect(doc.headers.get('content-disposition')).toMatch(/^inline; filename=/)
      expect(Buffer.from(await doc.arrayBuffer()).equals(pdf.bytes)).toBe(true)

      const refused = await fetch(`${live.base}/signatures/sign/${token}/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ typedName: 'Cliente' }) })
      expect(refused.status).toBe(400) // consent: true is required

      const signed = await fetch(`${live.base}/signatures/sign/${token}/sign`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'TestBrowser/1' },
        body: JSON.stringify({ typedName: 'Cliente Lda', consent: true }),
      })
      expect(await signed.json()).toEqual({ status: 'signed' })
      const stored = await signatures.get(request.id)
      expect(stored!.signers[0]!.evidence).toMatchObject({ typedName: 'Cliente Lda', userAgent: 'TestBrowser/1', ip: expect.any(String) })

      const again = await fetch(`${live.base}/signatures/sign/${token}/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ typedName: 'x', consent: true }) })
      expect(again.status).toBe(409)
      expect((await fetch(`${live.base}/signatures/sign/${'x'.repeat(43)}`)).status).toBe(404)
    })

    it('verifies and applies a provider webhook', async () => {
      const signatures = live.app.container.get(SIGNATURES)
      const { request } = await signatures.request({ title: 'T', document: pdf, signers: [{ name: 'A', email: 'a@x.ao' }], driver: 'acmesign' })
      const body = JSON.stringify([{ type: 'signed', providerRef: request.providerRef, signer: { email: 'a@x.ao' } }])
      const forged = await fetch(`${live.base}/signatures/webhooks/acmesign`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': '00' }, body })
      expect(forged.status).toBe(401)
      const signature = createHmac('sha256', SECRET).update(body).digest('hex')
      const ok = await fetch(`${live.base}/signatures/webhooks/acmesign`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signature }, body })
      expect(await ok.json()).toEqual({ received: 1, applied: 1 })
      expect((await signatures.get(request.id))!.status).toBe('signed')
    })
  })
}
