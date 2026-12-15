# @basaltkit/signatures

## 0.1.0

### Minor Changes

- 596da41: New package: electronic signatures (LexFirma L13). `signaturesPlugin({ drivers, store, loadDocument })` sends a document to its signers and follows the request (`sent` → `signed` / `declined` / `expired` / `cancelled`) with signing order, optimistic saves and hooks (`signature:requested|signed|completed|declined|expired|cancelled`). The built-in `linkDriver` is a simple electronic signature with no provider: one-time links (only token hashes stored), `signingRoutes()` to view, download (refused if the document changed — SHA-256 checked), sign with a typed name and consent, or decline, with the evidence recorded (time, IP, user agent, typed name, consent text, document hash). Provider drivers implement `send`, `cancel`, `signedDocument` and a verified `parseWebhook`, received by `signatureWebhookRoutes()`. Same routes on Fastify, Express and Hono.
