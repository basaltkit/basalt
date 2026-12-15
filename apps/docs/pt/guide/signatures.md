# Assinaturas eletrónicas

O `@basaltkit/signatures` envia um documento para assinar e acompanha-o até ao
fim: quem já assinou, de quem é a vez, quem recusou, o que expirou. Os
fornecedores entram por um contrato de driver; o **link driver** incluído não
precisa de nenhum — é uma assinatura eletrónica simples alojada na tua app.

```bash
pnpm add @basaltkit/signatures
```

## Configurar

```ts
import { linkDriver, signaturesPlugin, signingRoutes, SIGNATURES } from '@basaltkit/signatures'

createApp({
  plugins: [
    signaturesPlugin({
      store: new PrismaSignatureStore(), // o teu SignatureStore; MemorySignatureStore para testes
      drivers: [linkDriver({ url: (token) => `https://${ctx().tenant!.id}.lex.ao/assinar/${token}` })],
      // O link driver mostra ao signatário o documento guardado — verificado
      // contra o SHA-256 do que foi enviado, por isso um ficheiro alterado nunca é mostrado.
      loadDocument: async (request) => {
        const { record, content } = await files.download(request.reference!.id)
        return { bytes: content, name: record.name, contentType: record.contentType }
      },
    }),
    fastifyPlugin({ routes: [...appRoutes, ...signingRoutes({ meta: { rateLimit: { max: 30, timeWindow: '1m' } } })] }),
  ],
})
```

## Enviar um documento

```ts
const signatures = ctx().container.get(SIGNATURES)
const { request, links } = await signatures.request({
  title: 'Procuração forense',
  document: { bytes, name: 'procuracao.pdf', contentType: 'application/pdf' },
  reference: { type: 'document', id: doc.id },
  signers: [
    { name: client.name, email: client.email, order: 1 },
    { name: lawyer.name, email: lawyer.email, order: 2 }, // assina depois do cliente
  ],
  expiresIn: '14d',
})
for (const signer of request.signers) await mailer.send(signRequestMail(signer, links[signer.id]!))
```

Os `links` são segredos: só os seus hashes são guardados, e não aparecem em
nenhum hook. Envia-os, mostra-os uma vez, nunca os registes em log. Signatários
com o mesmo `order` assinam em paralelo; uma ordem maior espera
(`409 SIGNATURE_NOT_YOUR_TURN`).

## O que o signatário faz

As `signingRoutes()` são públicas — o token é a credencial — e respondem com
`Cache-Control: no-store` e `Referrer-Policy: no-referrer`:

| Rota | |
|---|---|
| `GET /signatures/sign/:token` | Título, mensagem, nome e hash do documento, signatário, `status`, `yourTurn`, texto de `consent`. |
| `GET /signatures/sign/:token/document` | O documento, em stream; recusado (`409 SIGNATURE_DOCUMENT_CHANGED`) se mudou desde o envio. Um PDF abre no browser, qualquer outra coisa descarrega. |
| `POST /signatures/sign/:token/sign` | `{ typedName, consent: true }` |
| `POST /signatures/sign/:token/decline` | `{ reason? }` — fecha o pedido. |

Um token desconhecido, já usado, de outro tenant ou malformado é um simples 404.
Põe o tenant no host do link para o pedido resolver para ele.

Assinar regista a **evidência** no signatário: quando, o método, o IP e o user
agent, o nome escrito, o texto de consentimento (`signingRoutes({ consent })` —
escreve-o na língua dos teus utilizadores) e o SHA-256 do documento exato que
foi mostrado.

### Um código por SMS ou email {#otp}

Um link pode ser reencaminhado. Para o signatário provar que também tem o
telemóvel ou a caixa de correio, dá às `signingRoutes` um `otp`: assinar passa a
exigir um código de uso único, enviado por `POST :token/code` e verificado no
`POST :token/sign` (`{ …, code }`).

```ts
import { OneTimeCodes } from '@basaltkit/auth'

signingRoutes({
  otp: {
    codes: new OneTimeCodes({ store, secret: env.OTP_SECRET }), // 6 dígitos, 10 min, 5 tentativas, só o hash
    channel: 'sms',
    send: ({ signer, code }) => sms.send(signer.phone, `Código de assinatura: ${code}`),
  },
})
```

O `GET :token` responde `codeRequired: true`; um código em falta ou errado é
`400 SIGNATURE_CODE_INVALID`; a evidência regista `secondFactor: { method: 'otp', channel }`.
Só se envia código a um signatário que esteja na sua vez.

::: warning Uma assinatura eletrónica simples
O link driver prova intenção e integridade; não é uma assinatura avançada nem
qualificada (não há certificado do signatário). Onde a lei ou a outra parte o
exigir, usa um driver de fornecedor.
:::

## Acompanhar um pedido

| Hook | Quando |
|---|---|
| `signature:requested` | Enviado (sem links no payload). |
| `signature:signed` | Um signatário assinou. |
| `signature:completed` | Todos assinaram — guarda o resultado: `await signatures.signedDocument(id)` (o ficheiro carimbado do fornecedor, ou o original no link driver), por exemplo como nova versão do ficheiro. |
| `signature:declined` | Um signatário recusou; o pedido fica fechado. |
| `signature:expired` | O `expireDue()` fechou-o — corre-o num job agendado. |
| `signature:cancelled` | `signatures.cancel(id, reason)`. |

O `auditPlugin({ hooks: ['signature:**', …] })` regista cada passo.

## Drivers de fornecedor

Um driver implementa `send(request, document)` → `{ providerRef, signers }`, e
opcionalmente `cancel`, `signedDocument` e `parseWebhook({ headers, body })`. O
`parseWebhook` verifica a assinatura do fornecedor (lança um `SignatureError`
com status 401 para recusar) e devolve eventos:
`{ type: 'signed' | 'declined', providerRef, signer: { providerRef?, email? } }`
ou `{ type: 'expired' | 'cancelled', providerRef }`. Monta
`signatureWebhookRoutes(drivers)` — um `POST /signatures/webhooks/<driver>` por
cada driver que lê webhooks, com o corpo em bruto. Eventos repetidos ou tardios
são ignorados.

## Armazenamento

`SignatureStore`: `insert`, `get`, `findByTokenHash`, `findByProviderRef`,
`save(request, expect)` (otimista: só grava se o `status` e os estados dos
signatários ainda corresponderem a `expect`), `list`, `dueForExpiry`. Os pedidos
ficam no tenant em que foram criados; um webhook de fornecedor chega sem tenant,
por isso o `findByProviderRef` tem de procurar entre tenants.
