import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto'
import { BasaltError } from '@basaltkit/core'
import type { NotificationChannel } from './channels.js'
import type { Notifiable } from './definition.js'

/** A browser's push subscription, as `PushSubscription.toJSON()` gives it. */
export interface PushSubscriptionRecord {
  endpoint: string
  keys: { p256dh: string; auth: string }
  /** When it was saved (epoch ms). */
  createdAt?: number
}

/**
 * Where each recipient's push subscriptions live — one per browser/device.
 * `remove` is called when the push service answers 404/410 (the user revoked
 * permission or the browser dropped the subscription).
 */
export interface PushSubscriptionStore {
  list(recipientId: string): Promise<PushSubscriptionRecord[]>
  save(recipientId: string, subscription: PushSubscriptionRecord): Promise<void>
  remove(endpoint: string): Promise<void>
}

export class MemoryPushSubscriptionStore implements PushSubscriptionStore {
  private readonly byRecipient = new Map<string, PushSubscriptionRecord[]>()
  async list(recipientId: string): Promise<PushSubscriptionRecord[]> {
    return (this.byRecipient.get(recipientId) ?? []).map((s) => ({ ...s, keys: { ...s.keys } }))
  }
  async save(recipientId: string, subscription: PushSubscriptionRecord): Promise<void> {
    // An endpoint belongs to one recipient: re-subscribing on a shared browser moves it.
    await this.remove(subscription.endpoint)
    const list = this.byRecipient.get(recipientId) ?? []
    list.push({ ...subscription, keys: { ...subscription.keys } })
    this.byRecipient.set(recipientId, list)
  }
  async remove(endpoint: string): Promise<void> {
    for (const [id, list] of this.byRecipient) {
      const kept = list.filter((s) => s.endpoint !== endpoint)
      if (kept.length === 0) this.byRecipient.delete(id)
      else this.byRecipient.set(id, kept)
    }
  }
}

/** VAPID (RFC 8292) application server keys, base64url — `generateVapidKeys()` makes a pair. */
export interface VapidKeys {
  /** Uncompressed P-256 public key (65 bytes), base64url. Give it to the browser's `pushManager.subscribe`. */
  publicKey: string
  /** The private scalar (32 bytes), base64url. A secret. */
  privateKey: string
}

/** A new VAPID key pair. Generate once, keep the private key in your secrets. */
export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: ecdh.getPrivateKey().toString('base64url') }
}

/** What a `webPush` renderer returns: the JSON your service worker receives. */
export interface WebPushMessage {
  title: string
  body?: string
  /** Where a click should take the user. */
  url?: string
  /** Collapses notifications with the same tag on the device. */
  tag?: string
  data?: unknown
}

export class WebPushEndpointRefusedError extends BasaltError {
  readonly status = 400
  constructor() {
    super('WEB_PUSH_ENDPOINT_REFUSED', 'The push endpoint is not a known push service.')
  }
}

export class WebPushPayloadTooLargeError extends BasaltError {
  constructor(size: number) {
    super('WEB_PUSH_PAYLOAD_TOO_LARGE', `Push payload is ${size} bytes; push services accept at most ${MAX_PAYLOAD}.`)
  }
}

export class WebPushDeliveryError extends BasaltError {
  constructor(readonly statusCode: number) {
    super('WEB_PUSH_DELIVERY_FAILED', `The push service answered ${statusCode}.`)
  }
}

/** Largest plaintext that fits one 4096-byte aes128gcm record (RFC 8291 §4). */
const MAX_PAYLOAD = 3993

/**
 * The push services browsers use. The endpoint comes from the client, and the
 * server POSTs to it: without an allowlist that is a server-side request to any
 * URL the user names (an internal address, a metadata endpoint).
 */
export const KNOWN_PUSH_SERVICES: readonly (string | RegExp)[] = [
  'fcm.googleapis.com', // Chrome, Edge (Chromium), Android
  'updates.push.services.mozilla.com', // Firefox
  'web.push.apple.com', // Safari
  /^[a-z0-9-]+\.notify\.windows\.com$/, // legacy Edge / Windows
]

/** Whether a subscription endpoint may be posted to: https and a known push service unless `allow` says otherwise. */
export function isAllowedPushEndpoint(endpoint: string, allow: readonly (string | RegExp)[] = KNOWN_PUSH_SERVICES): boolean {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return allow.some((entry) => (typeof entry === 'string' ? entry === host : ((entry.lastIndex = 0), entry.test(host))))
}

export interface WebPushChannelOptions {
  vapid: VapidKeys & {
    /** Contact for the push service: `mailto:ops@example.com` or an https URL. */
    subject: string
  }
  subscriptions: PushSubscriptionStore
  /** Channel name used in `channels` / `via`. Default `'webPush'`. */
  name?: string
  /** Seconds the push service keeps an undelivered message. Default 24 h. */
  ttlSeconds?: number
  /** `Urgency` header (RFC 8030): `very-low` · `low` · `normal` · `high`. */
  urgency?: 'very-low' | 'low' | 'normal' | 'high'
  /** Push service hosts the server may post to. Default {@link KNOWN_PUSH_SERVICES}. */
  allowedServices?: readonly (string | RegExp)[]
  fetch?: typeof fetch
  now?: () => number
}

