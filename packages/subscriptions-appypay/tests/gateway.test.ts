import { describe, expect, it } from 'vitest'
import { FakePaymentGateway, PaymentLedger, toMinor, WebhookInvalidError, WebhookSecretMissingError } from '@basaltkit/subscriptions'
import {
  AppyPayGateway,
  AppyPayRequestError,
  APPYPAY_WIRE,
  appyPayDescription,
  appyPayOutcome,
  appyPayPhone,
  type AppyPayOptions,
  type FetchLike,
} from '../src/index.js'

const TOKEN_URL = 'https://login.microsoftonline.com/appypaydev.onmicrosoft.com/oauth2/token'
const tokenBody = JSON.stringify({ token_type: 'Bearer', access_token: 'tok-123', expires_in: '3599' })
const GPO = 'GPO_53c70da3-0000-4000-8000-000000000001'
const REF = 'REF_53c70da3-0000-4000-8000-000000000002'
const CHARGES = `POST ${APPYPAY_WIRE.chargesPath}`

type Route = { status: number; body?: string }
// Fake fetch: routes by exact URL (token) or "METHOD path" (API); a route may be a queue of answers.
function fakeFetch(routes: Record<string, Route | Route[]>) {
  const calls: { url: string; method: string; headers?: Record<string, string>; body?: string }[] = []
  const fetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, ...(init?.headers ? { headers: init.headers } : {}), ...(init?.body ? { body: init.body } : {}) })
    const path = url.replace(/^https?:\/\/[^/]+/, '')
    let route = routes[url] ?? routes[`${method} ${path}`]
    if (Array.isArray(route)) route = route.length > 1 ? route.shift() : route[0]
    if (!route) return { ok: false, status: 404, text: async () => 'no route' }
    const r = route
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.body ?? '' }
  }
  return { fetch, calls }
}

const creds = { clientId: 'id', clientSecret: 'sec', tokenUrl: TOKEN_URL, resource: 'res-1', paymentMethods: { express: GPO, reference: REF } }
const opts = (fetch: FetchLike, extra: Partial<AppyPayOptions> = {}): AppyPayOptions => ({ ...creds, sandbox: true, fetch, ...extra })
const fakeOk = (async () => ({ ok: true, status: 200, text: async () => '' })) as FetchLike
const chargeBody = (calls: ReturnType<typeof fakeFetch>['calls']) => JSON.parse(calls.find((c) => c.url.endsWith(APPYPAY_WIRE.chargesPath))!.body!)

// The answers below are AppyPay's, as a production integration receives them.
const REF_ACCEPTED = JSON.stringify({
  id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  responseStatus: {
    successful: true, code: 101, message: 'The request has been accepted for processing.', source: 'REF',
    sourceDetails: { attempt: 1, type: 'NONE', code: 'NONE', message: 'OK' },
    reference: { referenceNumber: '123456789', dueDate: '2026-06-18T15:45:00', entity: '00123' },
  },
})
const GPO_ACCEPTED = JSON.stringify({
  id: '50625c7f-894b-410b-9ee8-6ef958a534d9',
  responseStatus: { successful: true, code: 101, message: 'The request has been accepted for processing.', source: 'GPO', sourceDetails: {} },
})

