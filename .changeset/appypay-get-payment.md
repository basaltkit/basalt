---
'@basaltkit/subscriptions-appypay': minor
---

`AppyPayGateway.getPayment(id)` reads a charge back from AppyPay (`GET /v2.0/charges/{id}`), to settle a payment whose callback never arrived. `paid` only when the charge is `Success` with a code-100 charge event; anything undecided stays `pending`. The README shows how to apply the result to the ledger without double-counting a late callback.
