import { randomInt, timingSafeEqual } from 'node:crypto'
import {
  assertMinorUnits,
  requireWebhookSecret,
  toMajor,
  toMinor,
  WebhookInvalidError,
  type PaymentEvent,
  type PaymentGateway,
  type PaymentInstruction,
  type PaymentRequest,
} from '@basaltkit/subscriptions'

/**
 * AppyPay (https://www.appypay.co.ao) driver for the `@basaltkit/subscriptions`
 * `PaymentGateway` contract, over the AppyPay Charges API (`/v2.0/charges`):
 *
 *  - **express**   — Multicaixa Express (GPO): a push prompt to the customer's
 *                    phone (returns `PaymentInstruction.push`).
 *  - **reference** — a Multicaixa reference (REF) to pay at an ATM or in the
 *                    bank app (returns `PaymentInstruction.reference`).
 *
 * The wire details below are the ones a production AppyPay integration runs
 * on: Azure AD client-credentials tokens with a `resource`, per-merchant
 * `paymentMethod` ids (`GPO_<uuid>` / `REF_<uuid>`), a ≤15-character
 * alphanumeric `merchantTransactionId` that must be new on every charge, the
 * answer in `responseStatus`, and a webhook authenticated by a static token in
 * the callback URL's query string (`?token=`), not by a signature.
 */

/** Minimal fetch surface — the global `fetch` (Node 18+/browsers) is assignable. */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

export type AppyPayMethod = 'express' | 'reference'

/** AppyPay wire constants — one place, so a protocol change is one edit. */
const WIRE = {
  chargesPath: '/v2.0/charges',
  /** Synchronous answer (default): the charge's outcome is in the response. */
  syncAccept: 'application/json',
  /** Asynchronous answer: HTTP 202 with the charge id; the outcome only by webhook. */
  asyncAccept: 'application/vnd.appypay.asyncapi+json',
  /** The prefix each method's merchant id carries — a misconfiguration caught at construction. */
  methodPrefix: { express: 'GPO_', reference: 'REF_' } as Record<AppyPayMethod, string>,
  /** `merchantTransactionId`: alphanumeric, at most 15 characters, unique per charge (726 MERCHANT_DUPLICATED otherwise). */
  merchantTransactionIdLength: 15,
  /** `description`: letters, digits and `_` only (726 INVALID_FORMAT otherwise). */
  descriptionMaxLength: 50,
  /** "The payment has been successfully registered" — the only code that confirms a payment. */
  paidCode: 100,
  /**
   * `responseStatus.status` values that end a charge without payment. `successful`
   * is NOT the outcome: AppyPay sends `successful: true` for Pending/101 and for an
   * expired reference (Expired/245) too.
   */
  failedStatuses: ['failed', 'cancelled', 'canceled', 'expired'],
} as const

const PROD = 'https://gwy-api.appypay.co.ao'
const SANDBOX = 'https://gwy-api-tst.appypay.co.ao'

export interface AppyPayOptions {
  /** OAuth2 client id (AppyPay backoffice → Developers). */
  clientId: string
  /** OAuth2 client secret. */
  clientSecret: string
  /**
   * OAuth2 token endpoint (full URL) — an Azure AD tenant's, e.g.
   * `https://login.microsoftonline.com/<tenant>.onmicrosoft.com/oauth2/token`.
   */
  tokenUrl: string
  /** OAuth2 `resource` the token is issued for (from the backoffice). Different per environment. */
  resource: string
  /**
   * Your merchant's `paymentMethod` ids, from the backoffice — they are per merchant
   * and per environment, not an enum: `express` is a `GPO_<uuid>`, `reference` a
   * `REF_<uuid>`. Configure the methods you use.
   */
  paymentMethods: { express?: string; reference?: string }
  /** API base URL. Defaults to production, or the test gateway when `sandbox: true`. */
  baseUrl?: string
  sandbox?: boolean
  /** Method used when the request doesn't pick one (`metadata.appypay_method`). Default `'reference'`. */
  defaultMethod?: AppyPayMethod
  /**
   * Ask for Multicaixa Express charges asynchronously: AppyPay answers 202 at once
   * and the outcome arrives only by webhook. The default (synchronous) holds the
   * request until the customer answers the prompt — up to ~90 s. References are
   * always synchronous: the entity and reference number come in the answer.
   */
  asyncExpress?: boolean
  /**
   * The static token you appended to the callback URL registered in the AppyPay
   * backoffice (`https://…/webhooks/appypay?token=<this>`). Required to receive
   * webhooks: without it (or with an empty one) `verifyWebhook` throws
   * `WebhookSecretMissingError` (fail closed). Generate a long random value.
   */
  webhookSecret?: string
  /**
   * Unit of the webhook's `amount`. AppyPay reports the decimal amount the charge
   * was created with (`1500.00`), so the default is `'major'`; set `'minor'` if
   * your account's callbacks carry cêntimos.
   */
  webhookAmountUnit?: 'major' | 'minor'
  /** Per-request timeout in ms. Default 100 000 — above AppyPay's ~90 s synchronous wait. */
  timeoutMs?: number
  /** Injected fetch. Defaults to the global `fetch`. */
  fetch?: FetchLike
}

