import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import {
  MemoryPushSubscriptionStore,
  Notifier,
  defineNotification,
  encryptPayload,
  generateVapidKeys,
  isAllowedPushEndpoint,
  pushSubscriptionRoutes,
  webPushChannel,
  type PushSubscriptionRecord,
} from '../src/index.js'

const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest()

/** The browser's side of RFC 8291: decrypt what the server sent. */
function decrypt(body: Buffer, uaPrivate: Buffer, uaPublic: Buffer, auth: Buffer): string {
  const salt = body.subarray(0, 16)
  const idlen = body[20]!
  const asPublic = body.subarray(21, 21 + idlen)
  const ciphertext = body.subarray(21 + idlen)
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(uaPrivate)
  const secret = ecdh.computeSecret(asPublic)
  const ikm = hmac(hmac(auth, secret), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]))
  const prk = hmac(salt, ikm)
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16)
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12)
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16))
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()])
  expect(plain[plain.length - 1]).toBe(2)
  return plain.subarray(0, plain.length - 1).toString('utf8')
}

function browser(endpoint = 'https://fcm.googleapis.com/fcm/send/abc') {
  const ua = createECDH('prime256v1')
  ua.generateKeys()
  const auth = Buffer.from('0123456789abcdef')
  const subscription: PushSubscriptionRecord = {
    endpoint,
    keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
  }
  return { subscription, open: (body: Buffer) => decrypt(body, ua.getPrivateKey(), ua.getPublicKey(), auth) }
}

// LexFirma E9: no Web Push channel nor subscription registry.
describe('Web Push encryption (RFC 8291)', () => {
  it('matches the RFC 8291 Appendix A test vector byte for byte', () => {
    const body = encryptPayload(
      Buffer.from('When I grow up, I want to be a watermelon'),
      {
        keys: {
          p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
          auth: 'BTBZMqHH6r4Tts7J_aSIgg',
        },
      },
      {
        privateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
        salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
      },
    )
    expect(body.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    )
  })
})

describe('webPushChannel', () => {
  const vapid = { ...generateVapidKeys(), subject: 'mailto:ops@example.com' }

  it('posts an encrypted, VAPID-signed message the browser can read, to every subscription', async () => {
    const store = new MemoryPushSubscriptionStore()
    const phone = browser('https://fcm.googleapis.com/fcm/send/phone')
    const laptop = browser('https://updates.push.services.mozilla.com/wpush/v2/laptop')
    await store.save('u1', phone.subscription)
    await store.save('u1', laptop.subscription)
    const requests: { url: string; headers: Record<string, string>; body: Buffer }[] = []
    const channel = webPushChannel({
      vapid,
      subscriptions: store,
      fetch: (async (url: string, init: RequestInit) => {
        requests.push({ url, headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Uint8Array) })
        return new Response(null, { status: 201 })
      }) as never,
    })
    await channel.send({ id: 'u1' }, { title: 'Prazo amanhã', url: '/matters/7' }, { notification: 'deadline' })
    expect(requests.map((r) => r.url)).toEqual([phone.subscription.endpoint, laptop.subscription.endpoint])
    expect(JSON.parse(phone.open(requests[0]!.body))).toEqual({ title: 'Prazo amanhã', url: '/matters/7' })
    expect(requests[0]!.headers['content-encoding']).toBe('aes128gcm')

    // The VAPID JWT verifies against the public key and names the push origin.
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(requests[0]!.headers['authorization']!)!
    expect(k).toBe(vapid.publicKey)
    const [h, c, s] = token!.split('.')
    const pub = Buffer.from(vapid.publicKey, 'base64url')
    const key = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') },
      format: 'jwk',
    })
    expect(verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'))).toBe(true)
    expect(JSON.parse(Buffer.from(c!, 'base64url').toString())).toMatchObject({
      aud: 'https://fcm.googleapis.com',
      sub: 'mailto:ops@example.com',
    })
  })

  it('drops a subscription the push service says is gone, throws on other failures', async () => {
    const store = new MemoryPushSubscriptionStore()
    await store.save('u1', browser('https://fcm.googleapis.com/fcm/send/gone').subscription)
    const gone = webPushChannel({ vapid, subscriptions: store, fetch: (async () => new Response(null, { status: 410 })) as never })
    await gone.send({ id: 'u1' }, { title: 'x' }, { notification: 'n' })
    expect(await store.list('u1')).toEqual([])

    await store.save('u1', browser().subscription)
    const failing = webPushChannel({ vapid, subscriptions: store, fetch: (async () => new Response(null, { status: 503 })) as never })
    await expect(failing.send({ id: 'u1' }, { title: 'x' }, { notification: 'n' })).rejects.toMatchObject({ code: 'WEB_PUSH_DELIVERY_FAILED' })
  })

  it('never posts to an endpoint outside the known push services', async () => {
    const store = new MemoryPushSubscriptionStore()
    await store.save('u1', browser('https://169.254.169.254/latest').subscription)
    let called = false
    const channel = webPushChannel({ vapid, subscriptions: store, fetch: (async () => ((called = true), new Response())) as never })
    await channel.send({ id: 'u1' }, { title: 'x' }, { notification: 'n' })
    expect(called).toBe(false)
    expect(await store.list('u1')).toEqual([])
    expect(isAllowedPushEndpoint('http://fcm.googleapis.com/x')).toBe(false)
    expect(isAllowedPushEndpoint('https://abc.notify.windows.com/w')).toBe(true)
  })
})

