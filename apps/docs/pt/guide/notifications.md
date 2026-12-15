# Notificações e mail

Avisa um utilizador de que algo aconteceu — "fatura paga", "novo comentário",
"subscrição a expirar" — uma vez, e entrega em todos os canais em que ele optou:
email, um sino in-app, SMS, WhatsApp. O
[`@basaltkit/notifications`](/reference/packages/notifications) valida o payload,
respeita as preferências por destinatário, e reporta o que foi enviado, saltado ou
falhado — um canal a falhar nunca bloqueia os outros. O
[`@basaltkit/mailer`](/reference/packages/mailer) é o motor de email por baixo
(e funciona sozinho): mails tipados, templating HTML seguro contra injeção, e
drivers substituíveis.

[[toc]]

## Modelo mental

Duas camadas, uma direção de dependência:

| Camada | Pacote | Função |
| --- | --- | --- |
| **Notifier** | `@basaltkit/notifications` | Um evento → muitos canais (`mail`, `inApp`, `sms`, `whatsapp`, custom), com preferências por destinatário e um relatório de entrega |
| **Mailer** | `@basaltkit/mailer` | Um mail tipado → um driver (SMTP, Resend, SES, Mailgun, log, memory), com templating HTML seguro e guardas contra header injection |

O canal `mail` faz a ponte entre as duas: quando o `mailerPlugin` está
registado, o notifier entrega mail através dele automaticamente. Usa o mailer
diretamente para fluxos transacionais que não são "notificações" (reset de
password, magic links). O `@basaltkit/mailer` é peer do
`@basaltkit/notifications` (desde a 2.0), por isso ambos leem o mesmo binding
`MAILER`: instala-o na app (`pnpm add @basaltkit/notifications @basaltkit/mailer`).

## Definir uma notificação

Descreve-a uma vez: os dados (um schema Zod), os canais, e como cada canal a
apresenta.

```ts
import { defineNotification } from '@basaltkit/notifications'
import { z } from 'zod'

export const InvoicePaid = defineNotification({
  name: 'invoice.paid',
  schema: z.object({ amount: z.number(), number: z.string() }),
  channels: ['mail', 'inApp'],
  via: {
    mail: (d) => ({ subject: `Fatura ${d.number} paga`, text: `Recebemos ${d.amount}.` }),
    inApp: (d) => ({ title: 'Fatura paga', body: `${d.number} — ${d.amount}` }),
  },
})
```