export class AppyPayRequestError extends Error {
  constructor(
    readonly httpStatus: number,
    message: string,
    /** `responseStatus.code` when AppyPay answered with one (726 = duplicate / invalid format). */
    readonly providerCode?: number,
  ) {
    super(`AppyPay request failed (${httpStatus}): ${message}`)
    this.name = 'AppyPayRequestError'
  }
}

/** AppyPay's verdict on a charge or callback. */
interface ResponseStatus {
  successful?: boolean
  status?: string
  code?: number
  message?: string
  source?: string
  sourceDetails?: { code?: string; type?: string; message?: string } | null
  reference?: { referenceNumber?: string; entity?: string; dueDate?: string }
}

/** A charge as `GET /charges/{id}` reports it — not the shape of a charge answer or a callback. */
interface ChargeRecord {
  id?: string
  amount?: number | string
  currency?: string
  status?: string
  transactionEvents?: Array<{ type?: string; responseStatus?: ResponseStatus } | null> | null
  reference?: { referenceNumber?: string; entity?: string; dueDate?: string } | null
}

type Outcome = 'paid' | 'failed' | 'pending'

/** Map `responseStatus` to an outcome. Paid only on Success/100; `successful` alone proves nothing. */
export function appyPayOutcome(status: ResponseStatus | undefined): Outcome | undefined {
  if (!status) return undefined
  const s = String(status.status ?? '').trim().toLowerCase()
  if (s === 'success') return Number(status.code) === WIRE.paidCode ? 'paid' : undefined
  if (s === 'pending' || s === 'requested') return 'pending'
  if ((WIRE.failedStatuses as readonly string[]).includes(s)) return 'failed'
  if (!s && status.successful === false) return 'failed'
  return undefined
}

/**
 * The outcome of a charge read back with `GET /charges/{id}`. The verdict is the
 * charge's own `status`; "Success" also needs a charge event with code 100, the same
 * rule as the callback, so an unexplained Success stays pending. An event's
 * `successful` is ignored: AppyPay documents a paid reference with `successful: false`.
 */
function chargeOutcome(charge: ChargeRecord): Outcome {
  const s = String(charge.status ?? '').trim().toLowerCase()
  if ((WIRE.failedStatuses as readonly string[]).includes(s)) return 'failed'
  if (s !== 'success') return 'pending'
  // A refund or reverse is an event of the charge too, and also ends in code 100.
  const events = Array.isArray(charge.transactionEvents) ? charge.transactionEvents : []
  const confirmed = events.some((event) =>
    String(event?.type ?? 'charge').toLowerCase() === 'charge' && Number(event?.responseStatus?.code) === WIRE.paidCode)
  return confirmed ? 'paid' : 'pending'
}

/** A charge description AppyPay accepts: letters, digits and `_`, no spaces, ≤50. */
export function appyPayDescription(text: string | undefined): string {
  const out = (text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/[^A-Za-z0-9]/g, ''))
    .filter(Boolean)
    .join('_')
    .slice(0, WIRE.descriptionMaxLength)
    .replace(/_+$/, '')
  return out.length >= 3 ? out : 'Pagamento'
}

/** The 9-digit Angolan mobile number GPO wants (`923456789`), from `+244 923 456 789` and friends. */
export function appyPayPhone(phone: string): string {
  let digits = phone.replace(/\D/g, '')
  if (digits.length === 12 && digits.startsWith('244')) digits = digits.slice(3)
  if (digits.length === 14 && digits.startsWith('00244')) digits = digits.slice(5)
  if (!/^9\d{8}$/.test(digits)) {
    throw new AppyPayRequestError(400, `Multicaixa Express needs an Angolan mobile number (9XXXXXXXX), got "${phone}"`)
  }
  return digits
}

