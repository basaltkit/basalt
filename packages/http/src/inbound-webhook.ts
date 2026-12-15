import { createHmac, timingSafeEqual } from 'node:crypto'
import { BasaltError, runWithContext, tryCtx } from '@basaltkit/core'
import { z } from 'zod'
import { rawBody } from './raw-body.js'
import { route, type BasaltRoute } from './route.js'
import { withRouteMeta, type RouteMetaDefaults } from './route-defaults.js'

/** What a verifier sees: the exact bytes received, the headers, and the URL the sender called. */
export interface InboundWebhookRequest {
  body: Buffer
  headers: Record<string, string | string[] | undefined>
  /** Path and query as received (`/webhooks/twilio?x=1`). */
  url: string
}

/** Resolves `true` when the call really comes from the sender (a valid signature). */
export type InboundWebhookVerifier = (request: InboundWebhookRequest) => boolean | Promise<boolean>

/** The signature is missing or wrong — answered `401`, the handler never runs. */
export class InboundWebhookUnverifiedError extends BasaltError {
  readonly status = 401
  constructor() {
    super('WEBHOOK_SIGNATURE_INVALID', 'The webhook signature could not be verified.')
  }
}

const header = (headers: InboundWebhookRequest['headers'], name: string): string | undefined => {
  const value = headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

const sameBytes = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b)

export interface HmacSignatureOptions {
  /** One secret, or several while rotating (any match passes). */
  secret: string | readonly string[]
  /** Header carrying the signature, e.g. `x-hub-signature-256`. */
  header: string
  /** Default `sha256`. */
  algorithm?: 'sha256' | 'sha1' | 'sha512'
  /** How the signature is written. Default `hex`. */
  encoding?: 'hex' | 'base64'
  /** Text before the signature in the header, e.g. `sha256=`. */
  prefix?: string
  /**
   * Replay window for senders that sign a timestamp: the header holding it
   * (seconds since epoch), how old a call may be, and what is signed — default
   * `${timestamp}.${body}`.
   */
  timestamp?: { header: string; toleranceSeconds?: number; signed?: (timestamp: string, body: Buffer) => Buffer | string }
  now?: () => number
}

/**
 * HMAC over the raw body (or `timestamp.body`), compared in constant time.
 * Covers most senders: GitHub, Meta, Shopify, Slack (`v0:` with a timestamp)…
 */
export function hmacSignature(options: HmacSignatureOptions): InboundWebhookVerifier {
  const secrets = (Array.isArray(options.secret) ? options.secret : [options.secret]) as readonly string[]
  if (secrets.length === 0 || secrets.some((s) => typeof s !== 'string' || s.length === 0)) {
    throw new TypeError('hmacSignature: `secret` is required')
  }
  const algorithm = options.algorithm ?? 'sha256'
  const encoding = options.encoding ?? 'hex'
  const prefix = options.prefix ?? ''
  const now = options.now ?? Date.now
  return ({ body, headers }) => {
    const given = header(headers, options.header)
    if (given === undefined || !given.startsWith(prefix)) return false
    let signed: Buffer | string = body
    if (options.timestamp) {
      const ts = header(headers, options.timestamp.header)
      if (ts === undefined || !/^\d{1,12}$/.test(ts)) return false
      const tolerance = options.timestamp.toleranceSeconds ?? 300
      if (Math.abs(now() / 1000 - Number(ts)) > tolerance) return false
      signed = options.timestamp.signed ? options.timestamp.signed(ts, body) : Buffer.concat([Buffer.from(`${ts}.`), body])
    }
    const provided = Buffer.from(given.slice(prefix.length), encoding)
    return secrets.some((secret) => sameBytes(provided, createHmac(algorithm, secret).update(signed).digest()))
  }
}

/** Meta (WhatsApp Cloud API, Instagram, Messenger): `X-Hub-Signature-256: sha256=<hex>` keyed with the app secret. */
export function metaSignature(appSecret: string | readonly string[]): InboundWebhookVerifier {
  return hmacSignature({ secret: appSecret, header: 'x-hub-signature-256', prefix: 'sha256=' })
}

/**
 * Twilio: `X-Twilio-Signature` is HMAC-SHA1 (base64) of the full public URL the
 * webhook was configured with, followed by each form parameter's name and value
 * in name order. Pass that URL — behind a proxy the server cannot know it.
 */