/**
 * A notification channel that delivers to the recipient's browsers with the
 * Web Push protocol: the payload encrypted per RFC 8291 (`aes128gcm`) and the
 * request signed with VAPID (RFC 8292). Node's `crypto` only — no `web-push`
 * dependency.
 *
 * Every subscription of the recipient gets the message. One the push service
 * says is gone (404/410) is removed from the store; any other failure throws,
 * so a queued delivery retries. A recipient with no subscription is a no-op.
 */
export function webPushChannel(options: WebPushChannelOptions): NotificationChannel {
  const publicKey = Buffer.from(options.vapid.publicKey, 'base64url')
  const privateKey = vapidPrivateKey(publicKey, Buffer.from(options.vapid.privateKey, 'base64url'))
  if (!/^(mailto:|https:\/\/)/.test(options.vapid.subject)) {
    throw new TypeError('webPushChannel: vapid.subject must be a mailto: or https: URL')
  }
  const now = options.now ?? (() => Date.now())
  const allow = options.allowedServices ?? KNOWN_PUSH_SERVICES
  return {
    name: options.name ?? 'webPush',
    async send(recipient: Notifiable, message: unknown): Promise<void> {
      const fetchImpl = options.fetch ?? globalThis.fetch
      const payload = Buffer.from(JSON.stringify(message), 'utf8')
      if (payload.length > MAX_PAYLOAD) throw new WebPushPayloadTooLargeError(payload.length)
      const subscriptions = await options.subscriptions.list(recipient.id)
      const failures: unknown[] = []
      for (const subscription of subscriptions) {
        // Checked again at send time: a subscription saved before the
        // allowlist changed, or written to the store by other code.
        if (!isAllowedPushEndpoint(subscription.endpoint, allow)) {
          await options.subscriptions.remove(subscription.endpoint)
          continue
        }
        const body = encryptPayload(payload, subscription)
        const audience = new URL(subscription.endpoint).origin
        const jwt = vapidJwt(audience, options.vapid.subject, privateKey, now())
        const response = await fetchImpl(subscription.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'content-encoding': 'aes128gcm',
            ttl: String(options.ttlSeconds ?? 86_400),
            ...(options.urgency ? { urgency: options.urgency } : {}),
            authorization: `vapid t=${jwt}, k=${options.vapid.publicKey}`,
          },
          body: new Uint8Array(body),
          redirect: 'error',
        })
        if (response.status === 404 || response.status === 410) {
          await options.subscriptions.remove(subscription.endpoint)
        } else if (!response.ok) {
          failures.push(new WebPushDeliveryError(response.status))
        }
      }
      if (failures.length > 0) throw failures[0]
    },
  }
}

function vapidPrivateKey(publicKey: Buffer, d: Buffer): KeyObject {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04 || d.length !== 32) {
    throw new TypeError('webPushChannel: vapid keys must be a P-256 pair (65-byte public, 32-byte private), base64url')
  }
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: publicKey.subarray(1, 33).toString('base64url'),
      y: publicKey.subarray(33, 65).toString('base64url'),
      d: d.toString('base64url'),
    },
    format: 'jwk',
  })
}

/** The VAPID JWT (ES256) for one push service origin, valid 12 hours. */
export function vapidJwt(audience: string, subject: string, key: KeyObject, nowMs: number): string {
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url')
  const claims = Buffer.from(
    JSON.stringify({ aud: audience, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject }),
  ).toString('base64url')
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' })
  return `${header}.${claims}.${signature.toString('base64url')}`
}

const hmac = (key: Buffer, data: Buffer): Buffer => createHmac('sha256', key).update(data).digest()

/**
 * RFC 8291 message encryption with the `aes128gcm` content coding (RFC 8188):
 * a fresh ECDH key per message, keys derived from the subscription's
 * `p256dh` and `auth` secret, one record. Returns the request body.
 */
export function encryptPayload(
  payload: Buffer,
  subscription: Pick<PushSubscriptionRecord, 'keys'>,
  ephemeral: { privateKey?: Buffer; salt?: Buffer } = {},
): Buffer {
  const uaPublic = Buffer.from(subscription.keys.p256dh, 'base64url')
  const authSecret = Buffer.from(subscription.keys.auth, 'base64url')
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new TypeError('Invalid push subscription keys')
  const ecdh = createECDH('prime256v1')
  if (ephemeral.privateKey) ecdh.setPrivateKey(ephemeral.privateKey)
  else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const ecdhSecret = ecdh.computeSecret(uaPublic)
  const salt = ephemeral.salt ?? randomBytes(16)

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0 || ua_public || as_public, 32)
  const prkKey = hmac(authSecret, ecdhSecret)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])])
  const ikm = hmac(prkKey, keyInfo)
  // CEK / NONCE = HKDF(salt, IKM, "Content-Encoding: …" || 0, 16 / 12)
  const prk = hmac(salt, ikm)
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16)
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12)

  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  // 0x02: the last (and only) record's padding delimiter.
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
  const recordSize = Buffer.alloc(4)
  recordSize.writeUInt32BE(4096)
  return Buffer.concat([salt, recordSize, Buffer.from([asPublic.length]), asPublic, encrypted])
}
