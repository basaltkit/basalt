import type { MailDriver } from '../driver.js'
import { MailDeliveryError, type ResolvedMail } from '../message.js'

/** Strip trailing '/' without a backtracking regex (avoids ReDoS on long runs). */
function stripTrailingSlashes(s: string): string {
  let end = s.length
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* '/' */) end--
  return s.slice(0, end)
}

export interface MailgunDriverOptions {
  /** Mailgun private API key. */
  apiKey: string
  /** Your sending domain, e.g. `mg.example.com`. */
  domain: string
  /** API region. Default: `us`. */
  region?: 'us' | 'eu'
  /** Override the API base (default derived from `region`). Override in tests. */
  baseUrl?: string
  /** Injectable fetch (for tests). Default: global `fetch`. */
  fetch?: typeof fetch
}

/**
 * Delivers via the [Mailgun](https://mailgun.com) HTTP API — no SDK. Uses Basic
 * auth (`api:<key>`) and a form-encoded body; a message with attachments goes
 * as `multipart/form-data` instead (one `attachment` part per file), which is
 * the only way Mailgun accepts files. The framework's header-injection guard
 * has already validated the envelope.
 */
export class MailgunMailDriver implements MailDriver {
  readonly name = 'mailgun'
  private readonly baseUrl: string
  private readonly doFetch: typeof fetch

  constructor(private readonly options: MailgunDriverOptions) {
    const region = options.region === 'eu' ? 'https://api.eu.mailgun.net/v3' : 'https://api.mailgun.net/v3'
    this.baseUrl = stripTrailingSlashes(options.baseUrl ?? region)
    this.doFetch = options.fetch ?? fetch
  }

  async send(message: ResolvedMail): Promise<void> {
    const form = new URLSearchParams()
    form.set('from', message.from)
    form.set('to', message.to.join(', '))
    if (message.cc.length > 0) form.set('cc', message.cc.join(', '))
    if (message.bcc.length > 0) form.set('bcc', message.bcc.join(', '))
    if (message.replyTo) form.set('h:Reply-To', message.replyTo)
    form.set('subject', message.subject)
    if (message.text) form.set('text', message.text)
    if (message.html) form.set('html', message.html)

    const auth = Buffer.from(`api:${this.options.apiKey}`).toString('base64')
    const anexos = message.attachments ?? []
    let body: string | FormData = form.toString()
    const headers: Record<string, string> = { authorization: `Basic ${auth}` }
    if (anexos.length > 0) {
      // Multipart: fetch sets the content-type with its boundary itself.
      const multipart = new FormData()
      for (const [k, v] of form) multipart.append(k, v)
      for (const a of anexos) {
        const blob = new Blob([Buffer.from(a.content, 'base64')], a.contentType ? { type: a.contentType } : {})
        multipart.append('attachment', blob, a.filename)
      }
      body = multipart
    } else {
      headers['content-type'] = 'application/x-www-form-urlencoded'
    }
    const res = await this.doFetch(`${this.baseUrl}/${this.options.domain}/messages`, {
      method: 'POST',
      headers,
      body,
    })
    if (!res.ok) {
      throw new MailDeliveryError('mailgun', res.status, (await safeText(res)).slice(0, 500))
    }
  }

  async disconnect(): Promise<void> {
    /* stateless HTTP driver — nothing to close */
  }
}

async function safeText(res: { text(): Promise<string> }): Promise<string> {
  try {
    return await res.text()
  } catch {
    return ''
  }
}
