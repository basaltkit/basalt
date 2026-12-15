import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { type Container, ctx } from '@basaltkit/core'
import { type BasaltRoute, rawBody, route, stream, withRouteMeta, type RouteMetaDefaults } from '@basaltkit/http'
import { z } from 'zod'
import { hashSigningToken, SIGNATURES, type SignatureDriver, signersInTurn, type Signatures } from './signatures.js'
import { SignatureClosedError, SignatureError, SignatureOutOfOrderError, type SignatureRequest, type Signer } from './types.js'

/** Strip trailing slashes without a regex (a `/\/+$/` on caller input is a ReDoS shape). */
function trimSlashes(path: string): string {
  let end = path.length
  while (end > 0 && path.charCodeAt(end - 1) === 47) end -= 1
  return path.slice(0, end)
}

export interface LinkDriverOptions {
  /**
   * The signing page for a token — your frontend page, which calls
   * {@link signingRoutes}. Put the tenant in the host so the request resolves
   * to it: `(token) => \`https://${tenant.domain}/assinar/${token}\``.
   */
  url: (token: string, context: { request: SignatureRequest; signer: Signer }) => string
}

/**
 * Simple electronic signatures hosted by the app — no provider. Each signer
 * gets a one-time link (a 256-bit token; only its hash is stored); they read
 * the document, type their name, accept a consent text, and the app records
 * the evidence: when, from which IP and user agent, what they typed, and the
 * SHA-256 of the exact document shown.
 *
 * This is a *simple* electronic signature (eIDAS "SES"): evidence of intent,
 * not a qualified signature with a certificate. Use a provider driver where
 * the law or the counterparty requires an advanced or qualified one.
 */
export function linkDriver(options: LinkDriverOptions): SignatureDriver {
  if (typeof options?.url !== 'function') throw new TypeError('linkDriver: `url` must be a function')
  return {
    name: 'link',
    async send(request) {
      const signers: Record<string, { tokenHash: string; link: string }> = {}
      for (const signer of request.signers) {
        const token = randomBytes(32).toString('base64url')
        signers[signer.id] = { tokenHash: hashSigningToken(token), link: options.url(token, { request, signer }) }
      }
      return { signers }
    },
  }
}

export interface SigningRoutesOptions {
  /** Default `/signatures/sign`. The routes are `GET :token`, `GET :token/document`, `POST :token/sign`, `POST :token/decline`. */
  prefix?: string
  /**
   * Route meta defaults. The routes are public — the token is the credential —
   * and send `Cache-Control: no-store` and `Referrer-Policy: no-referrer` (the
   * token is in the URL). Add a rate limit: `{ rateLimit: { max: 30, timeWindow: '1m' } }`.
   */
  meta?: RouteMetaDefaults
  /**
   * The consent text the signer accepts — recorded verbatim in the evidence.
   * Default: an English sentence; pass your own, in your users' language.
   */
  consent?: string
  /**
   * Require a one-time code before signing — sent to the signer by SMS or
   * email, so a forwarded link alone cannot sign. Adds `POST :token/code`
   * (sends a code) and makes `code` required on `POST :token/sign`. `codes` is
   * `new OneTimeCodes(…)` from `@basaltkit/auth`, or any object with the same
   * `issue` / `verify`.
   */
  otp?: SigningOtpOptions
}

export interface SigningCodeVerifier {
  issue(subject: string): Promise<string>
  verify(subject: string, code: string): Promise<boolean>
}

export interface SigningOtpOptions {
  codes: SigningCodeVerifier
  /** Delivers the code — `smsChannel`, the mailer… Never log it. */
  send: (input: { request: SignatureRequest; signer: Signer; code: string }) => Promise<void>
  /** Recorded in the evidence (`secondFactor.channel`), e.g. `'sms'`. */
  channel?: string
}

/** The code needed to sign is missing or wrong (or expired, or used up). */
export class SignatureCodeInvalidError extends SignatureError {
  constructor() {
    super('SIGNATURE_CODE_INVALID', 'The confirmation code is not valid.', 400)
  }
}

export const DEFAULT_SIGNING_CONSENT =
  'I have read the document and I sign it electronically. I agree that this electronic signature has the same effect as my handwritten signature.'

const signatures = (): Signatures => (ctx().container as Container).get(SIGNATURES)
const tokenParams = z.object({ token: z.string().min(20).max(200) })

const view = (request: SignatureRequest, signer: Signer, now: number) => ({
  title: request.title,
  ...(request.message !== undefined ? { message: request.message } : {}),
  document: request.document,
  signer: { name: signer.name, email: signer.email, status: signer.status },
  status: request.status === 'sent' && request.expiresAt <= now ? 'expired' : request.status,
  yourTurn: request.status === 'sent' && signersInTurn(request).some((s) => s.id === signer.id),
  expiresAt: request.expiresAt,
})

const clientOf = (request: { ip?: string; headers: Record<string, string | string[] | undefined> }) => {
  const agent = request.headers['user-agent']
  return {
    ...(request.ip !== undefined ? { ip: request.ip } : {}),
    ...(typeof agent === 'string' ? { userAgent: agent } : {}),
  }
}

/**
 * The public routes behind a {@link linkDriver} link: what the signer sees,
 * the document itself (refused if it changed since it was sent), and the
 * sign / decline actions. An unknown, foreign-tenant or malformed token is a
 * plain 404 — a link never reveals whether a request exists.
 */
