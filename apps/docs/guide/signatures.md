# Electronic signatures

`@basaltkit/signatures` sends a document to be signed and follows it to the
end: who has signed, whose turn it is, who declined, what expired. Providers
plug in behind a driver contract; the built-in **link driver** needs none —
it is a simple electronic signature hosted by your app.

```bash
pnpm add @basaltkit/signatures
```

## Set it up

```ts
import { linkDriver, signaturesPlugin, signingRoutes, SIGNATURES } from '@basaltkit/signatures'

createApp({
  plugins: [
    signaturesPlugin({
      store: new PrismaSignatureStore(), // your SignatureStore; MemorySignatureStore for tests
      drivers: [linkDriver({ url: (token) => `https://${ctx().tenant!.id}.lex.ao/assinar/${token}` })],
      // The link driver shows the signer the stored document — checked against
      // the SHA-256 of the one sent, so a changed file is never shown.
      loadDocument: async (request) => {
        const { record, content } = await files.download(request.reference!.id)
        return { bytes: content, name: record.name, contentType: record.contentType }
      },
    }),
    fastifyPlugin({ routes: [...appRoutes, ...signingRoutes({ meta: { rateLimit: { max: 30, timeWindow: '1m' } } })] }),
  ],
})
```

## Send a document

```ts
const signatures = ctx().container.get(SIGNATURES)
const { request, links } = await signatures.request({
  title: 'Procuração forense',
  document: { bytes, name: 'procuracao.pdf', contentType: 'application/pdf' },
  reference: { type: 'document', id: doc.id },
  signers: [
    { name: client.name, email: client.email, order: 1 },
    { name: lawyer.name, email: lawyer.email, order: 2 }, // signs after the client
  ],
  expiresIn: '14d',
})
for (const signer of request.signers) await mailer.send(signRequestMail(signer, links[signer.id]!))
```

`links` are secrets: only their hashes are stored, and they are in no hook. Send
them, show them once, never log them. Signers with the same `order` sign in
parallel; a higher order waits (`409 SIGNATURE_NOT_YOUR_TURN`).

## What the signer does

`signingRoutes()` are public — the token is the credential — and answer with
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`:

| Route | |
|---|---|
| `GET /signatures/sign/:token` | Title, message, document name and hash, signer, `status`, `yourTurn`, `consent` text. |
| `GET /signatures/sign/:token/document` | The document, streamed; refused (`409 SIGNATURE_DOCUMENT_CHANGED`) if it changed since it was sent. A PDF opens inline, anything else downloads. |
| `POST /signatures/sign/:token/sign` | `{ typedName, consent: true }` |
| `POST /signatures/sign/:token/decline` | `{ reason? }` — closes the request. |

An unknown, used-up, foreign-tenant or malformed token is a plain 404. Put the
tenant in the link's host so the request resolves to it.

Signing records the **evidence** on the signer: when, the method, the IP and
user agent, the typed name, the consent text (`signingRoutes({ consent })` — write
it in your users' language) and the SHA-256 of the exact document shown.

### A code by SMS or email {#otp}

A link can be forwarded. To make the signer prove they hold the phone or the
mailbox too, give `signingRoutes` an `otp`: signing then needs a one-time code,
sent by `POST :token/code` and checked on `POST :token/sign` (`{ …, code }`).

```ts
import { OneTimeCodes } from '@basaltkit/auth'

signingRoutes({
  otp: {
    codes: new OneTimeCodes({ store, secret: env.OTP_SECRET }), // 6 digits, 10 min, 5 tries, hash only
    channel: 'sms',
    send: ({ signer, code }) => sms.send(signer.phone, `Código de assinatura: ${code}`),
  },
})
```

`GET :token` answers `codeRequired: true`; a missing or wrong code is
`400 SIGNATURE_CODE_INVALID`; the evidence records `secondFactor: { method: 'otp', channel }`.
A code is only sent to a signer whose turn it is.

::: warning A simple electronic signature
The link driver proves intent and integrity; it is not an advanced or
qualified signature (no signer certificate). Where the law or the other party
requires one, use a provider driver.
:::

## Following a request

| Hook | When |
|---|---|
| `signature:requested` | Sent (no links in the payload). |
| `signature:signed` | One signer signed. |
| `signature:completed` | Everyone signed — store the result: `await signatures.signedDocument(id)` (the provider's stamped file, or the original for the link driver), e.g. as a new file version. |
| `signature:declined` | A signer declined; the request is closed. |
| `signature:expired` | `expireDue()` closed it — run it from a scheduled job. |
| `signature:cancelled` | `signatures.cancel(id, reason)`. |

`auditPlugin({ hooks: ['signature:**', …] })` records each step.

## Provider drivers

A driver implements `send(request, document)` → `{ providerRef, signers }`,
and optionally `cancel`, `signedDocument` and `parseWebhook({ headers, body })`.
`parseWebhook` verifies the provider's signature (throw a `SignatureError` with
status 401 to refuse) and returns events: `{ type: 'signed' | 'declined', providerRef, signer: { providerRef?, email? } }`
or `{ type: 'expired' | 'cancelled', providerRef }`. Mount
`signatureWebhookRoutes(drivers)` — one `POST /signatures/webhooks/<driver>`
per driver that parses webhooks, reading the raw body. Replayed and late events
are ignored.

## Storage

`SignatureStore`: `insert`, `get`, `findByTokenHash`, `findByProviderRef`,
`save(request, expect)` (optimistic: write only if `status` and the signers'
statuses still match `expect`), `list`, `dueForExpiry`. Requests are scoped to
the tenant they were created in; a provider webhook arrives without one, so
`findByProviderRef` must look across tenants.
