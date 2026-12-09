# Sincronização de caixa de correio

O `@basaltkit/mailbox` lê uma caixa de correio que já existe (a caixa de entrada
e os enviados do escritório, no Gmail, no Microsoft 365 ou em qualquer servidor
IMAP) para dentro da app, para que o correio se possa associar a processos,
clientes ou negócios. É a outra metade do [mail de entrada](/pt/guide/inbound-mail):
o mail de entrada **recebe** mensagens enviadas para um endereço da app; a
sincronização **lê** uma caixa que uma pessoa já usa.

```bash
pnpm add @basaltkit/mailbox imapflow
```

Sem plugin, sem rotas, sem armazenamento próprio: chamas `syncMailbox()` a
partir de uma tarefa agendada, e ela entrega cada mensagem nova ao teu handler.

[[toc]]

## Como funciona uma sincronização

Cada pasta tem um **cursor**, guardado num store que tu forneces. Uma execução
pede ao driver as mensagens depois do cursor, em lotes, e chama `onMessage` para
cada uma. O cursor é gravado **depois** de o handler terminar, por isso:

- uma falha a meio repete, no máximo, a mensagem em curso — o handler tem de ser
  idempotente em `message.id`;
- um handler que lança erro pára a execução nessa mensagem (`MailboxSyncError`),
  e a execução seguinte volta a tentá-la;
- uma execução trata no máximo `maxMessagesPerRun` mensagens (500 por omissão),
  por isso a primeira sincronização de uma caixa grande reparte-se por várias
  execuções (`result.more`).

A caixa nunca é alterada: as pastas abrem-se só para leitura e os corpos lêem-se
com `BODY.PEEK`, por isso nada fica marcado como lido.

```ts
import { syncMailbox } from '@basaltkit/mailbox'
import { imapDriver } from '@basaltkit/mailbox/imap'

const driver = imapDriver({
  host: 'imap.gmail.com',
  auth: { user: conta.endereco, accessToken: () => oauth.tokenFresco(conta) },
})
try {
  await syncMailbox({
    driver,
    account: `${tenant.id}:${conta.id}`,
    store: cursores,
    since: new Date(Date.now() - 90 * 86_400_000), // primeira sincronização: últimos 90 dias
    parse: { trustedAuthservIds: ['mx.google.com'] },
    async onMessage({ message, parse }) {
      if (await emails.existe(message.id)) return
      const mail = await parse()
      await emails.criar({ id: message.id, messageId: mail.messageId, assunto: mail.subject, raw: message.raw })
    },
  })
} finally {
  await driver.close()
}
```

O `parse()` é o parser com limites do `@basaltkit/inbound-mail`: os mesmos
limites de tamanho e de partes, os mesmos nomes de anexo saneados, e os
veredictos SPF/DKIM/DMARC só dos servidores que indicares.

## Fornecedores e credenciais

O `imapDriver` aceita uma password ou um access token OAuth2 (XOAUTH2). Um token
dado como função é chamado em cada ligação, por isso pode ser renovado.

| Fornecedor | `host` | Autenticação |
| --- | --- | --- |
| Gmail / Google Workspace | `imap.gmail.com` | access token, scope `https://mail.google.com/` |
| Microsoft 365 / Outlook | `outlook.office365.com` | access token, scope `IMAP.AccessAsUser.All` |
| Qualquer servidor IMAP | o teu servidor | `user` + `pass` |

A ligação é TLS na porta 993. `secure: false` lança erro a não ser que também
passes `allowInsecure: true`, porque sem TLS a password pode atravessar a rede
em claro. Obter, guardar e cifrar as credenciais é trabalho da app.

## Pôr a correr

Uma sincronização por conta de cada vez — duas execuções sobrepostas lêem as
mesmas mensagens. Uma [tarefa agendada](/pt/guide/scheduler) com lock resolve
isso. Numa app multi-tenant, põe o tenant na chave `account` e corre as contas
do tenant dentro de `tenancy.run(tenant, …)`, para o handler escrever no tenant
certo.

## Limites

- **Só acrescenta.** Reporta as mensagens novas; mudanças de flags, movimentos e
  apagamentos posteriores não.
- **Reinício de pasta.** Quando o servidor renumera uma pasta (`UIDVALIDITY` do
  IMAP), a pasta volta a ler-se desde o início e o resultado diz `reset: true`.
  As mensagens ficam com ids novos: deduplica também pelo `messageId`.
- **Mensagens grandes.** Acima de `maxMessageBytes` (25 MiB por omissão) a
  mensagem não é descarregada; vai uma vez para `onSkipped` e a sincronização
  segue.

A API completa está na [referência do pacote](/reference/packages/mailbox).