export function twilioSignature(authToken: string | readonly string[], options: { url: string | ((request: InboundWebhookRequest) => string) }): InboundWebhookVerifier {
  const tokens = (Array.isArray(authToken) ? authToken : [authToken]) as readonly string[]
  if (tokens.length === 0 || tokens.some((t) => typeof t !== 'string' || t.length === 0)) {
    throw new TypeError('twilioSignature: `authToken` is required')
  }
  return (request) => {
    const given = header(request.headers, 'x-twilio-signature')
    if (given === undefined) return false
    const url = typeof options.url === 'function' ? options.url(request) : options.url
    const params = [...new URLSearchParams(request.body.toString('utf8'))]
    params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const data = url + params.map(([k, v]) => k + v).join('')
    const provided = Buffer.from(given, 'base64')
    return tokens.some((token) => sameBytes(provided, createHmac('sha1', token).update(data).digest()))
  }
}

/** Remembers handled calls for a while: `consume` is `true` the first time a key is seen. Share one across replicas. */
export interface InboundWebhookDedupeStore {
  consume(key: string, ttlMs: number): Promise<boolean>
}

/** In-process {@link InboundWebhookDedupeStore}. */
export class MemoryInboundDedupeStore implements InboundWebhookDedupeStore {
  private readonly seen = new Map<string, number>()
  constructor(private readonly now: () => number = Date.now) {}
  async consume(key: string, ttlMs: number): Promise<boolean> {
    const now = this.now()
    for (const [k, until] of this.seen) if (until <= now) this.seen.delete(k)
    if (this.seen.has(key)) return false
    this.seen.set(key, now + ttlMs)
    return true
  }
}

export interface InboundWebhookContext<P> {
  payload: P
  body: Buffer
  headers: InboundWebhookRequest['headers']
  /** The tenant {@link InboundWebhookOptions.resolveTenant} found, if any. */
  tenantId: string | undefined
}

export interface InboundWebhookOptions<P = unknown> {
  /** Route path, e.g. `/webhooks/whatsapp`. */
  path: string
  /** Checks the sender's signature on the raw bytes; a refusal is `401`. Required — pass `() => true` only behind your own verification. */
  verify: InboundWebhookVerifier
  /** Turns the verified bytes into a payload. Default: JSON, or form fields for `application/x-www-form-urlencoded`. */
  parse?: (body: Buffer, headers: InboundWebhookRequest['headers']) => P
  /**
   * Which tenant the call is for — read from the payload (the WhatsApp phone
   * number id, the Twilio `To` number) and looked up in your table. The route
   * itself is not tenant-scoped (`meta.tenant: false`): providers call one URL.
   * `undefined` runs the handler without a tenant.
   */
  resolveTenant?: (payload: P, headers: InboundWebhookRequest['headers']) => string | undefined | Promise<string | undefined>
  /**
   * Runs the handler as that tenant. Default: the request context with
   * `tenant: { id }`. With `@basaltkit/tenancy`, pass
   * `(id, fn) => tenancy.run(id, fn)` so the tenant's database is used.
   */
  runAs?: <T>(tenantId: string, fn: () => Promise<T>) => Promise<T>
  /** Skips a call already handled (providers retry): its key, how long to remember it, where. */
  dedupe?: { key: (payload: P, headers: InboundWebhookRequest['headers']) => string | undefined; ttlMs?: number; store?: InboundWebhookDedupeStore }
  handle: (context: InboundWebhookContext<P>) => unknown | Promise<unknown>
  /** Largest body. Default 1 MiB. */
  maxBytes?: number
  /**
   * Meta-style subscription check: `GET <path>?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`
   * answered with the challenge when the token matches.
   *
   * `verifyToken` is a fixed token (≥ 8 characters), or a function given the
   * token the provider sent that resolves whether it is one of yours — one per
   * tenant, looked up by its hash. A function must answer in constant time
   * itself (compare hashes, never the raw strings).
   */
  challenge?: { verifyToken: string | ((token: string) => boolean | Promise<boolean>) }
  /** Extra route meta (rate limit…). Default `{ tenant: false }`. */
  meta?: RouteMetaDefaults
}

