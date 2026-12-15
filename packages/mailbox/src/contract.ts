/** A folder of a mailbox, as the server lists it. */
export interface MailboxFolder {
  /** Full path, the key to sync it by (e.g. `INBOX`, `[Gmail]/Sent Mail`). */
  path: string
  /** Last segment of the path, for display. */
  name: string
  /** RFC 6154 role when the server declares one: `\Inbox`, `\Sent`, `\Drafts`, `\Junk`, `\Trash`, `\Archive`, `\All`. */
  specialUse?: string
}

interface MailboxEntryBase {
  /** Folder the message was read from. */
  folder: string
  /** Server id of the message within the folder generation (IMAP UID); `0` for a server without numeric ids (Microsoft Graph — see {@link serverId}). */
  uid: number
  /** The server's own id for the message: the IMAP UID as text, the Graph message id. */
  serverId?: string
  /**
   * Stable key for this copy of the message: folder, folder generation and UID.
   * Use it to make the handler idempotent. After a folder reset the same mail
   * gets a new id: dedupe across resets on the parsed `messageId` instead.
   */
  id: string
  /** Size in bytes the server reports. */
  size: number
  /** IMAP-style flags (`\Seen`, `\Answered`…); other servers map theirs (Graph `isRead` → `\Seen`). Never changed by this package. */
  flags: string[]
  /** When the server received the message. */
  receivedAt?: Date
  /** Cursor that resumes after this entry. Opaque: store it, never parse it. */
  cursor: string
}

/** A message that was fetched: its exact bytes. */
export interface MailboxMessage extends MailboxEntryBase {
  status: 'ok'
  raw: Uint8Array
}

/** A message that was not fetched because it is over `maxMessageBytes`. */
export interface MailboxSkippedMessage extends MailboxEntryBase {
  status: 'too-large'
}

export type MailboxEntry = MailboxMessage | MailboxSkippedMessage

export interface MailboxFetchInput {
  folder: string
  /** The cursor of the last entry handled, or none to start the folder. */
  cursor?: string
  /** On a first sync (no cursor, or after a reset), only messages received on or after this day. */
  since?: Date
  /** At most this many entries. */
  limit: number
  /** Bigger messages come back as `too-large`, without their bytes. */
  maxMessageBytes: number
}

export interface MailboxFetchResult {
  /** In server order, oldest first. */
  entries: MailboxEntry[]
  /**
   * The cursor after the whole batch. Equal to the last entry's cursor when
   * there are entries; when there are none it may still differ from the input
   * (it records the folder generation).
   */
  cursor: string
  /** The folder generation changed (IMAP UIDVALIDITY): the old cursor no longer applied and the folder was read from the start. */
  reset: boolean
  /** More entries are waiting after this batch. */
  more: boolean
}

/**
 * A mailbox the app reads from. Append-only: it reports messages that arrived
 * after the cursor, in order, and never changes the mailbox (no flags, no moves,
 * no deletes). `@basaltkit/mailbox/imap` is the IMAP implementation.
 */
export interface MailboxDriver {
  readonly name: string
  listFolders(): Promise<MailboxFolder[]>
  fetch(input: MailboxFetchInput): Promise<MailboxFetchResult>
  close(): Promise<void>
}

/**
 * The mailbox refused the credentials — a revoked OAuth consent, an expired
 * refresh token, a changed password. Retrying will not help: show the user a
 * "reconnect" prompt. Drivers throw it; `syncMailbox` lets it through as is.
 */
export class MailboxAuthRequiredError extends Error {
  override readonly name = 'MailboxAuthRequiredError'
  readonly code = 'MAILBOX_AUTH_REQUIRED'
  constructor(
    readonly driver: string,
    options?: { cause?: unknown },
  ) {
    super(`the ${driver} mailbox refused the credentials: reconnect the account`, options)
  }
}
