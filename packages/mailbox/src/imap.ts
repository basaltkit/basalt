import type { ConnectionOptions } from 'node:tls'
import type {
  MailboxDriver,
  MailboxEntry,
  MailboxFetchInput,
  MailboxFetchResult,
  MailboxFolder,
} from './contract.js'
import { MailboxAuthRequiredError } from './contract.js'

/**
 * The part of an `imapflow` client this driver uses. `imapflow` satisfies it;
 * a test passes a fake through `client`.
 */
export interface ImapClient {
  connect(): Promise<void>
  logout(): Promise<void>
  close(): void
  readonly usable: boolean
  readonly mailbox: false | { uidValidity: bigint; uidNext: number }
  list(): Promise<Array<{ path: string; name: string; specialUse?: string | undefined; flags: Set<string> }>>
  getMailboxLock(path: string, options?: { readOnly?: boolean }): Promise<{ release(): void }>
  search(query: { uid?: string | undefined; since?: Date | undefined }, options: { uid: true }): Promise<number[] | false | undefined>
  fetchAll(
    range: number[],
    query: { uid: true; size?: boolean; flags?: boolean; internalDate?: boolean; source?: boolean },
    options: { uid: true },
  ): Promise<
    Array<{
      uid: number
      size?: number | undefined
      flags?: Set<string> | undefined
      internalDate?: Date | string | undefined
      source?: Uint8Array | undefined
    }>
  >
}

export interface ImapClientOptions {
  host: string
  port: number
  secure: boolean
  auth: { user: string; pass?: string; accessToken?: string }
  tls?: ConnectionOptions
  logger: false | ImapLogger
}

export interface ImapLogger {
  debug(obj: unknown): void
  info(obj: unknown): void
  warn(obj: unknown): void
  error(obj: unknown): void
}

export type ImapAuth =
  | { user: string; pass: string }
  /** OAuth2 (XOAUTH2): Gmail, Microsoft 365. A function is called on every connect, so it can refresh the token. */
  | { user: string; accessToken: string | (() => Promise<string>) }

export interface ImapDriverOptions {
  host: string
  /** Default 993. */
  port?: number
  /**
   * Default `true` (TLS from the first byte). `false` means STARTTLS when the
   * server offers it and plain text when it does not, so it is refused unless
   * `allowInsecure` is set too.
   */
  secure?: boolean
  /** Allows `secure: false`: credentials may then cross the network in clear. Local test servers only. */
  allowInsecure?: boolean
  auth: ImapAuth
  /** Extra TLS options (a private CA, for instance). Certificate checks stay on unless you turn them off here. */
  tls?: ConnectionOptions
  /** imapflow's logger. Default off: its debug output includes the protocol. */
  logger?: false | ImapLogger
  /** Builds the client. Default: `new ImapFlow(options)` from the `imapflow` peer dependency. */
  client?: (options: ImapClientOptions) => ImapClient | Promise<ImapClient>
}

interface ImapCursor {
  v: 1
  uidValidity: string
  uid: number
}

const encodeCursor = (uidValidity: bigint, uid: number): string =>
  JSON.stringify({ v: 1, uidValidity: uidValidity.toString(), uid } satisfies ImapCursor)

function decodeCursor(cursor: string): ImapCursor {
  let value: unknown
  try {
    value = JSON.parse(cursor)
  } catch {
    value = undefined
  }
  const c = value as Partial<ImapCursor> | undefined
  if (
    !c ||
    c.v !== 1 ||
    typeof c.uidValidity !== 'string' ||
    !/^\d+$/.test(c.uidValidity) ||
    !Number.isSafeInteger(c.uid) ||
    (c.uid as number) < 0
  ) {
    throw new TypeError('imapDriver: the cursor is not one this driver wrote')
  }
  return c as ImapCursor
}

async function defaultClient(options: ImapClientOptions): Promise<ImapClient> {
  let mod: { ImapFlow: new (options: ImapClientOptions) => ImapClient }
  try {
    mod = (await import('imapflow')) as unknown as typeof mod
  } catch (cause) {
    throw new Error('imapDriver needs the "imapflow" package: pnpm add imapflow', { cause })
  }
  return new mod.ImapFlow(options)
}

const toDate = (value: Date | string | undefined): Date | undefined => {
  if (value === undefined) return undefined
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/** The day `since` falls on, at midnight UTC: IMAP SINCE compares dates, not times. */
const sinceDay = (since: Date): Date => new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate()))

/**
 * Reads a mailbox over IMAP (any server, Gmail and Microsoft 365 included, with
 * a password or an OAuth2 access token). Folders are opened read-only and
 * message bodies are fetched with `BODY.PEEK`, so nothing is marked as read.
 * One connection, opened on first use and reused until `close()`.
 */
