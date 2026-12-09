import { describe, expect, it } from 'vitest'
import {
  defineMail,
  LogMailDriver,
  Mailer,
  MailHeaderInjectionError,
  MailgunMailDriver,
  MemoryMailDriver,
  ResendMailDriver,
  SesMailDriver,
  attachmentSize,
  type ResolvedMail,
} from '../src/index.js'

const Invoice = defineMail<{ number: string }>({
  name: 'invoice',
  subject: ({ number }) => `Invoice ${number}`,
  text: ({ number }) => `Attached: invoice ${number}`,
})

/** `%PDF-1.4` plus a byte that is not valid UTF-8 — proves bytes survive untouched. */
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0xff])
const PDF_B64 = Buffer.from(PDF).toString('base64')

const setup = () => {
  const driver = new MemoryMailDriver()
  return { driver, mailer: new Mailer(driver, { from: 'billing@firm.dev' }) }
}

function fakeFetch() {
  const calls: { url: string; init: RequestInit }[] = []
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return { ok: true, status: 200, text: async () => '' }
  }) as unknown as typeof fetch
  return { fn, calls }
}

const withAttachment: ResolvedMail = {
  mail: 'invoice',
  to: ['client@example.com'],
  from: 'billing@firm.dev',
  cc: [],
  bcc: [],
  subject: 'Invoice 42',
  text: 'see attached',
  attachments: [{ filename: 'invoice-42.pdf', content: PDF_B64, contentType: 'application/pdf' }],
}

describe('resolving attachments', () => {
  it('turns bytes into base64 on the resolved message', async () => {
    const { driver, mailer } = setup()
    await mailer.send(
      Invoice,
      { number: '42' },
      { to: 'client@example.com', attachments: [{ filename: 'invoice-42.pdf', content: PDF, contentType: 'application/pdf' }] },
    )
    expect(driver.sent[0]!.attachments).toEqual([
      { filename: 'invoice-42.pdf', content: PDF_B64, contentType: 'application/pdf' },
    ])
  })

  it('takes a string as UTF-8 text', () => {
    const { mailer } = setup()
    const m = mailer.resolve(Invoice, { number: '1' }, {
      to: 'a@b.dev',
      attachments: [{ filename: 'notes.txt', content: 'olá' }],
    })
    expect(Buffer.from(m.attachments![0]!.content, 'base64').toString('utf8')).toBe('olá')
    expect(m.attachments![0]!.contentType).toBeUndefined()
  })

  it('leaves `attachments` off a message that has none — old fixtures stay equal', () => {
    const { mailer } = setup()
    const m = mailer.resolve(Invoice, { number: '1' }, { to: 'a@b.dev', attachments: [] })
    expect('attachments' in m).toBe(false)
  })

  it('survives a queue round-trip through JSON with the bytes intact', async () => {
    const { driver, mailer } = setup()
    mailer.useQueue(async (m) => mailer.deliver(JSON.parse(JSON.stringify(m)) as ResolvedMail))
    await mailer.send(Invoice, { number: '42' }, {
      to: 'client@example.com',
      attachments: [{ filename: 'invoice-42.pdf', content: PDF }],
    })
    expect(Buffer.from(driver.sent[0]!.attachments![0]!.content, 'base64')).toEqual(Buffer.from(PDF))
  })

  it('reports the decoded size without decoding', () => {
    expect(attachmentSize(withAttachment.attachments![0]!)).toBe(PDF.length)
  })
})

describe('header safety', () => {
  const send = (filename: string, contentType?: string) =>
    setup().mailer.send(Invoice, { number: '1' }, {
      to: 'a@b.dev',
      attachments: [{ filename, content: 'x', ...(contentType ? { contentType } : {}) }],
    })

  it.each([
    ['a line break', 'a.pdf\r\nBcc: evil@x.com'],
    ['a path', '../../etc/passwd'],
    ['a Windows path', 'C:\\evil.pdf'],
    ['an empty name', ''],
  ])('refuses a filename with %s', async (_, name) => {
    await expect(send(name)).rejects.toBeInstanceOf(MailHeaderInjectionError)
  })

  it('refuses a content type that smuggles a header', async () => {
    await expect(send('a.pdf', 'application/pdf\r\nX-Evil: 1')).rejects.toBeInstanceOf(MailHeaderInjectionError)
  })

  it('accepts a content type with a parameter', async () => {
    await expect(send('a.csv', 'text/csv; charset=utf-8')).resolves.toBeUndefined()
  })

  it('re-checks a message that comes back from a queue', async () => {
    const mailer = new Mailer(new MemoryMailDriver(), { from: 'x@y.dev' })
    const forged = { ...withAttachment, attachments: [{ filename: 'a\nb', content: 'eA==' }] }
    await expect(mailer.deliver(forged)).rejects.toBeInstanceOf(MailHeaderInjectionError)
  })
})

describe('drivers', () => {
  it('log prints name, type and size — never the bytes', async () => {
    const lines: string[] = []
    await new LogMailDriver((l) => lines.push(l), { logBody: true }).send(withAttachment)
    expect(lines[0]).toContain('[attachment] invoice-42.pdf (application/pdf, 9 bytes)')
    expect(lines[0]).not.toContain(PDF_B64)
  })

  it('resend sends base64 content and content_type', async () => {
    const { fn, calls } = fakeFetch()
    await new ResendMailDriver({ apiKey: 're_x', fetch: fn }).send(withAttachment)
    expect(JSON.parse(calls[0]!.init.body as string).attachments).toEqual([
      { filename: 'invoice-42.pdf', content: PDF_B64, content_type: 'application/pdf' },
    ])
  })

  it('ses sends Message.Attachments with base64 RawContent', async () => {
    const { fn, calls } = fakeFetch()
    await new SesMailDriver({ region: 'eu-west-1', accessKeyId: 'k', secretAccessKey: 's', fetch: fn }).send(withAttachment)
    expect(JSON.parse(calls[0]!.init.body as string).Content.Simple.Attachments).toEqual([
      {
        FileName: 'invoice-42.pdf',
        RawContent: PDF_B64,
        ContentDisposition: 'ATTACHMENT',
        ContentTransferEncoding: 'BASE64',
        ContentType: 'application/pdf',
      },
    ])
  })

  it('mailgun switches to multipart with one `attachment` part per file', async () => {
    const { fn, calls } = fakeFetch()
    await new MailgunMailDriver({ apiKey: 'k', domain: 'mg.firm.dev', fetch: fn }).send(withAttachment)
    const body = calls[0]!.init.body as FormData
    expect(body).toBeInstanceOf(FormData)
    // fetch sets the multipart boundary; a hand-set content-type would break it.
    expect((calls[0]!.init.headers as Record<string, string>)['content-type']).toBeUndefined()
    expect(body.get('subject')).toBe('Invoice 42')
    const file = body.get('attachment') as File
    expect(file.name).toBe('invoice-42.pdf')
    expect(file.type).toBe('application/pdf')
    expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(PDF))
  })

  it('mailgun without attachments stays form-encoded, as before', async () => {
    const { fn, calls } = fakeFetch()
    const { attachments: _, ...plain } = withAttachment
    await new MailgunMailDriver({ apiKey: 'k', domain: 'mg.firm.dev', fetch: fn }).send(plain)
    expect(typeof calls[0]!.init.body).toBe('string')
    expect((calls[0]!.init.headers as Record<string, string>)['content-type']).toBe('application/x-www-form-urlencoded')
  })
})
