---
'@basaltkit/subscriptions': minor
---

`FeatureUnavailableError` and `QuotaExceededError` put the feature (and `remaining`) in `details` and as properties (LexFirma E18), so a translated message — `httpErrorsPlugin({ messages: { BILLING_FEATURE_UNAVAILABLE: … } })` — can name the feature: the HTTP body now carries `error.details: { feature }`.