export function signingRoutes(options: SigningRoutesOptions = {}): BasaltRoute[] {
  const prefix = trimSlashes(options.prefix ?? '/signatures/sign')
  const consent = options.consent ?? DEFAULT_SIGNING_CONSENT
  const otp = options.otp
  if (otp && (typeof otp.codes?.issue !== 'function' || typeof otp.codes.verify !== 'function' || typeof otp.send !== 'function')) {
    throw new TypeError('signingRoutes: `otp` needs `codes` (issue/verify) and `send`')
  }
  const codeSubject = (request: SignatureRequest, signer: Signer) => `signature:${request.id}:${signer.id}`
  const routes: BasaltRoute[] = [
    route({
      method: 'GET',
      url: `${prefix}/:token`,
      params: tokenParams,
      handler: async ({ params }) => {
        const { request, signer } = await signatures().byToken(params.token)
        return { ...view(request, signer, Date.now()), consent, codeRequired: otp !== undefined }
      },
    }),
    route({
      method: 'GET',
      url: `${prefix}/:token/document`,
      params: tokenParams,
      handler: async ({ params }) => {
        const s = signatures()
        const { request } = await s.byToken(params.token)
        const document = await s.document(request)
        // A PDF renders in the browser's viewer; anything else downloads, so a
        // stored HTML or SVG can never run on this origin.
        return stream(Readable.from([Buffer.from(document.bytes)]), {
          contentType: request.document.contentType,
          contentLength: document.bytes.byteLength,
          filename: request.document.name,
          disposition: request.document.contentType === 'application/pdf' ? 'inline' : 'attachment',
        })
      },
    }),
    route({
      method: 'POST',
      url: `${prefix}/:token/sign`,
      params: tokenParams,
      body: z.object({ typedName: z.string().min(1).max(200), consent: z.literal(true), code: z.string().max(20).optional() }),
      handler: async ({ params, body, request }) => {
        const s = signatures()
        if (otp) {
          const { request: signatureRequest, signer } = await s.byToken(params.token)
          if (body.code === undefined || !(await otp.codes.verify(codeSubject(signatureRequest, signer), body.code))) {
            throw new SignatureCodeInvalidError()
          }
        }
        const updated = await s.signWithToken(params.token, {
          typedName: body.typedName,
          consent,
          ...clientOf(request),
          ...(otp ? { secondFactor: { method: 'otp', ...(otp.channel !== undefined ? { channel: otp.channel } : {}) } } : {}),
        })
        return { status: updated.status }
      },
    }),
    route({
      method: 'POST',
      url: `${prefix}/:token/decline`,
      params: tokenParams,
      body: z.object({ reason: z.string().max(1000).optional() }),
      handler: async ({ params, body, request }) => {
        const updated = await signatures().declineWithToken(params.token, {
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
          ...clientOf(request),
        })
        return { status: updated.status }
      },
    }),
  ]
  if (otp) {
    routes.push(
      route({
        method: 'POST',
        url: `${prefix}/:token/code`,
        params: tokenParams,
        handler: async ({ params }) => {
          const { request, signer } = await signatures().byToken(params.token)
          if (request.status !== 'sent' || signer.status !== 'pending') throw new SignatureClosedError(request.status)
          if (!signersInTurn(request).some((s) => s.id === signer.id)) throw new SignatureOutOfOrderError()
          const code = await otp.codes.issue(codeSubject(request, signer))
          await otp.send({ request, signer, code })
          return { sent: true }
        },
      }),
    )
  }
  return withRouteMeta(routes, {
    responseHeaders: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    ...options.meta,
  })
}

export interface SignatureWebhookRoutesOptions {
  /** Default `/signatures/webhooks`; one route per driver with `parseWebhook`: `POST <prefix>/<driver>`. */
  prefix?: string
  /** Largest webhook body. Default 1 MiB. */
  maxBytes?: number
  /**
   * Route meta defaults. Default `{ tenant: false }`: a provider calls one URL
   * for every tenant, so the store must find a request by `providerRef` across
   * tenants (see `SignatureStore.findByProviderRef`).
   */
  meta?: RouteMetaDefaults
}

/**
 * Receives provider webhooks: the driver verifies and parses the call
 * (`parseWebhook` — it must check the provider's signature and throw a
 * `SignatureError` with status 401 to refuse), then each event moves its
 * request on. Late or replayed events for a closed request are ignored.
 */
export function signatureWebhookRoutes(drivers: SignatureDriver[], options: SignatureWebhookRoutesOptions = {}): BasaltRoute[] {
  const prefix = trimSlashes(options.prefix ?? '/signatures/webhooks')
  const routes = drivers
    .filter((d) => typeof d.parseWebhook === 'function')
    .map((driver) =>
      route({
        method: 'POST',
        url: `${prefix}/${driver.name}`,
        body: rawBody({ maxBytes: options.maxBytes ?? 1024 * 1024 }),
        handler: async ({ body, request }) => {
          let events
          try {
            events = await driver.parseWebhook!({ headers: request.headers, body: body.bytes })
          } catch (error) {
            if (error instanceof SignatureError) throw error
            throw new SignatureError('SIGNATURE_WEBHOOK_REFUSED', 'The webhook could not be verified.', 401)
          }
          let applied = 0
          for (const event of events) if (await signatures().applyProviderEvent(driver.name, event)) applied += 1
          return { received: events.length, applied }
        },
      }),
    )
  return withRouteMeta(routes, { tenant: false, ...options.meta })
}
