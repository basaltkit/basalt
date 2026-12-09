import type { SafeHtml } from './html.js'
import { BasaltError } from '@basaltkit/core'

/** Structural schema compatible with Zod. */
export interface MailSchema<T> {
  safeParse(input: unknown): { success: boolean; data?: T; error?: unknown }
}

export class MailValidationError extends BasaltError {
  constructor(
    readonly mail: string,
    readonly issues: unknown,
  ) {
    super('MAIL_INVALID', `Invalid data for mail "${mail}": ${JSON.stringify(issues)}`)
  }
}

export class MailIncompleteError extends BasaltError {
  constructor(field: 'to' | 'from') {
    super(
      'MAIL_INCOMPLETE',
      field === 'to'
        ? 'Mail has no recipient. Pass `to` in the envelope.'
        : 'Mail has no sender. Pass `from` in the envelope or configure a default in mailerPlugin.',
    )
  }
}

/**
 * Raised when a header-bearing field (subject or an address) carries a CR/LF
 * or an otherwise malformed value — the classic email header-injection vector
 * (`\r\nBcc: evil@x.com`). Thrown at the single envelope-assembly choke point,
 * so every driver is protected, not just SMTP.
 */
export class MailHeaderInjectionError extends BasaltError {
  /** HTTP status for adapters that surface framework errors to clients. */
  readonly status = 400

  constructor(
    readonly field: 'subject' | 'to' | 'cc' | 'bcc' | 'replyTo' | 'from' | 'attachment',
    readonly value: string,
  ) {
    super(
      'MAIL_HEADER_INJECTION',
      `Refusing to send: mail field "${field}" contains a line break or a malformed ` +
        `address (possible header injection): ${JSON.stringify(value)}`,
    )
  }
}

/** An API-based driver (Resend, SES, …) got a non-success response from the provider. */
export class MailDeliveryError extends BasaltError {
  constructor(
    readonly driver: string,
    readonly httpStatus: number,
    readonly detail: string,
  ) {
    super('MAIL_DELIVERY_FAILED', `${driver} rejected the message (HTTP ${httpStatus}): ${detail}`)
  }
}

/** CR or LF — the raw header-injection vector, illegal anywhere in a header value. */
// eslint-disable-next-line no-control-regex
const NEWLINE = /[\r\n]/
/** Any CR, LF, NUL or other C0/C1 control char — never legal inside an address. */
// eslint-disable-next-line no-control-regex
const CONTROL_OR_NEWLINE = /[\r\n\x00-\x1f\x7f]/

/** Extracts the addr-spec from either `addr@host` or `"Name" <addr@host>`. */
function extractAddrSpec(value: string): string {
  const angle = value.match(/<([^<>]*)>/)
  return (angle ? angle[1]! : value).trim()
}

/**
 * Conservative RFC-5322-ish sanity check — NOT a full parser. Its only job is
 * to block header injection and obvious garbage: no control chars, and the
 * addr-spec must have exactly one `@` (not leading/trailing) and no whitespace.
 * Display-name forms like `"Alice" <alice@example.com>` are allowed.
 */
function isPlausibleAddress(value: string): boolean {
  if (CONTROL_OR_NEWLINE.test(value)) return false
  const addr = extractAddrSpec(value)
  if (addr.length === 0) return false
  if (/\s/.test(addr)) return false
  const at = addr.indexOf('@')
  if (at <= 0 || at !== addr.lastIndexOf('@') || at === addr.length - 1) return false
  return true
}

/**
 * The single header-safety choke point. Every resolved message passes through
 * here before it reaches any driver. Rejects CR/LF in the subject and any
 * malformed/injecting address in from/to/cc/bcc/replyTo.
 */
export function assertHeaderSafe(message: ResolvedMail): void {
  if (NEWLINE.test(message.subject)) {
    throw new MailHeaderInjectionError('subject', message.subject)
  }
  const addressFields: [MailHeaderInjectionError['field'], string[]][] = [
    ['from', [message.from]],
    ['to', message.to],
    ['cc', message.cc],
    ['bcc', message.bcc],
    ['replyTo', message.replyTo ? [message.replyTo] : []],
  ]
  for (const [field, values] of addressFields) {
    for (const value of values) {
      if (!isPlausibleAddress(value)) throw new MailHeaderInjectionError(field, value)
    }
  }
  // A filename and a content type both end up in MIME headers
  // (Content-Disposition / Content-Type), so they get the same guard.
  for (const a of message.attachments ?? []) {
    if (!isSafeFilename(a.filename)) throw new MailHeaderInjectionError('attachment', a.filename)
    if (a.contentType !== undefined && !CONTENT_TYPE.test(a.contentType)) {
      throw new MailHeaderInjectionError('attachment', a.contentType)
    }
  }
}

