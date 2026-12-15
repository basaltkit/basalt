# @basaltkit/mailbox

Read a mailbox from a Basalt app: the office inbox and sent folder, synced into
your own tables so mail can be filed against cases, clients or deals.

- **Append-only sync with a cursor per folder.** Each run continues where the last one stopped. Nothing in the mailbox is changed: folders are opened read-only and bodies are fetched with `BODY.PEEK`, so no message is marked as read.
- **At-least-once.** The cursor is saved after each message your handler accepts. A crash repeats at most the message in flight; a handler that throws stops the run on that message, and the next run retries it.
- **Bounded.** `batchSize` per round trip, `maxMessagesPerRun` per call (a first sync of a large mailbox spreads over several runs), and messages over `maxMessageBytes` are reported without being downloaded.
- **Bounded parsing.** `parse()` is `parseInbound` from [`@basaltkit/inbound-mail`](../inbound-mail/README.md): limits on size, depth, parts and attachments, sanitised filenames, SPF/DKIM/DMARC only from servers you trust.
- **IMAP, Gmail and Microsoft 365.** `imapDriver` speaks IMAP with a password or an OAuth2 access token (XOAUTH2), over TLS. Plain text is refused unless you say otherwise.
- **Microsoft 365 without IMAP.** `graphDriver` (`@basaltkit/mailbox/graph`) reads the same mailbox over the Graph API with delta queries — no extra dependency.
- **Reconnect, not retry.** A refused credential (revoked consent, expired token) is `MailboxAuthRequiredError`, from either driver.

No plugin, no routes, no storage of its own: you call `syncMailbox()` from a scheduled job and keep the cursors where you keep everything else.

```bash
pnpm add @basaltkit/mailbox imapflow
```

`imapflow` is an optional peer dependency, needed only by `@basaltkit/mailbox/imap`.

## Sync a mailbox

```ts
import { syncMailbox, type MailboxCursorStore } from '@basaltkit/mailbox'
import { imapDriver } from '@basaltkit/mailbox/imap'

const driver = imapDriver({
  host: 'imap.gmail.com',
  auth: { user: account.address, accessToken: () => oauth.freshAccessToken(account) },
})

try {
  const result = await syncMailbox({
    driver,
    account: `${tenant.id}:${account.id}`,       // key of this mailbox in the cursor store
    store: cursors,                              // a MailboxCursorStore (see below)
    since: new Date(Date.now() - 90 * 86_400_000), // first sync: the last 90 days only
    parse: { trustedAuthservIds: ['mx.google.com'] },
    async onMessage({ message, parse }) {
      // Idempotent on message.id: a crash can deliver the same message twice.
      if (await emails.exists(message.id)) return
      const mail = await parse()
      await emails.create({
        id: message.id,
        folder: message.folder,
        messageId: mail.messageId,
        subject: mail.subject,
        from: mail.from?.address,
        receivedAt: message.receivedAt ?? mail.date,
        raw: message.raw,                          // or file it with @basaltkit/files
      })
    },
    onSkipped(entry) {
      log.warn({ id: entry.id, size: entry.size }, 'message too large to sync')
    },
  })
  // result: { delivered, skipped, more, folders: [{ folder, delivered, skipped, reset, more }] }
} finally {
  await driver.close()
}
```

By default it reads the inbox and the sent folder, found by the role the server
declares (`\Inbox`, `\Sent`). Pass `folders: ['INBOX', 'Archive']`, or a
function that receives every listed folder, to choose others.

Run it from one scheduled job per account, never two at once for the same
account: two overlapping runs would read the same messages. With
`@basaltkit/scheduler` that is a single job with a lock; in a multi-tenant app,
run each tenant's accounts inside `tenancy.run(tenant, …)`.

## Providers

| Provider | Options |
| --- | --- |
| Gmail / Google Workspace | `host: 'imap.gmail.com'`, `auth: { user, accessToken }` with the `https://mail.google.com/` scope |
| Microsoft 365 / Outlook | `host: 'outlook.office365.com'`, `auth: { user, accessToken }` with the `IMAP.AccessAsUser.All` scope |
| Any IMAP server | `host`, `port` (default 993), `auth: { user, pass }` |

`accessToken` may be a function: it is called on every connect, so it can
refresh an expired token. Getting and storing the OAuth tokens is the app's job,
and so is encrypting the stored passwords and tokens.

`secure: false` (STARTTLS when offered, plain text when not) throws unless you
also pass `allowInsecure: true`. Use it for a local test server only.

## Cursor store

The cursor is an opaque string per account and folder. A store is two methods:

```ts
import type { MailboxCursorStore } from '@basaltkit/mailbox'

const cursors: MailboxCursorStore = {
  async get(account, folder) {
    const row = await db.mailboxCursor.findUnique({ where: { account_folder: { account, folder } } })
    return row?.cursor
  },
  async set(account, folder, cursor) {
    await db.mailboxCursor.upsert({
      where: { account_folder: { account, folder } },
      create: { account, folder, cursor },
      update: { cursor },
    })
  },
}
```

`MemoryMailboxCursorStore` is the in-process version for tests.

## What it does not do

- **Flags, moves and deletions are not synced.** The sync reports messages that arrived; it does not follow a message being read, moved or deleted later.
- **A folder reset re-reads the folder.** When the server renumbers a folder (IMAP `UIDVALIDITY` changes), the old cursor no longer applies and the folder is read from the start; the folder's result says `reset: true`. Every message then has a new `id`, so dedupe on the parsed `messageId` as well.
- **No sending.** Use `@basaltkit/mailer`.

## API

| Export | What it is |
| --- | --- |
| `syncMailbox(options)` | Reads new mail into `onMessage`, saving a cursor per folder. Returns `{ account, delivered, skipped, more, folders }`. |
| `MailboxSyncError` | Thrown when `onMessage` or `onSkipped` throws; carries `account`, `folder`, `messageId` and the `cause`. |
| `defaultFolders(folders)` | The inbox, then the sent folder. |
| `MemoryMailboxCursorStore` | In-process `MailboxCursorStore`. |
| `MailboxDriver` | The contract a driver implements: `listFolders()`, `fetch({ folder, cursor, since, limit, maxMessageBytes })`, `close()`. |
| `imapDriver(options)` (`/imap`) | The IMAP driver, on `imapflow`. |

`syncMailbox` options: `driver`, `account`, `store`, `onMessage`, `onSkipped?`,
`folders?`, `since?`, `batchSize?` (50), `maxMessagesPerRun?` (500),
`maxMessageBytes?` (25 MiB), `parse?`, `signal?`.
