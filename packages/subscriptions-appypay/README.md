# @basaltkit/subscriptions-appypay

[AppyPay](https://www.appypay.co.ao) payment gateway driver for [`@basaltkit/subscriptions`](https://github.com/basaltkit/basalt/tree/main/packages/subscriptions) — **Multicaixa Express (push) and Multicaixa reference payments for Angola (AOA)**, over the AppyPay Charges API (`/v2.0/charges`).

Where [`@basaltkit/subscriptions-proxypay`](https://github.com/basaltkit/basalt/tree/main/packages/subscriptions-proxypay) is reference-only, AppyPay adds **push** (the customer approves on their phone in Multicaixa Express) — behind the same `PaymentGateway` contract, so your checkout and webhook code doesn't change.

> **Pre-release (0.x).** The wire protocol — Azure AD tokens with a `resource`, per-merchant `GPO_`/`REF_` method ids, the `responseStatus` answer, the `?token=` callback and the Success/100 rule — is the one a production AppyPay integration runs on. The driver itself has not yet made a live charge: run one of each method you use against the test gateway (`sandbox: true`) before you go to production, and check the `amount` unit of the callback (`webhookAmountUnit`).

## Installation

```bash
pnpm add @basaltkit/subscriptions @basaltkit/subscriptions-appypay
```

## What you need from the AppyPay backoffice

Everything is under **Developers** at `backoffice.appypay.co.ao`, and is **different for the test and production environments**:

| Option | What it is |
| --- | --- |
| `clientId`, `clientSecret` | OAuth2 client credentials |
| `tokenUrl` | The Azure AD token endpoint, e.g. `https://login.microsoftonline.com/<tenant>.onmicrosoft.com/oauth2/token` |
| `resource` | The OAuth2 `resource` the token is issued for |
| `paymentMethods.express` | Your Multicaixa Express id — `GPO_<uuid>` |
| `paymentMethods.reference` | Your reference id — `REF_<uuid>` |
| `webhookSecret` | A long random value you append to the callback URL as `?token=` |

## Usage

```ts
import { AppyPayGateway } from '@basaltkit/subscriptions-appypay'

const payments = new AppyPayGateway({
  clientId: process.env.APPYPAY_CLIENT_ID!,
  clientSecret: process.env.APPYPAY_CLIENT_SECRET!,
  tokenUrl: process.env.APPYPAY_TOKEN_URL!,
  resource: process.env.APPYPAY_RESOURCE!,
  paymentMethods: {
    express: process.env.APPYPAY_METHOD_GPO, // GPO_…
    reference: process.env.APPYPAY_METHOD_REF, // REF_…
  },
  sandbox: process.env.NODE_ENV !== 'production', // gwy-api-tst.appypay.co.ao
  defaultMethod: 'reference',
  webhookSecret: process.env.APPYPAY_WEBHOOK_TOKEN, // required to receive callbacks (fails closed)
})

// Multicaixa reference — show the entity and number to the customer (valid 72 h)
const ref = await payments.createPayment({ billableId: 'acme', amount: 39_900, description: 'Plano Pro' })
// ref.id = AppyPay's charge id; ref.reference = { entity, reference, amount }

// Multicaixa Express — a prompt on the customer's phone
const push = await payments.createPayment({
  billableId: 'acme',
  amount: 150_000,
  customer: { phone: '+244 923 456 789' }, // sent as 923456789
  metadata: { appypay_method: 'express' },
})
```

Amounts are minor units (`39_900` = 399,00 Kz), as everywhere in `@basaltkit/subscriptions`; the driver sends AppyPay the two-decimal major amount.

A synchronous Multicaixa Express charge waits until the customer answers the prompt — up to about 90 seconds — and comes back `status: 'paid'` when they approve. With `asyncExpress: true` AppyPay answers at once (`pending`) and the outcome arrives only by webhook. References are always synchronous, because the entity and number come in the answer.

### Receiving the callback

Register the callback URL in the backoffice **with the token in the query string**: `https://api.example.ao/webhooks/appypay?token=<webhookSecret>`. AppyPay does not sign its callbacks; the token is the authentication, and the driver compares it timing-safe.

```ts
app.post('/webhooks/appypay', async (request, reply) => {
  const event = payments.verifyWebhook(request.rawBody, request.query.token)
  if (event) await ledger.apply(event) // Payments.apply: idempotent, amount-checked
  reply.code(200).send({ success: true })
})
```

AppyPay retries a callback until it gets a 2xx, so answer 200 for events you ignore too.

| AppyPay `responseStatus` | `verifyWebhook` returns |
| --- | --- |
| `Success` with `code: 100` | `payment.succeeded` |
| `Failed`, `Cancelled`, `Expired` (e.g. 245), or `successful: false` with no status | `payment.failed` |
| `Pending`, `Requested`, `Success` with any other code, anything unknown | `null` — leave the payment as it is |

`successful: true` is **not** a payment: AppyPay sends it for an accepted charge (Pending/101) and for an expired reference (Expired/245) too.

- `event.paymentId` is AppyPay's charge `id`, the same as the `id` `createPayment` returned. AppyPay echoes neither your metadata nor your order reference, so correlate by that id.
- The event id includes the outcome (`<id>:payment.succeeded`), so a payment that arrives after an expiry is not dropped as a duplicate of it.
- The callback's `amount` is read as the major unit (`399.00`). If your account's callbacks carry cêntimos, set `webhookAmountUnit: 'minor'`. `Payments.apply` refuses a mismatched amount, so a wrong unit shows up on the first payment.
- A wrong or missing token throws `WebhookInvalidError` (400). An unconfigured or blank `webhookSecret` throws `WebhookSecretMissingError`. A malformed body throws `WebhookInvalidError`.

### When a callback does not arrive

`getPayment(id)` reads the charge back from AppyPay (`GET /v2.0/charges/{id}`). Keep the callback as the main path, and run this from a scheduled job over payments that have been pending for too long:

```ts
import { toMinor } from '@basaltkit/subscriptions'

const payment = await payments.getPayment(id) // the id createPayment returned
if (payment.status !== 'pending') {
  const type = payment.status === 'paid' ? 'payment.succeeded' : 'payment.failed'
  const { amount } = payment.raw as { amount: number } // AppyPay's charge: major unit
  await ledger.apply({
    id: `${payment.id}:${type}`, // the callback's event id, so a late callback is a duplicate
    type,
    paymentId: payment.id,
    amount: toMinor(amount, 'AOA'),
  })
}
```

| Charge `status` | `getPayment` returns |
| --- | --- |
| `Success`, with a charge event of `code: 100` | `paid` |
| `Failed`, `Cancelled`, `Expired` | `failed` |
| `Requested`, `Pending`, `Success` without that event, anything unknown | `pending` |

`reference` comes back for reference charges. `push` never does, because AppyPay does not return the customer's phone.

## Errors

`createPayment` and `getPayment` throw `AppyPayRequestError` with `httpStatus` and, when AppyPay gave one, `providerCode`:

| Case | `httpStatus` | `providerCode` |
| --- | --- | --- |
| `successful: false` in the answer (e.g. `INVALID_FORMAT`) | 422 | AppyPay's code (726) |
| Duplicate `merchantTransactionId` (`MERCHANT_DUPLICATED`) | 409 | 726 |
| AppyPay's HTTP error | its status | when present |
| Token endpoint refused | 502 (the body is never echoed — it can carry the secret) | — |
| No answer within `timeoutMs` (default 100 s) | 504 | — |
| `getPayment`: no such charge | 404 | when present |
| `getPayment`: a malformed id | 400, before any request | — |
| Express without `customer.phone`, a non-Angolan number, an unconfigured method | 400, before any request | — |

## What the driver handles for you

- **`merchantTransactionId`**: 15 random alphanumerics, new on every charge, because AppyPay refuses a reused one. It is kept in `instruction.raw.merchantTransactionId`.
- **`description`**: reduced to letters, digits and `_`, at most 50 characters, because AppyPay refuses anything else. `Plano Pro — Março` is sent as `Plano_Pro_Marco`.
- **Token**: cached until a minute before it expires. Concurrent charges share one token request, and a 401 renews it and repeats the same charge once.

Not covered: card payments and a custom due date on references (AppyPay then needs you to supply the reference number).

## Testing

The fetch client is injectable (`options.fetch`). Use `FakePaymentGateway` from `@basaltkit/subscriptions` to test checkout and webhook code without a network.
