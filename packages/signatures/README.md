# @basaltkit/signatures

Electronic signatures for a Basalt app: send a document to be signed and follow it to the end.

- **One lifecycle for every provider.** A request is `sent`, then `signed`, `declined`, `expired` or `cancelled`; each signer is `pending`, `signed` or `declined`. Signing order (`order`: lower first, equal in parallel), optimistic saves so concurrent signers never lose an update, hooks at every step.
- **Built-in link driver — no provider needed.** A simple electronic signature hosted by your app: each signer gets a one-time link (a 256-bit token; only its hash is stored), reads the document, types their name and accepts a consent text. The evidence is recorded: when, IP, user agent, typed name, consent text, and the SHA-256 of the exact document shown — a document that changed after sending is never shown.
- **Provider drivers** behind a small contract: `send`, `cancel?`, `signedDocument?`, `parseWebhook?` (verify the provider's signature, return events). `signatureWebhookRoutes()` receives them; replays and late events are ignored.
- **Secure by default.** Links are secrets: not stored, not in hooks, not logged. The public signing routes send `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and answer a plain 404 for any token that is not live. Requests are scoped to their tenant.
- Adapter-agnostic: the same routes on Fastify, Express and Hono.

```bash
pnpm add @basaltkit/signatures
```

## Use

```ts
import { linkDriver, signaturesPlugin, signingRoutes, SIGNATURES } from '@basaltkit/signatures'

signaturesPlugin({
  store, // your SignatureStore — MemorySignatureStore for tests
  drivers: [linkDriver({ url: (token) => `https://acme.example.com/sign/${token}` })],
  loadDocument: async (request) => {
    const { record, content } = await files.download(request.reference!.id)
    return { bytes: content, name: record.name, contentType: record.contentType }
  },
})
// routes: [...signingRoutes()]

const { request, links } = await ctx().container.get(SIGNATURES).request({
  title: 'Power of attorney',
  document: { bytes, name: 'poa.pdf', contentType: 'application/pdf' },
  reference: { type: 'document', id: doc.id },
  signers: [{ name: 'Client', email: 'client@acme.example', order: 1 }, { name: 'Lawyer', email: 'ana@firm.example', order: 2 }],
  expiresIn: '14d',
})
// email links[signer.id] to each signer; on 'signature:completed', store signatures.signedDocument(request.id)
```

The link driver is a *simple* electronic signature (evidence of intent and integrity, no signer certificate). Use a provider driver where an advanced or qualified signature is required. Full guide: [Electronic signatures](https://basaltkit-docs.pages.dev/guide/signatures).

## API

| API | Description |
|---|---|
| `signaturesPlugin({ drivers, store?, loadDocument?, defaultExpiresIn? })` | Registers `SIGNATURES`. The first driver is the default; `defaultExpiresIn` is `'30d'`. |
| `signatures.request({ title, document, signers, reference?, message?, driver?, expiresIn? })` | Sends; returns `{ request, links }` (links keyed by signer id). |
| `signatures.get(id)` / `list({ reference?, status? })` | Reads, scoped to the current tenant. |
| `signatures.cancel(id, reason?)` / `expireDue(limit?)` | Close a request; expire the overdue ones (scheduled job). |
| `signatures.signedDocument(id)` | The signed file: the provider's, or the hash-checked original for the link driver. |
| `linkDriver({ url })` | The built-in driver: `url(token, { request, signer })` builds the signing link. |
| `signingRoutes({ prefix?, meta?, consent? })` | `GET :token`, `GET :token/document`, `POST :token/sign` `{ typedName, consent: true }`, `POST :token/decline` `{ reason? }` under `/signatures/sign`. |
| `signatureWebhookRoutes(drivers, { prefix?, maxBytes?, meta? })` | `POST /signatures/webhooks/<driver>` for each driver with `parseWebhook`. Default meta `{ tenant: false }`. |
| `SignatureStore` / `MemorySignatureStore` | `insert`, `get`, `findByTokenHash`, `findByProviderRef`, `save(request, expect)`, `list`, `dueForExpiry`. |
| Errors | `SIGNATURE_NOT_FOUND` 404, `SIGNATURE_NOT_OPEN` 409, `SIGNATURE_NOT_YOUR_TURN` 409, `SIGNATURE_DOCUMENT_CHANGED` 409, `SIGNATURE_INVALID_INPUT` 400. |

Hooks: `signature:requested`, `signature:signed`, `signature:completed`, `signature:declined`, `signature:expired`, `signature:cancelled`.