`channels` também pode ser uma função `(recipient, data) => string[]` para
encaminhamento dinâmico. Cada renderer `via.<canal>` devolve a forma de mensagem
do canal — `{ subject, text?, html? }` para mail, `{ title, body?, data? }` para
in-app, `{ body }` para sms/whatsapp. Uma definição pode ainda definir `defaults`
e `mandatory` por canal — vê [Canais desligados por omissão e obrigatórios](#canais-desligados-por-omissao-e-obrigatorios).

## Registar e enviar

```ts
import { notificationsPlugin, NOTIFIER } from '@basaltkit/notifications'
import { mailerPlugin } from '@basaltkit/mailer'

app.use(mailerPlugin({ /* … */ })) // o canal mail liga-se sozinho quando há um mailer
app.use(notificationsPlugin())      // o canal inApp está ligado por omissão

const report = await container.get(NOTIFIER).notify(recipient, InvoicePaid, { amount: 90, number: 'A-1' })
// { sent: [{ channel: 'mail' }, { channel: 'inApp' }], failed: [], skipped: [] }
```

O destinatário vem primeiro, depois a definição, depois os dados. É qualquer
objeto `{ id, email?, phone?, channelPreferences? }`. Desliga um canal por
destinatário com `channelPreferences` (`{ sms: false }`) — canais desativados
aparecem em `skipped`. Um canal que lança erro fica em `failed` (com o erro) e
emite o hook `notification:failed`; entregas com sucesso emitem
`notification:sent`.

## O mailer

### Mails tipados

Um mail é definido uma vez — nome, schema e renderers — e depois enviado com
dados validados e um envelope:

```ts
import { defineMail, html, MAILER } from '@basaltkit/mailer'
import { z } from 'zod'

export const WelcomeEmail = defineMail({
  name: 'welcome',
  schema: z.object({ name: z.string() }),
  subject: ({ name }) => `Welcome, ${name}!`,
  text: ({ name }) => `Hello ${name}`,
  html: ({ name }) => html`<h1>Hello ${name}</h1>`,
})

await container.get(MAILER).send(WelcomeEmail, { name: 'Ada' }, { to: 'ada@acme.io' })
```

Dados inválidos lançam `MailValidationError` antes de qualquer envio. O envelope
é `{ to, from?, cc?, bcc?, replyTo? }`; um `to` em falta, ou um `from` em falta
(depois do default do plugin), lança `MailIncompleteError`.

### HTML seguro contra injeção — `` html`` ``, `raw()`, `escapeHtml()`

Os corpos de mail são normalmente renderizados a partir de dados **controlados
pelo utilizador** (nomes, títulos, comentários). Interpolá-los diretamente
entrega a um atacante markup dentro de mail enviado do teu próprio domínio
alinhado com DKIM/SPF — conteúdo de phishing, tracking pixels, XSS em clientes
webmail permissivos. O caminho seguro é o caminho por omissão: escreve os corpos
com o tagged template `` html`` `` e **todas as interpolações são escapadas
automaticamente** — lembrar-se de escapar não é preciso, esquecer não é possível.

```ts
import { html, raw, escapeHtml } from '@basaltkit/mailer'

html`<p>Hi ${userName}</p>`            // userName é escapado — sempre seguro
html`<div>${html`<b>${inner}</b>`}</div>` // templates aninhados compõem, sem duplo escape
html`<ul>${items.map((i) => html`<li>${i}</li>`)}</ul>` // arrays renderizam item a item
raw('<hr>')                             // markup de confiança que tu escreveste — passa tal e qual
escapeHtml(value)                       // escape manual para strings construídas à mão
```

`html` devolve um `SafeHtml` que se converte no seu markup — cai direto no campo
`html` de um mail. Passa a `raw()` apenas **markup teu**, nunca input de
utilizadores.

### Ponto único contra header injection

Toda a mensagem resolvida passa pelo exportado `assertHeaderSafe(message)` antes
de chegar a **qualquer** driver (e outra vez depois de uma volta pela queue): um
CR/LF no subject ou um endereço malformado em `from`/`to`/`cc`/`bcc`/`replyTo` —
o vetor clássico `\r\nBcc: evil@x.com` — lança `MailHeaderInjectionError`
(`MAIL_HEADER_INJECTION`, status HTTP 400). Não o chamas tu; é o ponto único de
montagem, por isso todos os drivers ficam protegidos, não só o SMTP.
O nome e o tipo de cada anexo também são verificados (`field: 'attachment'`):
sem quebras de linha nem separadores de caminho.

### Anexos

```ts
await mailer.send(InvoiceEmail, { number }, {
  to: client.billingEmail,
  attachments: [{ filename: `fatura-${number}.pdf`, content: pdfBytes, contentType: 'application/pdf' }],
})
```

`content` é um `Uint8Array`, ou uma string lida como texto UTF-8. Na mensagem
resolvida vai em base64, para sobreviver a uma volta pela queue. Todos os
drivers incluídos passam os anexos (o Mailgun muda para multipart); o driver de
log só mostra o nome, o tipo e o tamanho.

### Drivers

| Driver | `driver:` | Precisa de | Notas |
| --- | --- | --- | --- |
| Log | `'log'` (predefinição) | — | Imprime para um sink (default `console.log`). **Redige os corpos em produção** — vê abaixo |
| Memory | `'memory'` | — | Captura mensagens em processo — para testes |
| SMTP | `'smtp'` | `smtp: { … }` | Qualquer relay SMTP |
| Resend | `'resend'` | `resend: { … }` | API HTTP |
| SES | `'ses'` | `ses: { … }` | API do AWS SES |
| Mailgun | `'mailgun'` | `mailgun: { … }` | API HTTP |

Uma string `driver` não reconhecida **lança no arranque** — não cai
silenciosamente no driver de log, porque isso imprimiria todo o mail de saída
(links de reset incluídos) no stdout num deploy que só tinha um typo na config.

::: warning O driver de log redige os corpos em produção
Salvo com `NODE_ENV` explicitamente `development` ou `test` (portanto também
não definido ou `staging`), o `LogMailDriver` substitui o corpo por
`(body redacted in production — …)` — os corpos de mail transportam
rotineiramente links de reset de password, magic links e tokens, que não devem
ficar retidos num agregador de logs só porque um deploy ficou no driver por
omissão. Dev e teste ficam inalterados, por isso os teus magic links continuam a
imprimir localmente. Volta a optar explicitamente com `logBody: true`.
:::

### Layout, remetente por tenant, queue, preview

```ts
import { mailerPlugin, tenantFrom } from '@basaltkit/mailer'
import { smtpMailer } from '@basaltkit/mailer-smtp'

mailerPlugin({
  driver: smtpMailer({ url: process.env.SMTP_URL! }),
  from: tenantFrom('noreply@acme.io'),  // lê ctx().tenant.mailFrom, senão o fallback
  layout: (body, { mail }) => `<!doctype html><body>${body}</body>`, // wrapper de branding partilhado
})
```

- **`layout`** envolve todos os corpos HTML (branding/cabeçalho/rodapé); lê
  `ctx().tenant` lá dentro para branding por tenant. Qualquer motor de templates
  (MJML, React Email, Handlebars…) pode renderizar dentro do `layout` ou do
  próprio `html()` de um mail.
- **Queue** — `mailer.useQueue((m) => SendMail.dispatch(m))` entrega as
  mensagens resolvidas a um job do `@basaltkit/queue` cujo handler chama
  `mailer.deliver(m)`.
- **Preview** — declara `previews: [...]` e corre `basalt mail:preview` para um
  servidor de dev no browser que renderiza cada mail com dados de exemplo,
  através da validação de schema e do `layout` reais.

### Receber mail (inbound)

O mailer só **envia**. Receber é um pacote à parte,
[`@basaltkit/inbound-mail`](/pt/guide/inbound-mail): um relay (Cloudflare Email
Routing, um poller IMAP, o teu próprio MTA) envia cada mensagem como bytes em
bruto assinados, o `inboundMailRoutes()` verifica-os e encaminha pelo
destinatário assinado, e o `parseInbound()` faz o parse dentro de limites e só
confia em `Authentication-Results` de servidores que indicares. Nunca
descodifiques a mensagem para string antes de a verificar: uma mensagem que não
seja UTF-8 válido deixaria de bater com a assinatura.

Para um fornecedor que envia o seu próprio formato (Postmark, SendGrid Inbound
Parse, rotas do Mailgun, SES → SNS), põe-no atrás de um relay que assine o
[formato de transmissão](/pt/guide/inbound-mail#formato-de-transmissao-v1), ou
recebe-o tu numa
[rota `rawBody()`](/pt/guide/adapters#corpos-de-pedido-em-bruto-assinaturas-de-webhook)
e verifica os bytes com
[`verifySignature(header, body.bytes, secret)`](/pt/guide/webhooks#verificar-bytes-raw).

## SMS e WhatsApp

Entrega através de um `SmsSender` **agnóstico de fornecedor** — implementa um
método sobre Twilio, Vonage, MessageBird, AppyPay… e o framework não depende de
nenhum SDK de fornecedor.

```ts
import { SmsChannel, whatsappChannel, notificationsPlugin } from '@basaltkit/notifications'
import type { SmsSender } from '@basaltkit/notifications'

const twilio: SmsSender = {
  async send({ to, from, body }) {
    await twilioClient.messages.create({ to, from, body })
  },
}

app.use(notificationsPlugin({
  channels: [
    new SmsChannel(twilio, { from: '+15551234567' }),          // canal 'sms'
    whatsappChannel(twilio, { from: 'whatsapp:+15551234567' }), // canal 'whatsapp'
  ],
}))
```

O endereço vem de `recipient.phone` (o `whatsappChannel` prefere
`recipient.whatsapp ?? recipient.phone`). Aponta o `via.sms` / `via.whatsapp` da
notificação para uma mensagem `{ body }`:

```ts
const LowBalance = defineNotification({
  name: 'wallet.low',
  channels: ['sms', 'inApp'],
  via: {
    sms: (d) => ({ body: `Saldo ${d.amount}. Carrega para continuar a enviar.` }),
    inApp: (d) => ({ title: 'Saldo baixo' }),
  },
})
```

Ambos os canais respeitam o opt-out de `channelPreferences` como qualquer canal,
e um destinatário sem número de telefone aparece em `failed` sem bloquear os
outros.

**Estado da entrega.** Devolve o id do fornecedor no `send` (`return { id: msg.sid }`):
a entrada `sent` do relatório e o hook `notification:sent` trazem-no como
`providerId`, a chave para casar os callbacks de estado do fornecedor. Dá ao
canal um `statusCallback` (um URL, ou uma função de `{ notification, recipient }`)
e o sender recebe-o com cada mensagem.

**Modelos de WhatsApp.** Fora da janela de 24 horas o WhatsApp Business só envia
modelos aprovados: devolve `{ template: { name, language?, variables? } }`
(com ou sem `body`) e o sender recebe o `template` para passar ao fornecedor —
o `contentSid`/`contentVariables` da Twilio, o objeto `template` da Meta.

```ts
const twilio: SmsSender = {
  async send({ to, from, body, template, statusCallback }) {
    const msg = await client.messages.create({
      to, from, statusCallback,
      ...(template ? { contentSid: template.name, contentVariables: JSON.stringify(template.variables) } : { body }),
    })
    return { id: msg.sid }
  },
}
whatsappChannel(twilio, { from: 'whatsapp:+244…', statusCallback: 'https://api.example/webhooks/twilio/status' })
```

## Preferências e digests

Para opt-out durável por notificação × canal, adiciona um `PreferenceStore`
(`notificationsPlugin({ preferences })`) — ganha a regra **mais específica**. Em
produção usa uma durável: `sqliteInAppStore(path).preferences` de
`@basaltkit/notifications-sqlite`, ou `prismaPreferenceStore(prisma)` de
`@basaltkit/notifications-prisma` (o modelo `NotificationPreference` está no
schema incluído). Para agrupar notificações de baixa prioridade num resumo
periódico, junta-as num `Digest` e faz `flush()` num agendamento. Vê a
[referência do pacote](/reference/packages/notifications) para a API completa.

### Canais desligados por omissão e obrigatórios

Uma definição pode mudar a predefinição por canal, e isentar canais do opt-out:

```ts
export const WeeklyDigest = defineNotification({
  name: 'digest.weekly',
  channels: ['mail', 'sms'],
  via: { /* … */ },
  defaults: { sms: false }, // opt-in: só quem ligou o SMS o recebe
})

export const PasswordChanged = defineNotification({
  name: 'security.password-changed',
  channels: ['mail', 'inApp'],
  via: { /* … */ },
  mandatory: ['mail'], // não pode ser silenciado
})
```

O notifier decide cada canal por esta ordem: um canal `mandatory` é sempre
enviado; um `channelPreferences: { x: false }` inline silencia-o; senão decide a
preferência guardada mais específica; depois um `true` inline; e só quando o
destinatário não disse nada se aplica `defaults[canal]` (por omissão `true`).
O `NotificationPreferences.preference()` é esse passo da preferência guardada:
devolve o `enabled` da correspondência mais específica, ou `undefined` quando
nada corresponde.

O `preference()` é o único ponto de extensão. Para horas de silêncio, bloqueios
de compliance ou restrições por plano, cria uma subclasse de
`NotificationPreferences` e redefine-o — devolve `false` para bloquear, `true`
para enviar, `undefined` para deixar os `defaults` decidir; os canais
`mandatory` continuam a ignorá-lo:

```ts
class QuietHours extends NotificationPreferences {
  override async preference(userId: string, notification: string, channel: string) {
    if (channel === 'sms' && isNight(userId)) return false
    return super.preference(userId, notification, channel)
  }
}
```

O `allowed()` foi removido no `@basaltkit/notifications` 2.0. Um objecto de
preferências que ainda o define (uma redefinição da 1.x) faz o `new Notifier()`
lançar `LegacyAllowedOverrideError` (`NOTIFICATION_ALLOWED_OVERRIDE_REMOVED`) em
vez de ignorar essa lógica em silêncio: passa-a para o `preference()`. Código
que *chamava* o `allowed()` para perguntar «posso enviar?» pode usar
`(await prefs.preference(userId, notification, channel)) ?? true`.

## Web Push e limite por destinatário

O `webPushChannel` entrega nos browsers do destinatário (encriptação RFC 8291,
assinatura VAPID, sem dependências extra); o `pushSubscriptionRoutes` deixa o
browser registar-se — `GET /me/push/key`, `POST`/`DELETE /me/push/subscriptions`,
o destinatário é sempre a sessão. Os endpoints têm de ser um serviço de push
conhecido por https (o servidor faz POST para eles; qualquer outro é
`400 WEB_PUSH_ENDPOINT_REFUSED`), e um que o serviço diga já não existir
(404/410) é apagado. Para as subscrições sobreviverem, usa o
`prismaPushSubscriptionStore(prisma)` do `@basaltkit/notifications-prisma`.

```ts
const subscriptions = prismaPushSubscriptionStore(prisma)
notificationsPlugin({
  channels: [webPushChannel({ vapid: { publicKey, privateKey, subject: 'mailto:ops@example.com' }, subscriptions })],
})
```

O `throttle: { windowMs, key? }` de uma definição envia no máximo uma vez por
destinatário e canal dentro da janela — uma rajada de atualizações a um caso
vira um alerta; as repetições vêm em `throttled`. As janelas ficam em memória,
num processo: com vários, dá ao `notificationsPlugin({ throttle })` uma
`ThrottleStore` partilhada (um método, `hit(key, windowMs, now)`). O
`notification:sent` e o
`notification:failed` trazem o `tenantId` para que a notificação foi enviada.

## A caixa in-app

`inAppRoutes()` serve o sino do utilizador **autenticado** — o destinatário é
sempre a sessão, nunca um parâmetro:

| Rota | O quê |
| --- | --- |
| `GET /me/notifications` | Lista (`?unreadOnly`, `?limit` ≤ 100, por omissão 30) |
| `GET /me/notifications/unread-count` | `{ count }` |
| `POST /me/notifications/:id/read` | Marca uma como lida (404 para as de outra pessoa) |
| `POST /me/notifications/read-all` | Marca todas como lidas → `{ marked }` |

```ts
fastifyPlugin({ routes: [...inAppRoutes({ meta: { rateLimit: { max: 60 } } })] })
```

O `meta` é fundido em todas as rotas; `auth: true` é sempre aplicado por cima.
`read-all` marca **todas** as não lidas: numa só instrução numa store com
`markAllRead` (memória, SQLite, Prisma), ou página a página numa store própria
mais antiga — antes parava depois das primeiras 100.

O `at` e o `readAt` vêm em milissegundos epoch; `inAppRoutes({ dates: 'iso' })`
escreve-os como strings ISO 8601, como o resto de uma API JSON.

### Agrupamento

Dá à mensagem in-app um `groupKey` para fundir repetições numa só linha enquanto
não for lida — "3 novos comentários no Contrato 12" em vez de três linhas:

```ts
via: {
  inApp: (d) => ({ title: `${d.author} comentou`, groupKey: `doc:${d.docId}:comments` }),
}
```

O `count` da linha não lida sobe e ela fica com o título, corpo e dados mais
recentes; depois de lida, a seguinte começa uma linha nova. Requer uma store com
`upsertGroup` (memória, SQLite, Prisma — o schema Prisma ganhou as colunas
opcionais `groupKey`/`count`); uma store própria sem ele acrescenta uma linha por
notificação.

### Retenção

As caixas crescem para sempre se nada as apagar. As stores com `prune` apagam
linhas lidas mais antigas que `readBefore` e não lidas mais antigas que
`unreadBefore` (epoch ms, de todos os destinatários). Corre-o no scheduler:

```ts
schedulerPlugin({
  define: (schedule) => {
    schedule.call('notifications:prune', async () => {
      const day = 86_400_000
      await app.container.get(IN_APP).prune?.({
        readBefore: Date.now() - 30 * day,
        unreadBefore: Date.now() - 180 * day,
      })
    }).daily().at('04:00')
  },
})
```

## Referência de opções

### `notificationsPlugin(options)`

| Opção | Tipo | Predefinição | Porquê |
| --- | --- | --- | --- |
| `channels` | `NotificationChannel[]` | `[]` | Drivers de canal extra (sms, push, whatsapp, custom) para além dos embutidos `inApp`/`mail` |
| `inApp` | `InAppStore \| false` | store em memória | Persiste o sino in-app; `false` desativa o canal por completo |
| `preferences` | `PreferenceStore \| true` | desligado | Opt-outs duráveis por utilizador; `true` usa uma store em memória (dev) |
| `digest` | `DigestStore \| true` | desligado | Agrupa notificações de baixa prioridade para flush periódico |
| `throttle` | `ThrottleStore` | memória | Onde ficam as janelas de `throttle` das definições; partilha uma entre processos |

### `mailerPlugin(options)`

| Opção | Tipo | Predefinição | Porquê |
| --- | --- | --- | --- |
| `driver` | `'smtp' \| 'log' \| 'memory' \| 'resend' \| 'ses' \| 'mailgun'` | `'log'` | Que transporte envia. Uma string desconhecida lança no arranque (sem fallback silencioso para log) |
| `smtp` / `resend` / `ses` / `mailgun` | opções do driver | — | Exigidas pelo driver correspondente |
| `from` | `string \| (() => string \| undefined)` | — | Remetente por omissão; uma função resolve a cada envio (`tenantFrom()` para branding por tenant) |
| `replyTo` | `string` | — | Reply-to por omissão |
| `layout` | `(html, { mail, data }) => string` | nenhum | Wrapper HTML partilhado aplicado a todos os corpos HTML |
| `sink` | `(line: string) => void` | `console.log` | Destino do output do driver de log |
| `logBody` | `boolean` | `true` com `NODE_ENV=development`/`test`, `false` em qualquer outro caso (incluindo não definido) | Só no driver de log: inclui o corpo na linha de log — os corpos transportam links de reset/tokens |
| `previews` | `MailPreview[]` | — | Mails expostos pelo servidor de dev `basalt mail:preview` |

## Modos de falha e resolução de problemas

| Erro / sintoma | Código | Quando |
| --- | --- | --- |
| `NotificationValidationError` | `NOTIFICATION_INVALID` | O payload falha o schema Zod da notificação — nada é enviado |
| `UnknownChannelError` | `NOTIFICATION_UNKNOWN_CHANNEL` | Uma definição aponta para um canal sem driver registado (ex.: `sms` sem um `SmsChannel`) |
| `MissingRendererError` | `NOTIFICATION_MISSING_RENDERER` | Uma definição aponta para um canal mas não define nenhum renderer `via.<canal>` |
| `RecipientEmailMissingError` | `NOTIFICATION_EMAIL_MISSING` | Canal mail: o destinatário não tem `email` — fica no `failed` do relatório, os outros canais entregam na mesma |
| `RecipientPhoneMissingError` | `NOTIFICATION_PHONE_MISSING` | SMS/WhatsApp: o destinatário não tem telefone — mesmo isolamento |
| `MailValidationError` | `MAIL_INVALID` | Os dados do mail falham o schema |
| `MailIncompleteError` | `MAIL_INCOMPLETE` | Sem destinatário no envelope, ou sem remetente em lado nenhum (envelope ou `from` do plugin) |
| `MailHeaderInjectionError` | `MAIL_HEADER_INJECTION` | CR/LF ou endereço malformado em subject/from/to/cc/bcc/replyTo — bloqueado antes de qualquer driver |
| `MailDeliveryError` | `MAIL_DELIVERY_FAILED` | Um driver de API (Resend, SES, Mailgun) recebeu uma resposta de erro do fornecedor |
| O arranque lança `Unknown mail driver "…"` | — | Typo na string `driver` — falha alto por desenho; válidos: `smtp, resend, ses, mailgun, memory, log` |
| Os corpos de mail mostram `(body redacted in production — …)` | — | Driver de log + `NODE_ENV` não explicitamente `development`/`test` (não definido conta como produção); passa `logBody: true` ou configura um driver real |

Combina com o [`@basaltkit/i18n`](/pt/guide/i18n) para renderizar conteúdo de
saída no locale do destinatário, e com o [`@basaltkit/queue`](/pt/guide/queues)
para entregar de forma assíncrona.
