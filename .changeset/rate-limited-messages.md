---
'@basaltkit/http': patch
---

The global rate limiter's `429 RATE_LIMITED` is answered through the error responder, so `httpErrorsPlugin({ messages: { RATE_LIMITED } })` translates it like any other code (LexFirma round 3). It used to skip the app's messages because it answers before routing.
