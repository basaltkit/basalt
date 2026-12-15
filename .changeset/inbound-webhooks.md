---
'@basaltkit/http': minor
---

Inbound provider webhooks (LexFirma E21a): `inboundWebhookRoutes({ path, verify, resolveTenant?, runAs?, dedupe?, handle, challenge?, parse?, maxBytes? })` checks the sender's signature on the raw bytes (`401 WEBHOOK_SIGNATURE_INVALID`), parses JSON or form bodies, routes the call to its tenant (`tenant: false` route, handler run as the resolved tenant), skips retried calls by key, and answers Meta's subscription challenge. Verifiers: `metaSignature`, `twilioSignature`, and `hmacSignature` (algorithm, encoding, prefix, timestamp replay window, rotating secrets). Same behaviour on Fastify, Express and Hono.