describe('AppyPayGateway.createPayment', () => {
  it('reference: Azure AD token with resource, a REF charge on the test gateway, the entity + number back', async () => {
    const { fetch, calls } = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 200, body: REF_ACCEPTED } })
    const inst = await new AppyPayGateway(opts(fetch)).createPayment({ billableId: 'acme', amount: 39_900, reference: 'order_1', description: 'Plano Pro — Março' })

    expect(inst).toMatchObject({ id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', status: 'pending', reference: { entity: '00123', reference: '123456789', amount: 39_900 } })

    const token = calls.find((c) => c.url === TOKEN_URL)!
    expect(Object.fromEntries(new URLSearchParams(token.body))).toEqual({ grant_type: 'client_credentials', client_id: 'id', client_secret: 'sec', resource: 'res-1' })

    const charge = calls.find((c) => c.url === `https://gwy-api-tst.appypay.co.ao${APPYPAY_WIRE.chargesPath}`)!
    expect(charge.headers).toMatchObject({ Authorization: 'Bearer tok-123', Accept: APPYPAY_WIRE.syncAccept })
    const body = JSON.parse(charge.body!)
    expect(body).toMatchObject({ amount: 399, currency: 'AOA', paymentMethod: REF, description: 'Plano_Pro_Marco' })
    expect(body.merchantTransactionId).toMatch(/^[A-Za-z0-9]{15}$/)
    expect(body).not.toHaveProperty('paymentInfo') // AppyPay numbers the reference, 72 h validity
    expect(body).not.toHaveProperty('metadata')
    expect((inst.raw as Record<string, unknown>).merchantTransactionId).toBe(body.merchantTransactionId)
  })

  it('a new merchantTransactionId on every charge, even for the same order (AppyPay refuses a reused one)', async () => {
    const { fetch, calls } = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 200, body: REF_ACCEPTED } })
    const gw = new AppyPayGateway(opts(fetch))
    await gw.createPayment({ billableId: 'a', amount: 100, reference: 'same' })
    await gw.createPayment({ billableId: 'a', amount: 100, reference: 'same' })
    const ids = calls.filter((c) => c.url.endsWith(APPYPAY_WIRE.chargesPath)).map((c) => JSON.parse(c.body!).merchantTransactionId)
    expect(new Set(ids).size).toBe(2)
    expect(calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(1) // token cached
  })

  it('the reference at the top level of the answer is read too', async () => {
    const flat = JSON.stringify({ id: 'r2', responseStatus: { successful: true, code: 101 }, reference: { referenceNumber: '555', entity: '01010' } })
    const { fetch } = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 200, body: flat } })
    const inst = await new AppyPayGateway(opts(fetch)).createPayment({ billableId: 'a', amount: 100 })
    expect(inst.reference).toEqual({ entity: '01010', reference: '555', amount: 100 })
  })

  it('express: GPO id, the phone as 9 digits, push.phone back; async only when asked', async () => {
    const { fetch, calls } = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 200, body: GPO_ACCEPTED } })
    const req = { billableId: 'acme', amount: 150_000, customer: { phone: '+244 923 456 789' }, metadata: { appypay_method: 'express' } }
    const inst = await new AppyPayGateway(opts(fetch)).createPayment(req)
    expect(inst).toMatchObject({ id: '50625c7f-894b-410b-9ee8-6ef958a534d9', status: 'pending', push: { phone: '+244 923 456 789' } })
    expect(chargeBody(calls)).toMatchObject({ paymentMethod: GPO, amount: 1500, paymentInfo: { phoneNumber: '923456789' } })
    expect(calls.at(-1)!.headers!.Accept).toBe(APPYPAY_WIRE.syncAccept)

    const asyncRun = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 202, body: JSON.stringify({ id: 'async-1' }) } })
    const queued = await new AppyPayGateway(opts(asyncRun.fetch, { asyncExpress: true })).createPayment(req)
    expect(queued).toMatchObject({ id: 'async-1', status: 'pending' })
    expect(asyncRun.calls.at(-1)!.headers!.Accept).toBe(APPYPAY_WIRE.asyncAccept)
  })

  it('a synchronous express answer that is already Success/100 is paid', async () => {
    const paid = JSON.stringify({ id: 'g1', responseStatus: { successful: true, status: 'Success', code: 100, source: 'GPO' } })
    const { fetch } = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 200, body: paid } })
    const inst = await new AppyPayGateway(opts(fetch)).createPayment({ billableId: 'a', amount: 100, customer: { phone: '923456789' }, metadata: { appypay_method: 'express' } })
    expect(inst.status).toBe('paid')
  })

  it('successful: false is a refusal with AppyPay\'s code, a duplicate is 409', async () => {
    const invalid = JSON.stringify({ id: 'x', responseStatus: { successful: false, code: 726, message: 'Invalid format', sourceDetails: { code: 'INVALID_FORMAT' } } })
    const dup = JSON.stringify({ id: 'x', responseStatus: { successful: false, code: 726, message: 'Duplicated', sourceDetails: { code: 'MERCHANT_DUPLICATED' } } })
    const run = async (body: string) => {
      const { fetch } = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 200, body } })
      return new AppyPayGateway(opts(fetch)).createPayment({ billableId: 'a', amount: 100 }).catch((e: unknown) => e)
    }
    expect(await run(invalid)).toMatchObject({ name: 'AppyPayRequestError', httpStatus: 422, providerCode: 726, message: expect.stringContaining('INVALID_FORMAT') })
    expect(await run(dup)).toMatchObject({ httpStatus: 409, providerCode: 726 })
  })

  it('a 401 renews the token once and repeats the charge', async () => {
    const { fetch, calls } = fakeFetch({
      [TOKEN_URL]: [{ status: 200, body: tokenBody }, { status: 200, body: JSON.stringify({ access_token: 'tok-2', expires_in: 3600 }) }],
      [CHARGES]: [{ status: 401, body: '' }, { status: 200, body: REF_ACCEPTED }],
    })
    const inst = await new AppyPayGateway(opts(fetch)).createPayment({ billableId: 'a', amount: 100 })
    expect(inst.reference?.reference).toBe('123456789')
    const charges = calls.filter((c) => c.url.endsWith(APPYPAY_WIRE.chargesPath))
    expect(charges.map((c) => c.headers!.Authorization)).toEqual(['Bearer tok-123', 'Bearer tok-2'])
    expect(JSON.parse(charges[0]!.body!).merchantTransactionId).toBe(JSON.parse(charges[1]!.body!).merchantTransactionId)
  })

  it('concurrent charges share one token request', async () => {
    const { fetch, calls } = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 200, body: REF_ACCEPTED } })
    const gw = new AppyPayGateway(opts(fetch))
    await Promise.all([1, 2, 3].map((n) => gw.createPayment({ billableId: 'a', amount: n })))
    expect(calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(1)
  })

  it('a token failure names the status, never echoes the body', async () => {
    const { fetch } = fakeFetch({ [TOKEN_URL]: { status: 401, body: 'AADSTS7000215: Invalid client secret sec' } })
    const err = await new AppyPayGateway(opts(fetch)).createPayment({ billableId: 'a', amount: 1 }).then(() => new Error('resolved'), (e: unknown) => e as Error)
    expect(err).toBeInstanceOf(AppyPayRequestError)
    expect(err.message).toContain('401')
    expect(err.message).not.toContain('sec')
  })

  it('refuses before any network call: express without phone, a non-Angolan phone, an unconfigured or unknown method', async () => {
    const { fetch, calls } = fakeFetch({})
    const gw = new AppyPayGateway(opts(fetch))
    const onlyRef = new AppyPayGateway(opts(fetch, { paymentMethods: { reference: REF } }))
    for (const p of [
      gw.createPayment({ billableId: 'a', amount: 1, metadata: { appypay_method: 'express' } }),
      gw.createPayment({ billableId: 'a', amount: 1, customer: { phone: '+351912345678' }, metadata: { appypay_method: 'express' } }),
      onlyRef.createPayment({ billableId: 'a', amount: 1, customer: { phone: '923456789' }, metadata: { appypay_method: 'express' } }),
      gw.createPayment({ billableId: 'a', amount: 1, metadata: { appypay_method: 'constructor' } }),
      gw.createPayment({ billableId: 'a', amount: 1, metadata: { appypay_method: 'card' } }),
    ]) await expect(p).rejects.toBeInstanceOf(AppyPayRequestError)
    expect(calls).toHaveLength(0)
  })

  it('construction checks the configuration', () => {
    expect(() => new AppyPayGateway({ ...creds, resource: '', fetch: fakeOk })).toThrow(/resource/)
    expect(() => new AppyPayGateway({ ...creds, paymentMethods: {}, fetch: fakeOk })).toThrow(/paymentMethods/)
    expect(() => new AppyPayGateway({ ...creds, paymentMethods: { express: REF }, fetch: fakeOk })).toThrow(/GPO_/)
  })

  it('production host by default', async () => {
    const { fetch, calls } = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [CHARGES]: { status: 200, body: REF_ACCEPTED } })
    await new AppyPayGateway({ ...creds, fetch }).createPayment({ billableId: 'a', amount: 1 })
    expect(calls.at(-1)!.url).toBe(`https://gwy-api.appypay.co.ao${APPYPAY_WIRE.chargesPath}`)
  })
})