function defaultParse(body: Buffer, headers: InboundWebhookRequest['headers']): unknown {
  const type = String(header(headers, 'content-type') ?? '').toLowerCase()
  const text = body.toString('utf8')
  if (type.startsWith('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text))
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new BasaltError('WEBHOOK_PAYLOAD_INVALID', 'The webhook body is not valid JSON.', { status: 400 })
  }
}

/**
 * A route for a provider calling your app — WhatsApp, Twilio, a payment
 * gateway: the signature is checked on the exact bytes received before
 * anything is parsed, the call is routed to its tenant, retries are skipped,
 * and only then does `handle` run. Adapter-agnostic.
 *
 * ```ts
 * inboundWebhookRoutes({
 *   path: '/webhooks/whatsapp',
 *   verify: metaSignature(env.META_APP_SECRET),
 *   challenge: { verifyToken: env.META_VERIFY_TOKEN },
 *   resolveTenant: (p) => numbers.tenantOf(p.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id),
 *   dedupe: { key: (p) => p.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.id },
 *   handle: ({ payload }) => inbox.receive(payload),
 * })
 * ```
 */
export function inboundWebhookRoutes<P = unknown>(options: InboundWebhookOptions<P>): BasaltRoute[] {
  if (typeof options?.verify !== 'function') throw new TypeError('inboundWebhookRoutes: `verify` is required')
  if (typeof options.handle !== 'function') throw new TypeError('inboundWebhookRoutes: `handle` is required')
  const parse = options.parse ?? (defaultParse as (body: Buffer, headers: InboundWebhookRequest['headers']) => P)
  const dedupeStore = options.dedupe ? (options.dedupe.store ?? new MemoryInboundDedupeStore()) : undefined
  const dedupeTtl = options.dedupe?.ttlMs ?? 24 * 60 * 60_000
  const runAs =
    options.runAs ??
    (<T>(tenantId: string, fn: () => Promise<T>) => runWithContext({ ...(tryCtx() ?? {}), tenant: { id: tenantId } } as never, fn))

  const routes: BasaltRoute[] = [
    route({
      method: 'POST',
      url: options.path,
      body: rawBody({ maxBytes: options.maxBytes ?? 1024 * 1024 }),
      handler: async ({ body, request }) => {
        const inbound: InboundWebhookRequest = { body: body.bytes, headers: request.headers, url: request.url }
        if ((await options.verify(inbound)) !== true) throw new InboundWebhookUnverifiedError()
        const payload = parse(body.bytes, request.headers)
        if (dedupeStore && options.dedupe) {
          const key = options.dedupe.key(payload, request.headers)
          if (key !== undefined && !(await dedupeStore.consume(`${options.path}:${key}`, dedupeTtl))) {
            return { received: true, duplicate: true }
          }
        }
        const tenantId = options.resolveTenant ? await options.resolveTenant(payload, request.headers) : undefined
        const context: InboundWebhookContext<P> = { payload, body: body.bytes, headers: request.headers, tenantId }
        const result = tenantId !== undefined ? await runAs(tenantId, async () => options.handle(context)) : await options.handle(context)
        return result === undefined ? { received: true } : result
      },
    }),
  ]
  if (options.challenge) {
    const verifyToken = options.challenge.verifyToken
    if (typeof verifyToken !== 'function' && (typeof verifyToken !== 'string' || verifyToken.length < 8)) {
      throw new TypeError('inboundWebhookRoutes: `challenge.verifyToken` must be at least 8 characters, or a function')
    }
    routes.push(
      route({
        method: 'GET',
        url: options.path,
        query: z.object({ 'hub.mode': z.string().max(32), 'hub.verify_token': z.string().max(512), 'hub.challenge': z.string().max(512) }),
        handler: async ({ query, reply }) => {
          if (query['hub.mode'] !== 'subscribe') throw new InboundWebhookUnverifiedError()
          const token = query['hub.verify_token']
          const ok =
            typeof verifyToken === 'function'
              ? token !== '' && (await verifyToken(token)) === true
              : sameBytes(Buffer.from(token), Buffer.from(verifyToken))
          if (!ok) throw new InboundWebhookUnverifiedError()
          return reply.code(200).header('content-type', 'text/plain; charset=utf-8').send(query['hub.challenge'])
        },
      }),
    )
  }
  return withRouteMeta(routes, { tenant: false, ...options.meta })
}
