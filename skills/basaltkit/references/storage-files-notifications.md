# Storage (S3), files, mail, notifications

Read the installed `.d.ts`/README before using any option below — these
packages have many knobs; this page gives the shape and the rules.

## Storage — `@basaltkit/storage` (+ `storage-s3`, `storage-gcs`, `storage-azure`)

```ts
import { storagePlugin, STORAGE } from '@basaltkit/storage'
import { s3Disk } from '@basaltkit/storage-s3'   // s3Disk(S3DriverOptions & DiskOptions) — read its .d.ts for options

storagePlugin({
  default: 'uploads',
  disks: {
    uploads: { driver: 'local', root: './storage' },            // dev
    // documents: s3Disk({ bucket, region, endpoint, credentials, forcePathStyle }), // S3/MinIO/R2
  },
})

const disk = container.get(STORAGE).disk()            // or .disk('documents')
await disk.put('avatars/1.png', buffer, { contentType: 'image/png' })
const bytes = await disk.get('avatars/1.png')         // Buffer; StorageFileNotFoundError if missing
await disk.exists(key); await disk.delete(key); await disk.list('avatars')
await disk.temporaryUrl(key, '15m')                   // signed URL (drivers that support it); temporaryUploadUrl for direct browser uploads
```

- Paths are prefixed `tenants/<id>/` from `ctx().tenant` automatically. With
  tenancy registered a scoped disk **fails closed** without a tenant
  (`STORAGE_TENANT_REQUIRED`). A deliberately central disk says so:
  `scope: null` (or `onMissingScope: 'root'`). Don't add `scope: null` to
  silence an error in tenant code — enter the tenant instead.
- Keys returned by `list()` are relative to the scope; feed them back to `get()`.
- Large files: `putStream` / streaming reads; never buffer unbounded uploads.

## Files — `@basaltkit/files` (+ `files-prisma`, `files-versions`, `image-sharp`)

Upload/metadata layer over storage: `filesPlugin`, `fileRoutes()`, size/type
limits, content sniffing, quotas, quarantine until scanned (`requireScan`),
post-processing hooks. Use it instead of writing multipart handling + a file
table yourself.

## Mail — `@basaltkit/mailer` (+ `mailer-smtp`)

```ts
import { defineMail, html, mailerPlugin, MAILER } from '@basaltkit/mailer'

export const WelcomeEmail = defineMail({
  name: 'welcome',
  schema: z.object({ name: z.string() }),
  subject: ({ name }) => `Welcome, ${name}!`,
  html: ({ name }) => html`<p>Hello ${name}</p>`,   // html`` escapes interpolations; raw() opts out
})
```

Drivers: SMTP, Resend, SES, Mailgun, log, memory. Tests: `fakeMailer()` from
`@basaltkit/testing` (`assertSent`). Send transactional mail from hooks
(`auth:password_reset_requested`) or services — never build HTML by string
concatenation.

## Notifications — `@basaltkit/notifications`

```ts
import { defineNotification, notificationsPlugin, NOTIFIER } from '@basaltkit/notifications'

export const InvoicePaidNotice = defineNotification({
  name: 'invoice.paid',
  schema: z.object({ number: z.string(), amount: z.number() }),
  channels: ['mail', 'inApp'],
  via: {
    mail: (d) => ({ subject: `Invoice ${d.number} paid`, text: `We received ${d.amount}.` }),
    inApp: (d) => ({ title: 'Invoice paid', body: d.number }),
  },
})
const report = await container.get(NOTIFIER).notify(recipient, InvoicePaidNotice, data)
// { sent, failed, skipped } — one failing channel never blocks the others
```

`@basaltkit/mailer` is a peer: register `mailerPlugin` for the mail channel.
Per-recipient preferences, digests, mandatory channels, SMS/WhatsApp and the
in-app inbox (`notifications-prisma`) are built in. Notify from an outbox
dispatch or a job when it must not be lost; from an event listener when
best-effort is acceptable.