describe('AppyPayGateway.getPayment', () => {
  const ID = '57af18f2-64b7-4464-a503-3baf741c9f0d'
  const PATH = `GET ${APPYPAY_WIRE.chargesPath}/${ID}`
  const event = (code: number, type = 'Charge') => ({ id: 2648, transactionId: ID, type, actionStatus: false, responseStatus: { successful: false, code, message: 'm', source: 'REF', sourceDetails: {} } })
  // The "REF - Example" of AppyPay's API reference (Get a charge).
  const charge = (extra: Record<string, unknown> = {}) => ({
    id: ID, merchantTransactionId: '131fd130701', type: 'Charge', operation: 'ONE_TIME_PAYMENT', amount: 1.2, currency: 'AOA',
    status: 'SUCCESS', description: 'POSTMAN_Test', disputes: false, applicationFeeAmount: 0, paymentMethod: 'REF',
    transactionEvents: [event(100)], options: {}, reference: { referenceNumber: '123456789', dueDate: '2022-01-01T15:00:00', entity: '00123' },
    ...extra,
  })
  const lookup = (body: unknown, status = 200) => {
    const run = fakeFetch({ [TOKEN_URL]: { status: 200, body: tokenBody }, [PATH]: { status, body: typeof body === 'string' ? body : JSON.stringify(body) } })
    return { ...run, gw: new AppyPayGateway(opts(run.fetch, { webhookSecret: 'callback-token' })) }
  }
  const statusOf = async (extra: Record<string, unknown>) => (await lookup({ payment: charge(extra) }).gw.getPayment(ID)).status

  it('reads a paid reference: a bodyless GET by id, the amount in minor units', async () => {
    const { gw, calls } = lookup({ payment: charge() })
    const inst = await gw.getPayment(ID)
    expect(inst).toMatchObject({ id: ID, status: 'paid', reference: { entity: '00123', reference: '123456789', amount: 120 }, raw: { merchantTransactionId: '131fd130701' } })
    const call = calls.at(-1)!
    expect(call).toMatchObject({ method: 'GET', url: `https://gwy-api-tst.appypay.co.ao${APPYPAY_WIRE.chargesPath}/${ID}` })
    expect(call.headers).toEqual({ Authorization: 'Bearer tok-123', Accept: APPYPAY_WIRE.syncAccept })
    expect(call).not.toHaveProperty('body')
  })

  it('an express charge has no reference and no push', async () => {
    const inst = await lookup({ payment: charge({ paymentMethod: 'GPO', reference: null }) }).gw.getPayment(ID)
    expect(inst.status).toBe('paid')
    expect(inst).not.toHaveProperty('reference')
    expect(inst).not.toHaveProperty('push')
  })

  it('maps the charge status; Success needs a charge event with code 100', async () => {
    for (const status of ['Failed', 'CANCELLED', 'Expired']) expect(await statusOf({ status })).toBe('failed')
    for (const status of ['Requested', 'Pending', 'Whatever', undefined]) expect(await statusOf({ status })).toBe('pending')
    for (const transactionEvents of [[], null, [null], [event(101)], [event(100, 'Refund')]]) expect(await statusOf({ transactionEvents })).toBe('pending')
    expect(await statusOf({ transactionEvents: [event(101), event(100)] })).toBe('paid')
  })

  it('refuses an id that could address another resource, before any request', async () => {
    const { gw, calls } = lookup({ payment: charge() })
    for (const id of ['', '..', 'a/b', 'a?b=1', 'a%2Fb', undefined as unknown as string]) await expect(gw.getPayment(id)).rejects.toMatchObject({ httpStatus: 400 })
    expect(calls).toHaveLength(0)
  })

  it('an unknown charge is 404; an answer that is not this charge is 502', async () => {
    await expect(lookup('', 404).gw.getPayment(ID)).rejects.toMatchObject({ name: 'AppyPayRequestError', httpStatus: 404 })
    for (const body of [{}, 'null', { payment: null }, { payment: charge({ id: 'other' }) }, { payment: charge({ amount: 'abc' }) }, { payment: charge({ amount: null }) }, '<html>'])
      await expect(lookup(body).gw.getPayment(ID)).rejects.toMatchObject({ httpStatus: 502 })
  })

  it('a 401 renews the token once and repeats the lookup', async () => {
    const { fetch, calls } = fakeFetch({
      [TOKEN_URL]: [{ status: 200, body: tokenBody }, { status: 200, body: JSON.stringify({ access_token: 'tok-2', expires_in: 3600 }) }],
      [PATH]: [{ status: 401 }, { status: 200, body: JSON.stringify({ payment: charge() }) }],
    })
    expect((await new AppyPayGateway(opts(fetch)).getPayment(ID)).status).toBe('paid')
    expect(calls.filter((c) => c.method === 'GET').map((c) => c.headers!.Authorization)).toEqual(['Bearer tok-123', 'Bearer tok-2'])
  })

  it('a payment recovered by polling is not applied again by its late callback', async () => {
    const { gw } = lookup({ payment: charge() })
    const ledger = new PaymentLedger()
    await ledger.created({ id: ID, status: 'pending' }, { billableId: 'acme', amount: 120 })
    const inst = await gw.getPayment(ID)
    const amount = toMinor((inst.raw as { amount: number }).amount, 'AOA')
    expect(await ledger.apply({ id: `${ID}:payment.succeeded`, type: 'payment.succeeded', paymentId: ID, amount })).toMatchObject({ fresh: true, record: { status: 'paid' } })
    const late = gw.verifyWebhook(JSON.stringify({ id: ID, amount: 1.2, responseStatus: { successful: true, status: 'Success', code: 100 } }), 'callback-token')!
    expect(late.id).toBe(`${ID}:payment.succeeded`)
    expect(await ledger.apply(late)).toMatchObject({ fresh: false })
  })
})

