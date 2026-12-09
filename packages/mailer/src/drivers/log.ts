import { isProductionEnvironment } from '@basaltkit/core'
import type { MailDriver } from '../driver.js'
import { attachmentSize, type ResolvedMail } from '../message.js'

export interface LogMailDriverOptions {
  /**
   * Include the full message body in the log line. Default: `true` only when
   * `NODE_ENV` is explicitly `development` or `test`, `false` anywhere else
   * (production, staging, or NODE_ENV unset — fail-closed) — mail bodies routinely carry password
   * reset links, magic links and tokens, which must not end up retained by a
   * log aggregator because a deploy was left on the default driver.
   */
  logBody?: boolean
}

/** Development driver: prints the message to a sink instead of sending it. */
export class LogMailDriver implements MailDriver {
  readonly name = 'log'
  private readonly logBody: boolean

  constructor(
    private readonly sink: (line: string) => void = console.log,
    options: LogMailDriverOptions = {},
  ) {
    this.logBody = options.logBody ?? !isProductionEnvironment()
  }

  async send(message: ResolvedMail): Promise<void> {
    const body = this.logBody
      ? (message.text ?? message.html ?? '(empty body)')
      : '(body redacted in production — pass `logBody: true` to log it, or configure a real driver)'
    // Names and sizes, never the bytes: a log line is not a place for a PDF.
    const anexos = (message.attachments ?? [])
      .map((a) => `\n[attachment] ${a.filename} (${a.contentType ?? 'unknown type'}, ${attachmentSize(a)} bytes)`)
      .join('')
    this.sink(`[mail] ${message.mail} → ${message.to.join(', ')} | ${message.subject}\n` + body + anexos)
  }

  async disconnect(): Promise<void> {}
}