export function imapDriver(options: ImapDriverOptions): MailboxDriver {
  const secure = options.secure ?? true
  if (!secure && !options.allowInsecure) {
    throw new TypeError('imapDriver: secure: false can send the password in clear text; set allowInsecure: true to accept that')
  }
  if (!options.host) throw new TypeError('imapDriver: host is required')
  const build = options.client ?? defaultClient
  let client: ImapClient | undefined
  let connecting: Promise<ImapClient> | undefined

  async function open(): Promise<ImapClient> {
    if (client?.usable) return client
    connecting ??= (async () => {
      const auth = options.auth
      const credentials =
        'pass' in auth
          ? { user: auth.user, pass: auth.pass }
          : { user: auth.user, accessToken: typeof auth.accessToken === 'function' ? await auth.accessToken() : auth.accessToken }
      const next = await build({
        host: options.host,
        port: options.port ?? 993,
        secure,
        auth: credentials,
        ...(options.tls ? { tls: options.tls } : {}),
        logger: options.logger ?? false,
      })
      try {
        await next.connect()
      } catch (cause) {
        // imapflow marks a refused LOGIN / AUTHENTICATE: a reconnect is needed, not a retry.
        if ((cause as { authenticationFailed?: unknown } | undefined)?.authenticationFailed === true) {
          throw new MailboxAuthRequiredError('imap', { cause })
        }
        throw cause
      }
      client = next
      return next
    })().finally(() => {
      connecting = undefined
    })
    return connecting
  }

  return {
    name: 'imap',

    async listFolders(): Promise<MailboxFolder[]> {
      const c = await open()
      const listed = await c.list()
      return listed
        .filter((f) => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'))
        .map((f) => ({ path: f.path, name: f.name, ...(f.specialUse ? { specialUse: f.specialUse } : {}) }))
    },

    async fetch(input: MailboxFetchInput): Promise<MailboxFetchResult> {
      const previous = input.cursor === undefined ? undefined : decodeCursor(input.cursor)
      const c = await open()
      const lock = await c.getMailboxLock(input.folder, { readOnly: true })
      try {
        if (!c.mailbox) throw new Error(`imapDriver: could not open folder "${input.folder}"`)
        const uidValidity = c.mailbox.uidValidity
        const reset = previous !== undefined && previous.uidValidity !== uidValidity.toString()
        const fresh = previous === undefined || reset
        const after = fresh ? 0 : previous.uid

        const query: { uid: string; since?: Date } = { uid: `${after + 1}:*` }
        if (fresh && input.since) query.since = sinceDay(input.since)
        const found = (await c.search(query, { uid: true })) || []
        // `n:*` always matches the newest message, even when its UID is below n.
        const uids = [...new Set(found)].filter((uid) => uid > after).sort((a, b) => a - b)
        const batch = uids.slice(0, input.limit)
        if (batch.length === 0) {
          return { entries: [], cursor: encodeCursor(uidValidity, after), reset, more: false }
        }

        const meta = await c.fetchAll(batch, { uid: true, size: true, flags: true, internalDate: true }, { uid: true })
        const byUid = new Map(meta.map((m) => [m.uid, m]))
        const small = batch.filter((uid) => (byUid.get(uid)?.size ?? 0) <= input.maxMessageBytes)
        const sources = new Map<number, Uint8Array>()
        if (small.length > 0) {
          for (const m of await c.fetchAll(small, { uid: true, source: true }, { uid: true })) {
            if (m.source) sources.set(m.uid, m.source)
          }
        }

        const entries: MailboxEntry[] = []
        for (const uid of batch) {
          const m = byUid.get(uid)
          if (!m) continue // expunged between the search and the fetch
          const source = sources.get(uid)
          const base = {
            folder: input.folder,
            uid,
            serverId: String(uid),
            id: `${input.folder}/${uidValidity}/${uid}`,
            size: m.size ?? source?.byteLength ?? 0,
            flags: [...(m.flags ?? [])],
            cursor: encodeCursor(uidValidity, uid),
          }
          const receivedAt = toDate(m.internalDate)
          const withDate = receivedAt ? { ...base, receivedAt } : base
          if (source && source.byteLength <= input.maxMessageBytes) {
            entries.push({ ...withDate, status: 'ok', raw: new Uint8Array(source.buffer, source.byteOffset, source.byteLength) })
          } else if (!small.includes(uid) || source) {
            entries.push({ ...withDate, status: 'too-large' })
          }
          // else: expunged before its body was read; it is gone, move on
        }
        const last = batch[batch.length - 1]!
        return { entries, cursor: encodeCursor(uidValidity, last), reset, more: uids.length > batch.length }
      } finally {
        lock.release()
      }
    },

    async close(): Promise<void> {
      const c = client
      client = undefined
      if (!c) return
      try {
        await c.logout()
      } catch {
        c.close()
      }
    },
  }
}
