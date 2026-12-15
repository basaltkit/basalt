import {
  MailboxAuthRequiredError,
  type MailboxDriver,
  type MailboxEntry,
  type MailboxFetchInput,
  type MailboxFetchResult,
  type MailboxFolder,
} from './contract.js'

export interface GraphDriverOptions {
  /**
   * A current access token with `Mail.Read` (delegated) or `Mail.Read`
   * application permission. Called before each request: refresh it there. Throw
   * `MailboxAuthRequiredError` when the refresh token is gone.
   *
   * After a 401 the driver asks once more with `{ forceRefresh: true }` — a
   * token revoked or rotated early — and retries the request with it. Only a
   * second refusal means the account must be reconnected.
   */
  getAccessToken: (options?: { forceRefresh?: boolean }) => Promise<string>
  /** Whose mailbox: `me` (delegated, default) or a user id / UPN (application permission). */
  user?: string
  /** Default `https://graph.microsoft.com/v1.0` (a national cloud has its own). */
  baseUrl?: string
  fetch?: typeof fetch
  /** Per request, ms. Default 30 s. */
  timeoutMs?: number
}

interface GraphCursor {
  v: 1
  /** The page link to (re)read: a delta `nextLink` or `deltaLink`. */
  link: string
  /** Entries of that page already handed out. */
  skip: number
}

interface GraphMessage {
  id: string
  receivedDateTime?: string
  isRead?: boolean
  '@removed'?: unknown
}

const SELECT = 'id,receivedDateTime,isRead'

/**
 * Microsoft 365 over the Graph API — the driver to use when IMAP is off for the
 * tenant. Reads each folder with a `delta` query (only what changed since the
 * last cursor), fetches each message's MIME (`$value`) so `parse()` sees the
 * same bytes IMAP would give, and never changes the mailbox.
 *
 * The cursor is the delta link plus a position in its page, so a run that stops
 * mid-page resumes after the last message handled. An expired delta (HTTP 410)
 * restarts the folder and reports `reset`. Only links on the Graph host are
 * ever followed, so a forged cursor cannot send the token elsewhere.
 */
