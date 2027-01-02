# @basaltkit/subscriptions-appypay

## 0.5.0

### Minor Changes

- bdef15b: `AppyPayGateway.getPayment(id)` reads a charge back from AppyPay (`GET /v2.0/charges/{id}`), to settle a payment whose callback never arrived. `paid` only when the charge is `Success` with a code-100 charge event; anything undecided stays `pending`. The README shows how to apply the result to the ledger without double-counting a late callback.

## 0.4.0

### Minor Changes

- 416110c: First npm release of the AppyPay driver: Multicaixa Express (push) and Multicaixa reference payments for Angola (AOA).
  
  - The wire is the one a production AppyPay integration runs on: Azure AD tokens with a `resource`, per-merchant `GPO_…`/`REF_…` `paymentMethods` ids, a unique 15-character `merchantTransactionId` per charge, and the outcome in `responseStatus` (paid only on `Success` with code 100).
  - Callbacks are authenticated by the `?token=` in the callback URL, compared timing-safe; without a `webhookSecret`, `verifyWebhook` throws.
  - Card payments are not covered.
  - Still pre-release (0.x): the driver itself has not yet made a live charge. Test against the sandbox first.

## 0.3.0

### Minor Changes

- Security: **`verifyWebhook` fails closed when no `webhookSecret` is set** — it throws `WebhookSecretMissingError` instead of accepting an unsigned callback (which would let anyone forge a `payment.succeeded`). Still a pre-release skeleton pending sandbox validation; the wire details remain `TODO(verify)`.

## 0.2.0

### Minor Changes (pre-release)

- Track `@basaltkit/subscriptions@2.0`: amounts are integers in minor units.
  `createPayment` validates minor units and converts to a major-unit charge;
  `verifyWebhook` converts back to minor units. (Both conversions remain
  `TODO(verify)` against the live AppyPay API, like the rest of the wire.)

## 0.1.0

### Initial (pre-release)

- AppyPay driver skeleton for the `@basaltkit/subscriptions` `PaymentGateway`
  contract — Multicaixa Express (push), reference and card payments for Angola.
- `AppyPayGateway` implements `createPayment` (OAuth2 client-credentials token +
  cached, then a charge mapped to `push` / `reference` / `url`) and
  `verifyWebhook` (optional HMAC-SHA256 + payload → `payment.succeeded` /
  `payment.failed`). Fetch client is injectable.
- **Not yet validated against the live AppyPay API.** Provider-specific wire
  details (URLs, request/response field names, method enum, webhook scheme) are
  grouped in `APPYPAY_WIRE` and marked `TODO(verify)`. Pending a sandbox run
  before a 1.0 release.
