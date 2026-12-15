# Mailbox sync

`@basaltkit/mailbox` reads an existing mailbox (the office inbox and sent folder
on Gmail, Microsoft 365 or any IMAP server) into the app, so mail can be filed
against cases, clients or deals. It is the other half of
[inbound mail](/guide/inbound-mail): inbound mail **receives** messages sent to an
address the app owns; the mailbox sync **reads** a mailbox a person already uses.

```bash
pnpm add @basaltkit/mailbox imapflow
```

No plugin, no routes, no storage of its own: you call `syncMailbox()` from a
scheduled job, and it hands each new message to your handler.

[[toc]]

## How a sync works

Each folder has a **cursor**, kept in a store you provide. A run asks the driver
for the messages after the cursor, in batches, and calls `onMessage` for each
one. The cursor is saved **after** the handler resolves, so:

- a crash repeats at most the message in flight — the handler must be
  idempotent on `message.id`;
- a handler that throws stops the run on that message (`MailboxSyncError`), and
  the next run retries it;
- a run handles at most `maxMessagesPerRun` messages (500 by default), so a
  first sync of a large mailbox spreads over several runs (`result.more`).

The mailbox is never changed: folders are opened read-only and bodies fetched
with `BODY.PEEK`, so nothing is marked as read.

```ts
import { syncMailbox } from '@basaltkit/mailbox'
import { imapDriver } from '@basaltkit/mailbox/imap'

const driver = imapDriver({
  host: 'imap.gmail.com',
  auth: { user: account.address, accessToken: () => oauth.freshAccessToken(account) },
})
try {
  await syncMailbox({
    driver,
    account: `${tenant.id}:${account.id}`,
    store: cursors,
    since: new Date(Date.now() - 90 * 86_400_000), // first sync: the last 90 days
    parse: { trustedAuthservIds: ['mx.google.com'] },
    async onMessage({ message, parse }) {
      if (await emails.exists(message.id)) return
      const mail = await parse()
      await emails.create({ id: message.id, messageId: mail.messageId, subject: mail.subject, raw: message.raw })
    },
  })
} finally {
  await driver.close()
}
```

`parse()` is the bounded parser of `@basaltkit/inbound-mail`: the same limits
on size and parts, the same sanitised attachment names, and SPF/DKIM/DMARC
verdicts only from the servers you list.

## Providers and credentials

`imapDriver` takes a password or an OAuth2 access token (XOAUTH2). A token given
as a function is called on every connect, so it can be refreshed.

| Provider | `host` | Auth |
| --- | --- | --- |
| Gmail / Google Workspace | `imap.gmail.com` | access token, scope `https://mail.google.com/` |
| Microsoft 365 / Outlook | `outlook.office365.com` | access token, scope `IMAP.AccessAsUser.All` |
| Any IMAP server | your server | `user` + `pass` |

The connection is TLS on port 993. `secure: false` throws unless
`allowInsecure: true` is also set, because without TLS the password can cross
the network in clear. Obtaining, storing and encrypting the credentials is the
app's job.

### Microsoft 365 without IMAP: the Graph driver {#graph}

Many Microsoft 365 tenants switch IMAP off. `graphDriver` reads the same
mailbox over the Graph API — a `delta` query per folder, each message's MIME
fetched as is, so `parse()` sees what IMAP would have given:

```ts
import { graphDriver } from '@basaltkit/mailbox/graph'

const driver = graphDriver({
  getAccessToken: () => tokens.forAccount(account), // Mail.Read; refresh it here
  // user: 'ana@firm.ao',                           // application permission instead of 'me'
})
await syncMailbox({ driver, account, store, onMessage })
```

Folders are keyed by their Graph id, with the inbox and sent folder marked, so
the default folder choice works unchanged. `message.serverId` is the Graph
message id (`uid` is `0`), `\Seen` mirrors `isRead`. An expired delta (HTTP 410)
re-reads the folder and reports `reset`. Only links on the Graph host are
followed, so a tampered cursor cannot send the token elsewhere. After a 401 the
driver calls `getAccessToken({ forceRefresh: true })` once and retries; only a
second refusal is `MailboxAuthRequiredError`.

### When the account must be reconnected {#auth-required}

A revoked consent, an expired refresh token or a changed password is not a
transient error. Both drivers throw `MailboxAuthRequiredError` (code
`MAILBOX_AUTH_REQUIRED`) for it, and `syncMailbox` lets it through unwrapped:
catch it, mark the account "reconnect", and stop scheduling it until the user
signs in again.

## Running it

Run one sync per account at a time — two overlapping runs read the same
messages. A [scheduled job](/guide/scheduler) with a lock does that. In a
multi-tenant app, put the tenant in the `account` key and run the tenant's
accounts inside `tenancy.run(tenant, …)` so the handler writes to the right
tenant.

## Limits

- **Append-only.** New messages are reported; later flag changes, moves and
  deletions are not.
- **Folder resets.** When the server renumbers a folder (IMAP `UIDVALIDITY`),
  the folder is read again from the start and its result says `reset: true`.
  The messages then have new ids: dedupe on the parsed `messageId` too.
- **Empty pages.** A batch with no messages that still says `more` is followed
  as long as its cursor moves (a Graph delta round does this), up to
  `maxEmptyPages` (20) in a row.
- **Large messages.** Over `maxMessageBytes` (25 MiB by default) a message is
  not downloaded; it goes to `onSkipped` once and the sync moves on.

The full API is in the [package reference](/reference/packages/mailbox).
