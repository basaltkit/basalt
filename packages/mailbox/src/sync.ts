import { parseInbound, type ParsedInboundMail, type ParseInboundOptions } from '@basaltkit/inbound-mail'
import type { MailboxDriver, MailboxFolder, MailboxMessage, MailboxSkippedMessage } from './contract.js'
import type { MailboxCursorStore } from './store.js'

/** 25 MiB: what the big providers accept on send, so a real mail is never "too large" by default. */
export const DEFAULT_MAX_MESSAGE_BYTES = 25 * 1024 * 1024

export interface MailboxMessageContext {
  account: string
  message: MailboxMessage
  /** Bounded parse of `message.raw` (see `@basaltkit/inbound-mail` `parseInbound`). Call it only if you need it. */
  parse(): Promise<ParsedInboundMail>
}

export interface SyncMailboxOptions {
  driver: MailboxDriver
  /** Key of this mailbox in the cursor store, e.g. the account row id. Put the tenant in it when there are tenants. */
  account: string
  store: MailboxCursorStore
  /**
   * Folders to read. Default: the inbox and the sent folder, found by their
   * declared role (`\Inbox`, `\Sent`) or, for the inbox, the `INBOX` path.
   * A function receives every listed folder and returns the paths to read.
   */
  folders?: readonly string[] | ((folders: MailboxFolder[]) => readonly string[])
  /**
   * Runs once per message, in order. Must be idempotent on `message.id`: the
   * cursor moves only after it resolves, so a crash re-delivers the message.
   * Throwing stops the sync with a `MailboxSyncError`; the next run retries it.
   */
  onMessage(context: MailboxMessageContext): Promise<void> | void
  /** Runs for a message over `maxMessageBytes`, which is then passed over for good. */
  onSkipped?(entry: MailboxSkippedMessage & { account: string }): Promise<void> | void
  /** A first sync reads messages received on or after this day only. Default: the whole folder. */
  since?: Date
  /** Messages fetched per round trip. Default 50. */
  batchSize?: number
  /** Stop after this many entries in one run; the next run continues. Default 500. */
  maxMessagesPerRun?: number
  /** Default 25 MiB. Also the parse limit for `maxRawBytes`. */
  maxMessageBytes?: number
  /** Options for `parse()`: trusted authserv ids, limits. */
  parse?: ParseInboundOptions
  /** Stop between messages when aborted (the cursor is left on the last handled one). */
  signal?: AbortSignal
  /**
   * Empty batches in a row that still report `more` before a folder is left
   * for the next run — a Graph delta round can return empty pages while its
   * cursor moves on. Default 20. A batch whose cursor did not move stops at once.
   */
  maxEmptyPages?: number
}

export interface FolderSyncResult {
  folder: string
  delivered: number
  skipped: number
  /** The folder generation changed and it was read from the start. */
  reset: boolean
  /** Messages were left for the next run. */
  more: boolean
}

export interface SyncMailboxResult {
  account: string
  folders: FolderSyncResult[]
  delivered: number
  skipped: number
  more: boolean
}

/** `onMessage` (or `onSkipped`) threw. The cursor still points before this message. */
export class MailboxSyncError extends Error {
  override readonly name = 'MailboxSyncError'
  constructor(
    readonly account: string,
    readonly folder: string,
    readonly messageId: string,
    options: { cause: unknown },
  ) {
    super(`mailbox sync of "${account}" stopped at ${messageId}`, options)
  }
}

function positiveInt(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`syncMailbox: ${name} must be a positive integer`)
  return value
}

/** The inbox, then the sent folder: what "associate mail with a case" needs. */
export function defaultFolders(folders: MailboxFolder[]): string[] {
  const inbox = folders.find((f) => f.specialUse === '\\Inbox') ?? folders.find((f) => f.path.toUpperCase() === 'INBOX')
  const sent = folders.find((f) => f.specialUse === '\\Sent')
  return [...new Set([inbox?.path, sent?.path].filter((p): p is string => p !== undefined))]
}

async function resolveFolders(options: SyncMailboxOptions): Promise<readonly string[]> {
  if (Array.isArray(options.folders)) return options.folders as readonly string[]
  const listed = await options.driver.listFolders()
  return typeof options.folders === 'function' ? options.folders(listed) : defaultFolders(listed)
}

/**
 * Reads new mail from a mailbox and hands each message to `onMessage`, keeping
 * a cursor per folder so every run continues where the last one stopped.
 *
 * At-least-once: the cursor is saved after each message, so a crash repeats at
 * most the message in flight. Bounded: `batchSize` per round trip and
 * `maxMessagesPerRun` per call, so a first sync of a large mailbox spreads over
 * several runs. Read-only: the mailbox is never changed. Two runs for the same
 * account must not overlap — run it from one scheduled job, with a lock.
 * The driver is left open: close it when you are done.
 */
export async function syncMailbox(options: SyncMailboxOptions): Promise<SyncMailboxResult> {
  const batchSize = positiveInt('batchSize', options.batchSize, 50)
  const maxPerRun = positiveInt('maxMessagesPerRun', options.maxMessagesPerRun, 500)
  const maxMessageBytes = positiveInt('maxMessageBytes', options.maxMessageBytes, DEFAULT_MAX_MESSAGE_BYTES)
  const maxEmptyPages = positiveInt('maxEmptyPages', options.maxEmptyPages, 20)
  const { account, driver, store, signal } = options
  const parseOptions: ParseInboundOptions = { ...options.parse, maxRawBytes: options.parse?.maxRawBytes ?? maxMessageBytes }

  const result: SyncMailboxResult = { account, folders: [], delivered: 0, skipped: 0, more: false }
  let budget = maxPerRun

  for (const folder of await resolveFolders(options)) {
    const folderResult: FolderSyncResult = { folder, delivered: 0, skipped: 0, reset: false, more: false }
    result.folders.push(folderResult)
    let cursor = await store.get(account, folder)
    let emptyPages = 0

    for (;;) {
      if (budget === 0 || signal?.aborted) {
        folderResult.more = true
        break
      }
      const batch = await driver.fetch({
        folder,
        ...(cursor !== undefined ? { cursor } : {}),
        ...(options.since ? { since: options.since } : {}),
        limit: Math.min(batchSize, budget),
        maxMessageBytes,
      })
      if (batch.reset) folderResult.reset = true

      let stopped = false
      for (const entry of batch.entries) {
        if (signal?.aborted) {
          stopped = true
          break
        }
        try {
          if (entry.status === 'ok') {
            await options.onMessage({ account, message: entry, parse: () => parseInbound(entry.raw, parseOptions) })
            folderResult.delivered++
          } else {
            await options.onSkipped?.({ ...entry, account })
            folderResult.skipped++
          }
        } catch (cause) {
          throw new MailboxSyncError(account, folder, entry.id, { cause })
        }
        cursor = entry.cursor
        await store.set(account, folder, cursor)
        budget--
      }
      if (stopped) {
        folderResult.more = true
        break
      }
      const moved = batch.cursor !== cursor
      if (moved) {
        cursor = batch.cursor
        await store.set(account, folder, cursor)
      }
      if (!batch.more) break
      if (batch.entries.length === 0) {
        // An empty page that moved the cursor is progress (Graph delta); one
        // that did not would loop forever, and a long run of them is bounded.
        emptyPages++
        if (!moved || emptyPages >= maxEmptyPages) {
          folderResult.more = true
          break
        }
      } else {
        emptyPages = 0
      }
    }

    result.delivered += folderResult.delivered
    result.skipped += folderResult.skipped
    if (folderResult.more) result.more = true
  }
  return result
}