const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** A fresh `merchantTransactionId`: AppyPay refuses a reused one, so every charge — a retry too — gets its own. */
function merchantTransactionId(): string {
  let id = ''
  for (let i = 0; i < WIRE.merchantTransactionIdLength; i++) id += ALPHANUMERIC[randomInt(ALPHANUMERIC.length)]
  return id
}

export class AppyPayGateway implements PaymentGateway {
  readonly name = 'appypay'
  private readonly clientId: string
  private readonly clientSecret: string
  private readonly tokenUrl: string
  private readonly resource: string
  private readonly methods: Partial<Record<AppyPayMethod, string>>
  private readonly baseUrl: string
  private readonly defaultMethod: AppyPayMethod
  private readonly asyncExpress: boolean
  private readonly webhookSecret: string | undefined
  private readonly webhookAmountUnit: 'major' | 'minor'
  private readonly timeoutMs: number
  private readonly fetchImpl: FetchLike
  private token: { value: string; expiresAt: number } | undefined
  private pendingToken: Promise<string> | undefined

  constructor(options: AppyPayOptions) {
    for (const key of ['clientId', 'clientSecret', 'tokenUrl', 'resource'] as const) {
      if (!options[key]) throw new Error(`AppyPayGateway: options.${key} is required`)
    }
    this.clientId = options.clientId
    this.clientSecret = options.clientSecret
    this.tokenUrl = options.tokenUrl
    this.resource = options.resource
    this.methods = {}
    for (const method of ['express', 'reference'] as const) {
      const id = options.paymentMethods?.[method]
      if (!id) continue
      if (!id.startsWith(WIRE.methodPrefix[method])) {
        throw new Error(`AppyPayGateway: paymentMethods.${method} must be your ${WIRE.methodPrefix[method]}<uuid> id from the AppyPay backoffice, got "${id}"`)
      }
      this.methods[method] = id
    }
    if (Object.keys(this.methods).length === 0) {
      throw new Error('AppyPayGateway: options.paymentMethods needs at least one of express (GPO_…) or reference (REF_…)')
    }
    let baseUrl = options.baseUrl ?? (options.sandbox ? SANDBOX : PROD)
    while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1)
    this.baseUrl = baseUrl
    this.defaultMethod = options.defaultMethod ?? 'reference'
    this.asyncExpress = options.asyncExpress ?? false
    this.webhookSecret = options.webhookSecret
    this.webhookAmountUnit = options.webhookAmountUnit ?? 'major'
    this.timeoutMs = options.timeoutMs ?? 100_000
    const f = options.fetch ?? (globalThis.fetch as FetchLike | undefined)
    if (!f) throw new Error('AppyPayGateway: no fetch available — pass options.fetch')
    this.fetchImpl = f
  }

  private async send(url: string, init: { method: string; headers: Record<string, string>; body?: string }) {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) })
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      throw new AppyPayRequestError(timedOut ? 504 : 503, timedOut ? `no answer within ${this.timeoutMs} ms` : String((error as Error)?.message ?? error))
    }
  }

  /** An OAuth2 client-credentials bearer token, cached until a minute before it expires; one fetch at a time. */
  private accessToken(refresh = false): Promise<string> {
    if (!refresh && this.token && this.token.expiresAt - 60_000 > Date.now()) return Promise.resolve(this.token.value)
    this.pendingToken ??= this.fetchToken().finally(() => { this.pendingToken = undefined })
    return this.pendingToken
  }

  private async fetchToken(): Promise<string> {
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.clientId,
      client_secret: this.clientSecret,
      resource: this.resource,
    })
    const res = await this.send(this.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    })
    const text = await res.text()
    // The token endpoint's body can echo request details; keep only the status.
    if (!res.ok) throw new AppyPayRequestError(502, `token endpoint answered ${res.status}`)
    let data: Record<string, unknown>
    try {
      data = JSON.parse(text) as Record<string, unknown>
    } catch {
      throw new AppyPayRequestError(502, 'token endpoint answered with something other than JSON')
    }
    const value = data.access_token
    if (typeof value !== 'string' || !value) throw new AppyPayRequestError(502, 'no access_token in token response')
    const expiresIn = Number(data.expires_in)
    this.token = { value, expiresAt: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000 }
    return value
  }

  /** Call the Charges API; on 401 the token is renewed once and the same request sent again. */
  private async request(method: 'GET' | 'POST', path: string, accept: string, body?: Record<string, unknown>): Promise<{ status: number; data: Record<string, unknown> }> {
    const attempt = async (refresh: boolean) =>
      this.send(this.baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${await this.accessToken(refresh)}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          Accept: accept,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    let res = await attempt(false)
    if (res.status === 401) res = await attempt(true)
    const text = await res.text()
    let data: Record<string, unknown> = {}
    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>
      } catch {
        if (res.ok) throw new AppyPayRequestError(502, 'charges answered with something other than JSON')
      }
    }
    if (!res.ok) {
      const rs = responseStatus(data)
      throw new AppyPayRequestError(res.status, rs?.message ?? (text.slice(0, 300) || `HTTP ${res.status}`), rs?.code)
    }
    return { status: res.status, data }
  }

  async createPayment(request: PaymentRequest): Promise<PaymentInstruction> {
    // The caller picks a method via metadata.appypay_method; else the default.
    const method = (request.metadata?.appypay_method ?? this.defaultMethod) as AppyPayMethod
    // Own keys only: `'constructor' in WIRE.methodPrefix` is true through the prototype.
    if (typeof method !== 'string' || !Object.hasOwn(WIRE.methodPrefix, method)) {
      throw new AppyPayRequestError(400, `unknown AppyPay method: ${String(method)}`)
    }
    const paymentMethod = this.methods[method]
    if (!paymentMethod) throw new AppyPayRequestError(400, `AppyPay method "${method}" is not configured (options.paymentMethods.${method})`)
    if (method === 'express' && !request.customer?.phone) {
      throw new AppyPayRequestError(400, 'Multicaixa Express (express) requires customer.phone')
    }
    assertMinorUnits(request.amount)
    const currency = (request.currency ?? 'AOA').toUpperCase()

    const charge: Record<string, unknown> = {
      // AppyPay takes the major-unit decimal; `request.amount` is minor units.
      amount: Number(toMajor(request.amount, currency).toFixed(2)),
      currency,
      paymentMethod,
      description: appyPayDescription(request.description ?? request.reference),
      merchantTransactionId: merchantTransactionId(),
      // Express needs the phone; a reference without paymentInfo gets a number and
      // AppyPay's default validity (72 h). A custom due date would need us to supply
      // the reference number too (error 719), so `expiresAt` is not sent.
      ...(method === 'express' ? { paymentInfo: { phoneNumber: appyPayPhone(request.customer!.phone!) } } : {}),
    }

    const accept = method === 'express' && this.asyncExpress ? WIRE.asyncAccept : WIRE.syncAccept
    const { status, data } = await this.request('POST', WIRE.chargesPath, accept, charge)
    const rs = responseStatus(data)
    if (rs?.successful === false) {
      const detail = rs.sourceDetails?.code && rs.sourceDetails.code !== 'NONE' ? ` (${rs.sourceDetails.code})` : ''
      throw new AppyPayRequestError(rs.code === 726 && rs.sourceDetails?.code === 'MERCHANT_DUPLICATED' ? 409 : 422, `${rs.message ?? 'charge refused'}${detail}`, rs.code)
    }
    if (!rs && status !== 202) throw new AppyPayRequestError(502, 'charges answered without responseStatus')

    const id = String(data.id ?? '')
    if (!id) throw new AppyPayRequestError(502, 'charges answered without an id')
    const outcome = appyPayOutcome(rs)
    const base: PaymentInstruction = {
      id,
      status: outcome === 'paid' ? 'paid' : outcome === 'failed' ? 'failed' : 'pending',
      raw: { ...data, merchantTransactionId: charge.merchantTransactionId },
    }
    if (method === 'express') return { ...base, push: { phone: request.customer!.phone! } }

    // The reference sits in responseStatus.reference, or at the top level in some answers.
    const ref = (rs?.reference ?? data.reference) as ResponseStatus['reference'] | undefined
    const entity = ref?.entity ?? (data.entity as string | undefined)
    const number = ref?.referenceNumber ?? (data.referenceNumber as string | undefined)
    if (!entity || !number) throw new AppyPayRequestError(502, 'reference charge answered without entity/referenceNumber')
    return { ...base, reference: { entity: String(entity), reference: String(number), amount: request.amount } }
  }

  /**
   * Read a charge back (`GET /v2.0/charges/{id}`) — the fallback for a callback that
   * never arrived. `id` is the one `createPayment` returned. `paid` only when the
   * charge is Success with a code-100 event; anything undecided is `pending`.
   *
   * `raw` is AppyPay's charge, with its `amount` in the major unit. There is no
   * `push`: AppyPay does not return the customer's phone. An unknown id throws
   * `AppyPayRequestError` with `httpStatus: 404`.
   */
  async getPayment(id: string): Promise<PaymentInstruction> {
    // The id goes into the URL path: nothing that could address another resource.
    if (typeof id !== 'string' || !/^[A-Za-z0-9-]+$/.test(id)) throw new AppyPayRequestError(400, 'invalid AppyPay charge id')
    const { data } = await this.request('GET', `${WIRE.chargesPath}/${id}`, WIRE.syncAccept)
    const charge = data?.payment as ChargeRecord | null | undefined
    if (!charge || typeof charge !== 'object') throw new AppyPayRequestError(502, 'charge lookup answered without a payment')
    // Never report one charge's outcome as another's.
    if (String(charge.id ?? '').toLowerCase() !== id.toLowerCase()) throw new AppyPayRequestError(502, 'charge lookup answered with another charge')

    const instruction: PaymentInstruction = { id, status: chargeOutcome(charge), raw: charge }
    const { entity, referenceNumber } = charge.reference ?? {}
    if (!entity || !referenceNumber) return instruction
    const amount = Number(charge.amount)
    if (charge.amount == null || !Number.isFinite(amount) || amount < 0) throw new AppyPayRequestError(502, 'charge lookup answered without a valid amount')
    return {
      ...instruction,
      reference: { entity: String(entity), reference: String(referenceNumber), amount: toMinor(amount, charge.currency ?? 'AOA') },
    }
  }

  /**
   * Authenticate and translate an AppyPay callback. AppyPay does not sign its
   * callbacks: the URL you register carries a static `?token=`, and that token is
   * what you pass as `signature` (`request.query.token`).
   *
   * Returns `payment.succeeded` only on Success/100, `payment.failed` on
   * Failed / Cancelled / Expired (or `successful: false` without a status), and
   * `null` for anything else (Pending, Requested, Success with another code) —
   * those leave the payment as it is.
   */
  verifyWebhook(rawBody: string, signature: string | undefined): PaymentEvent | null {
    // Fail closed: without a configured token we cannot authenticate the
    // callback, and an unauthenticated one lets anyone forge a `payment.succeeded`.
    const secret = requireWebhookSecret('AppyPayGateway', this.webhookSecret)
    const a = Buffer.from(signature ?? '', 'utf8')
    const b = Buffer.from(secret, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new WebhookInvalidError()

    type Payload = {
      id?: string | number
      merchantTransactionId?: string
      amount?: string | number
      reference?: { referenceNumber?: string; entity?: string; dueDate?: string }
      responseStatus?: ResponseStatus
    }
    // An authenticated but malformed body is a bad delivery (400), not a crash (500).
    let payload: Payload
    try {
      payload = JSON.parse(rawBody) as Payload
    } catch {
      throw new WebhookInvalidError()
    }
    if (!payload || typeof payload !== 'object' || !payload.responseStatus || typeof payload.responseStatus !== 'object') {
      throw new WebhookInvalidError()
    }
    const outcome = appyPayOutcome(payload.responseStatus)
    if (outcome !== 'paid' && outcome !== 'failed') return null
    // The charge id is what createPayment returned as the instruction id.
    const paymentId = payload.id == null ? '' : String(payload.id)
    if (!paymentId) throw new WebhookInvalidError()

    let amount = 0
    if (payload.amount != null && payload.amount !== '') {
      const n = Number(payload.amount)
      if (!Number.isFinite(n) || n < 0) throw new WebhookInvalidError()
      amount = this.webhookAmountUnit === 'minor' ? Math.round(n) : toMinor(n, 'AOA')
    } else if (outcome === 'paid') {
      // A confirmed payment without an amount cannot be checked against the charge.
      throw new WebhookInvalidError()
    }
    const type = outcome === 'paid' ? 'payment.succeeded' : 'payment.failed'
    return {
      // The outcome is part of the idempotency key: an Expired callback and a late
      // Success/100 for the same charge carry the same id, and the payment must
      // not be dropped as a duplicate of the expiry.
      id: `${paymentId}:${type}`,
      type,
      paymentId,
      amount,
      // AppyPay echoes neither metadata nor your order reference: correlate by
      // paymentId (the charge id), as the Payments ledger does.
      raw: payload,
    }
  }
}

/** `responseStatus` from a charge answer — nested, or flattened at the top level in some flows. */
function responseStatus(data: Record<string, unknown>): ResponseStatus | undefined {
  const nested = data.responseStatus
  if (nested && typeof nested === 'object') return nested as ResponseStatus
  if ('successful' in data || 'code' in data) return data as ResponseStatus
  return undefined
}

export { WIRE as APPYPAY_WIRE }