export function graphDriver(options: GraphDriverOptions): MailboxDriver {
  if (typeof options?.getAccessToken !== 'function') throw new TypeError('graphDriver: `getAccessToken` is required')
  let base = options.baseUrl ?? 'https://graph.microsoft.com/v1.0'
  while (base.endsWith('/')) base = base.slice(0, -1)
  const origin = new URL(base).origin
  const who = options.user === undefined || options.user === 'me' ? 'me' : `users/${encodeURIComponent(options.user)}`
  const doFetch = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 30_000

  async function call(url: string, init: { headers?: Record<string, string> } = {}): Promise<Response> {
    if (new URL(url).origin !== origin) throw new TypeError('graphDriver: refusing a link outside the Graph host')
    const send = async (token: string) =>
      doFetch(url, { headers: { authorization: `Bearer ${token}`, ...init.headers }, signal: AbortSignal.timeout(timeoutMs) })
    let res = await send(await options.getAccessToken())
    if (res.status === 401) {
      await res.body?.cancel()
      res = await send(await options.getAccessToken({ forceRefresh: true }))
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel()
      throw new MailboxAuthRequiredError('graph', { cause: new Error(`Graph HTTP ${res.status}`) })
    }
    return res
  }

  async function json<T>(url: string, headers?: Record<string, string>): Promise<T> {
    const res = await call(url, headers ? { headers } : {})
    if (!res.ok) throw new Error(`graphDriver: Graph HTTP ${res.status} for ${new URL(url).pathname}`)
    return (await res.json()) as T
  }

  /** The MIME of a message, read no further than `max + 1` bytes. */
  async function mime(id: string, max: number): Promise<{ raw?: Uint8Array; size: number }> {
    const res = await call(`${base}/${who}/messages/${encodeURIComponent(id)}/$value`)
    if (res.status === 404) {
      await res.body?.cancel()
      return { size: 0 }
    }
    if (!res.ok || !res.body) throw new Error(`graphDriver: Graph HTTP ${res.status} reading a message`)
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) {
        await reader.cancel()
        return { size }
      }
      chunks.push(value)
    }
    const raw = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      raw.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { raw, size }
  }

  const encode = (c: GraphCursor): string => JSON.stringify(c)
  const decode = (cursor: string): GraphCursor => {
    let c: Partial<GraphCursor>
    try {
      c = JSON.parse(cursor) as Partial<GraphCursor>
    } catch {
      throw new TypeError('graphDriver: the cursor is not one this driver wrote')
    }
    if (c?.v !== 1 || typeof c.link !== 'string' || !Number.isInteger(c.skip) || (c.skip as number) < 0) {
      throw new TypeError('graphDriver: the cursor is not one this driver wrote')
    }
    return c as GraphCursor
  }

  const startLink = (folder: string, since?: Date): string => {
    const params = new URLSearchParams({ $select: SELECT })
    if (since) params.set('$filter', `receivedDateTime ge ${since.toISOString()}`)
    // OData wants spaces as %20; URLSearchParams writes them as '+'.
    return `${base}/${who}/mailFolders/${encodeURIComponent(folder)}/messages/delta?${params.toString().replaceAll('+', '%20')}`
  }

  return {
    name: 'graph',

    async listFolders(): Promise<MailboxFolder[]> {
      const roles = new Map<string, string>()
      for (const [wellKnown, role] of [
        ['inbox', '\\Inbox'],
        ['sentitems', '\\Sent'],
        ['drafts', '\\Drafts'],
        ['junkemail', '\\Junk'],
        ['deleteditems', '\\Trash'],
        ['archive', '\\Archive'],
      ] as const) {
        const res = await call(`${base}/${who}/mailFolders/${wellKnown}?$select=id`)
        if (res.ok) roles.set(((await res.json()) as { id: string }).id, role)
        else await res.body?.cancel()
      }
      const folders: MailboxFolder[] = []
      let link: string | undefined = `${base}/${who}/mailFolders?$top=100&$select=id,displayName`
      while (link) {
        const page: { value: Array<{ id: string; displayName: string }>; '@odata.nextLink'?: string } = await json(link)
        for (const f of page.value) {
          const role = roles.get(f.id)
          folders.push({ path: f.id, name: f.displayName, ...(role ? { specialUse: role } : {}) })
        }
        link = page['@odata.nextLink']
      }
      return folders
    },

    async fetch(input: MailboxFetchInput): Promise<MailboxFetchResult> {
      let position: GraphCursor = input.cursor === undefined ? { v: 1, link: startLink(input.folder, input.since), skip: 0 } : decode(input.cursor)
      let reset = false
      const headers = { prefer: `odata.maxpagesize=${Math.max(1, Math.min(input.limit, 100))}` }
      let res = await call(position.link, { headers })
      if (res.status === 410) {
        // The delta token expired: read the folder again from the start.
        await res.body?.cancel()
        reset = true
        position = { v: 1, link: startLink(input.folder, input.since), skip: 0 }
        res = await call(position.link, { headers })
      }
      if (!res.ok) throw new Error(`graphDriver: Graph HTTP ${res.status} reading folder changes`)
      const page = (await res.json()) as { value: GraphMessage[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string }
      const next = page['@odata.nextLink'] ?? page['@odata.deltaLink']
      if (next === undefined) throw new Error('graphDriver: Graph returned neither a nextLink nor a deltaLink')

      const pending = page.value.slice(position.skip)
      const batch = pending.slice(0, input.limit)
      const entries: MailboxEntry[] = []
      let index = position.skip
      for (const m of batch) {
        index += 1
        // A removal, or a message already gone, carries nothing to deliver.
        if (m['@removed'] !== undefined) continue
        const after = encode(index < page.value.length ? { v: 1, link: position.link, skip: index } : { v: 1, link: next, skip: 0 })
        const { raw, size } = await mime(m.id, input.maxMessageBytes)
        if (size === 0 && raw === undefined) continue
        const base = {
          folder: input.folder,
          uid: 0,
          serverId: m.id,
          id: `${input.folder}/${m.id}`,
          size,
          flags: m.isRead ? ['\\Seen'] : [],
          cursor: after,
          ...(m.receivedDateTime ? { receivedAt: new Date(m.receivedDateTime) } : {}),
        }
        entries.push(raw ? { ...base, status: 'ok', raw } : { ...base, status: 'too-large' })
      }
      const done = position.skip + batch.length >= page.value.length
      const cursor = encode(done ? { v: 1, link: next, skip: 0 } : { v: 1, link: position.link, skip: index })
      // More: the rest of this page, or another page (a nextLink). A deltaLink ends the round.
      const more = !done || page['@odata.nextLink'] !== undefined
      return { entries, cursor, reset, more }
    },

    async close(): Promise<void> {},
  }
}