/** `type/subtype`, with optional parameters — no line breaks, no quotes tricks. */
const CONTENT_TYPE = /^[\w.+-]+\/[\w.+-]+(?:\s*;\s*[\w.+-]+=[\w.+-]+)*$/

/** No control chars, no path separators, not empty, at most 255 chars. */
function isSafeFilename(name: string): boolean {
  return name.length > 0 && name.length <= 255 && !CONTROL_OR_NEWLINE.test(name) && !/[\\/]/.test(name)
}

/** A file to attach, as the caller passes it. */
export interface Attachment {
  /** The name the recipient sees, e.g. `invoice-2026-0042.pdf`. No path separators. */
  filename: string
  /** The bytes. A string is taken as UTF-8 text (a CSV, an `.ics`). */
  content: Uint8Array | string
  /** MIME type, e.g. `application/pdf`. Omitted ⇒ the driver/provider guesses from the name. */
  contentType?: string
}

/**
 * An attachment once resolved: the bytes as **base64**.
 *
 * Base64 and not a `Uint8Array` because a `ResolvedMail` must survive
 * `useQueue()` — a job payload goes through JSON, and a `Uint8Array` comes out
 * the other side as `{ "0": 37, "1": 80, … }`. Every HTTP provider wants base64
 * anyway; SMTP decodes it back.
 */
export interface ResolvedAttachment {
  filename: string
  /** Base64 of the bytes. */
  content: string
  contentType?: string | undefined
}

export interface Envelope {
  to: string | string[]
  from?: string
  cc?: string | string[]
  bcc?: string | string[]
  replyTo?: string
  /** Files to attach. Every built-in driver forwards them; `log` prints names and sizes only. */
  attachments?: Attachment[]
}

/** Fully resolved message — what drivers receive. */
export interface ResolvedMail {
  mail: string
  to: string[]
  from: string
  cc: string[]
  bcc: string[]
  replyTo?: string | undefined
  subject: string
  text?: string | undefined
  html?: string | undefined
  /** Omitted when the mail has none — existing drivers and fixtures stay valid. */
  attachments?: ResolvedAttachment[] | undefined
}

export interface MailDefinition<T = void> {
  readonly name: string
  readonly schema?: MailSchema<T> | undefined
  subject(data: T): string
  text?(data: T): string
  html?(data: T): string | SafeHtml
}

/**
 * Defines a typed, renderable mail:
 *
 * export const WelcomeEmail = defineMail({
 *   name: 'welcome',
 *   schema: z.object({ name: z.string() }),
 *   subject: ({ name }) => `Welcome, ${name}!`,
 *   text: ({ name }) => `Hello ${name}`,
 *   html: ({ name }) => `<h1>Hello ${name}</h1>`,
 * })
 */
export function defineMail<T = void>(definition: MailDefinition<T>): MailDefinition<T> {
  return definition
}

export function validateMailData<T>(mail: MailDefinition<T>, data: unknown): T {
  if (!mail.schema) return data as T
  const result = mail.schema.safeParse(data)
  if (!result.success) {
    const issues =
      (result.error as { issues?: unknown[] } | undefined)?.issues ?? result.error ?? 'unknown'
    throw new MailValidationError(mail.name, issues)
  }
  return result.data as T
}

/** Normalises caller attachments to base64 — see {@link ResolvedAttachment}. */
export function resolveAttachments(list: Attachment[] | undefined): ResolvedAttachment[] | undefined {
  if (!list || list.length === 0) return undefined
  return list.map((a) => ({
    filename: a.filename,
    content: Buffer.from(typeof a.content === 'string' ? Buffer.from(a.content, 'utf8') : a.content).toString('base64'),
    ...(a.contentType !== undefined ? { contentType: a.contentType } : {}),
  }))
}

/** Decoded size in bytes of a base64 attachment — for logs, without decoding. */
export function attachmentSize(a: ResolvedAttachment): number {
  const padding = a.content.endsWith('==') ? 2 : a.content.endsWith('=') ? 1 : 0
  return Math.floor((a.content.length * 3) / 4) - padding
}

export function toList(value: string | string[] | undefined): string[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}