describe('AppyPayGateway.verifyWebhook', () => {
  const token = 'callback-token-0123456789'
  const gw = new AppyPayGateway({ ...creds, webhookSecret: token, fetch: fakeOk })
  const callback = (status: string | undefined, code: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
      merchantTransactionId: 'ref98765432109',
      amount: 399.0,
      reference: { referenceNumber: '987654321', entity: '00123', dueDate: '2026-06-18T15:45:00' },
      responseStatus: { successful: status !== 'Failed', ...(status ? { status } : {}), code, message: 'm', source: 'REF', sourceDetails: {} },
      ...extra,
    })

  it('Success/100 is paid: the charge id, the amount in minor units', () => {
    expect(gw.verifyWebhook(callback('Success', 100), token)).toMatchObject({
      id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479:payment.succeeded',
      type: 'payment.succeeded',
      paymentId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
      amount: 39_900,
    })
  })

  it('successful: true is not a payment — Pending/101, Requested and Success with another code change nothing', () => {
    expect(gw.verifyWebhook(callback('Pending', 101), token)).toBeNull()
    expect(gw.verifyWebhook(callback('Requested', 319), token)).toBeNull()
    expect(gw.verifyWebhook(callback('Success', 0), token)).toBeNull()
    expect(gw.verifyWebhook(callback('Whatever', 1), token)).toBeNull()
  })

  it('an expired reference (Expired/245, successful: true) is a failure, not a payment', () => {
    expect(gw.verifyWebhook(callback('Expired', 245), token)?.type).toBe('payment.failed')
    expect(gw.verifyWebhook(callback('Cancelled', 300), token)?.type).toBe('payment.failed')
    expect(gw.verifyWebhook(callback('Failed', 900), token)?.type).toBe('payment.failed')
    expect(gw.verifyWebhook(callback(undefined, 900, { responseStatus: { successful: false } }), token)?.type).toBe('payment.failed')
  })

  it('a late Success/100 after an expiry is a distinct event', () => {
    expect(gw.verifyWebhook(callback('Expired', 245), token)!.id).not.toBe(gw.verifyWebhook(callback('Success', 100), token)!.id)
  })

  it('webhookAmountUnit: minor takes the amount as cêntimos', () => {
    const minor = new AppyPayGateway({ ...creds, webhookSecret: token, webhookAmountUnit: 'minor', fetch: fakeOk })
    expect(minor.verifyWebhook(callback('Success', 100, { amount: 39_900 }), token)?.amount).toBe(39_900)
  })

  it('the ?token= is checked, timing-safe; a wrong or missing one is WebhookInvalidError', () => {
    expect(() => gw.verifyWebhook(callback('Success', 100), 'wrong')).toThrow(WebhookInvalidError)
    expect(() => gw.verifyWebhook(callback('Success', 100), undefined)).toThrow(WebhookInvalidError)
  })

  it('fails closed without a token, or with a blank one', () => {
    expect(() => new AppyPayGateway({ ...creds, fetch: fakeOk }).verifyWebhook(callback('Success', 100), 'x')).toThrow(WebhookSecretMissingError)
    expect(() => new AppyPayGateway({ ...creds, webhookSecret: '   ', fetch: fakeOk }).verifyWebhook(callback('Success', 100), '   ')).toThrow(WebhookSecretMissingError)
  })

  it('an authenticated but malformed callback is WebhookInvalidError (400), not a crash', () => {
    for (const body of ['{not json', 'null', JSON.stringify({ id: 'x' }), callback('Success', 100, { amount: 'abc' }), callback('Success', 100, { id: null }), callback('Success', 100, { amount: undefined })]) {
      expect(() => gw.verifyWebhook(body, token)).toThrow(WebhookInvalidError)
    }
  })
})

