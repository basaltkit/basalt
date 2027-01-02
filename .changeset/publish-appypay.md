---
'@basaltkit/subscriptions-appypay': minor
---

First npm release of the AppyPay driver: Multicaixa Express (push) and Multicaixa reference payments for Angola (AOA).

- The wire is the one a production AppyPay integration runs on: Azure AD tokens with a `resource`, per-merchant `GPO_…`/`REF_…` `paymentMethods` ids, a unique 15-character `merchantTransactionId` per charge, and the outcome in `responseStatus` (paid only on `Success` with code 100).
- Callbacks are authenticated by the `?token=` in the callback URL, compared timing-safe; without a `webhookSecret`, `verifyWebhook` throws.
- Card payments are not covered.
- Still pre-release (0.x): the driver itself has not yet made a live charge. Test against the sandbox first.
