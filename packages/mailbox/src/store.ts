/**
 * Where the sync position of each account and folder is kept. Two methods, so a
 * durable store is a table with three columns (account, folder, cursor) or a KV.
 * The cursor is an opaque string of at most a few hundred bytes.
 */
export interface MailboxCursorStore {
  get(account: string, folder: string): Promise<string | undefined>
  set(account: string, folder: string, cursor: string): Promise<void>
}

/** In-process store, for tests and development. A restart forgets every position. */
export class MemoryMailboxCursorStore implements MailboxCursorStore {
  readonly #cursors = new Map<string, string>()

  async get(account: string, folder: string): Promise<string | undefined> {
    return this.#cursors.get(key(account, folder))
  }

  async set(account: string, folder: string, cursor: string): Promise<void> {
    this.#cursors.set(key(account, folder), cursor)
  }
}

const key = (account: string, folder: string): string => JSON.stringify([account, folder])