describe('helpers', () => {
  it('appyPayOutcome', () => {
    expect(appyPayOutcome({ successful: true, status: 'SUCCESS', code: 100 })).toBe('paid')
    expect(appyPayOutcome({ successful: true, status: 'success', code: '100' as unknown as number })).toBe('paid')
    expect(appyPayOutcome({ successful: true, code: 101 })).toBeUndefined()
    expect(appyPayOutcome(undefined)).toBeUndefined()
  })

  it('appyPayDescription: letters, digits and _ only, ≤50, never shorter than 3', () => {
    expect(appyPayDescription('Fatura nº 12/2026 — Acção')).toBe('Fatura_n_122026_Accao')
    expect(appyPayDescription('  ')).toBe('Pagamento')
    expect(appyPayDescription('ok')).toBe('Pagamento')
    expect(appyPayDescription('x'.repeat(80))).toHaveLength(50)
  })

  it('appyPayPhone', () => {
    expect(['923456789', '+244923456789', '00244 923 456 789', '244-923-456-789'].map(appyPayPhone)).toEqual(Array(4).fill('923456789'))
    expect(() => appyPayPhone('12345')).toThrow(AppyPayRequestError)
  })

  it('the gateway is a PaymentGateway like the fake', () => {
    const shape = (g: object) => ['createPayment', 'verifyWebhook'].every((k) => typeof (g as Record<string, unknown>)[k] === 'function')
    expect(shape(new AppyPayGateway({ ...creds, fetch: fakeOk }))).toBe(shape(new FakePaymentGateway()))
  })
})