describe('pushSubscriptionRoutes', () => {
  const call = (routes: ReturnType<typeof pushSubscriptionRoutes>, method: string, url: string, user: { id: string }, body?: unknown) => {
    const r = routes.find((x) => x.method === method && x.url === url)!
    const reply = { code: () => reply, send: (v: unknown) => v }
    return runWithContext({ user } as never, () => (r.handler as (a: unknown) => Promise<unknown>)({ body, reply }))
  }

  it('saves for the session user, refuses a non-push endpoint, deletes only your own', async () => {
    const store = new MemoryPushSubscriptionStore()
    const routes = pushSubscriptionRoutes({ store, publicKey: 'PUB' })
    expect(routes.every((r) => r.meta?.['auth'] === true)).toBe(true)
    const sub = browser().subscription
    await call(routes, 'POST', '/me/push/subscriptions', { id: 'u1' }, sub)
    expect((await store.list('u1')).map((s) => s.endpoint)).toEqual([sub.endpoint])
    await expect(
      call(routes, 'POST', '/me/push/subscriptions', { id: 'u1' }, { ...sub, endpoint: 'https://evil.example/x' }),
    ).rejects.toMatchObject({ code: 'WEB_PUSH_ENDPOINT_REFUSED', status: 400 })
    await call(routes, 'DELETE', '/me/push/subscriptions', { id: 'u2' }, { endpoint: sub.endpoint })
    expect(await store.list('u1')).toHaveLength(1)
    await call(routes, 'DELETE', '/me/push/subscriptions', { id: 'u1' }, { endpoint: sub.endpoint })
    expect(await store.list('u1')).toEqual([])
    expect(await call(routes, 'GET', '/me/push/key', { id: 'u1' })).toEqual({ publicKey: 'PUB' })
  })
})

describe('Notifier: throttle and tenantId (LexFirma E9)', () => {
  it('sends once per recipient and channel within the window, per key', async () => {
    let now = 1_000
    const sent: string[] = []
    const notifier = new Notifier({
      channels: [{ name: 'x', send: async (r) => void sent.push(r.id) }],
      now: () => now,
    })
    const Alert = defineNotification<{ matter: string }>({
      name: 'alert',
      channels: ['x'],
      via: { x: () => ({}) },
      throttle: { windowMs: 15 * 60_000, key: (d) => d.matter },
    })
    expect((await notifier.notify({ id: 'u1' }, Alert, { matter: 'm1' })).throttled).toBeUndefined()
    expect((await notifier.notify({ id: 'u1' }, Alert, { matter: 'm1' })).throttled).toEqual(['x'])
    await notifier.notify({ id: 'u1' }, Alert, { matter: 'm2' })
    await notifier.notify({ id: 'u2' }, Alert, { matter: 'm1' })
    now += 15 * 60_000
    await notifier.notify({ id: 'u1' }, Alert, { matter: 'm1' })
    expect(sent).toEqual(['u1', 'u1', 'u2', 'u1'])
  })

  it('notification:sent and notification:failed carry the tenant of the context', async () => {
    const { HookBus } = await import('@basaltkit/core')
    const hooks = new HookBus()
    const events: unknown[] = []
    hooks.on('notification:sent', (e) => void events.push(e))
    hooks.on('notification:failed', (e) => void events.push(e))
    const notifier = new Notifier({
      hooks,
      channels: [
        { name: 'ok', send: async () => {} },
        { name: 'bad', send: async () => { throw new Error('down') } },
      ],
    })
    const N = defineNotification({ name: 'n', channels: ['ok', 'bad'], via: { ok: () => ({}), bad: () => ({}) } })
    await runWithContext({ tenant: { id: 'firm-a' } } as never, () => notifier.notify({ id: 'u1' }, N))
    expect(events).toEqual([
      { notification: 'n', channel: 'ok', recipientId: 'u1', tenantId: 'firm-a' },
      expect.objectContaining({ notification: 'n', channel: 'bad', tenantId: 'firm-a' }),
    ])
  })
})
