import type { ImapClient, ImapClientOptions } from '../src/imap.js'

export interface FakeMessage {
  uid: number
  raw: string
  flags?: string[]
  internalDate?: Date
  /** Overrides the reported size (to simulate a big message without a big string). */
  size?: number
}

export interface FakeFolder {
  path: string
  name?: string
  specialUse?: string
  flags?: string[]
  uidValidity: bigint
  messages: FakeMessage[]
}

/** An in-memory IMAP server that records how it is used. */
export class FakeImap {
  folders = new Map<string, FakeFolder>()
  connects: ImapClientOptions[] = []
  openedReadOnly: boolean[] = []
  fetchedSources: number[][] = []
  searches: Array<{ uid?: string | undefined; since?: Date | undefined }> = []
  loggedOut = 0
  /** UIDs that vanish after the search but before the fetch. */
  expungeAfterSearch = new Set<number>()

  constructor(folders: FakeFolder[]) {
    for (const f of folders) this.folders.set(f.path, f)
  }

  folder(path: string): FakeFolder {
    return this.folders.get(path)!
  }

  factory = (options: ImapClientOptions): ImapClient => {
    this.connects.push(options)
    const server = this
    let open: FakeFolder | undefined
    let usable = false
    const client: ImapClient = {
      async connect() {
        usable = true
      },
      async logout() {
        server.loggedOut++
        usable = false
      },
      close() {
        usable = false
      },
      get usable() {
        return usable
      },
      get mailbox() {
        if (!open) return false
        const uidNext = Math.max(0, ...open.messages.map((m) => m.uid)) + 1
        return { uidValidity: open.uidValidity, uidNext }
      },
      async list() {
        return [...server.folders.values()].map((f) => ({
          path: f.path,
          name: f.name ?? f.path.split('/').pop()!,
          ...(f.specialUse ? { specialUse: f.specialUse } : {}),
          flags: new Set(f.flags ?? []),
        }))
      },
      async getMailboxLock(path, opts) {
        const f = server.folders.get(path)
        if (!f) throw new Error(`no folder ${path}`)
        server.openedReadOnly.push(opts?.readOnly === true)
        open = f
        return {
          release() {
            open = undefined
          },
        }
      },
      async search(query) {
        server.searches.push(query)
        const from = Number(query.uid!.split(':')[0])
        const msgs = open!.messages
        const max = Math.max(...msgs.map((m) => m.uid))
        const matches = msgs
          .filter((m) => m.uid >= from || m.uid === max) // `n:*` always includes the newest
          .filter((m) => !query.since || (m.internalDate ?? new Date(0)) >= query.since)
          .map((m) => m.uid)
        for (const uid of server.expungeAfterSearch) {
          open!.messages = open!.messages.filter((m) => m.uid !== uid)
        }
        return matches
      },
      async fetchAll(range, query) {
        if (query.source) server.fetchedSources.push([...range])
        return open!.messages
          .filter((m) => range.includes(m.uid))
          .map((m) => {
            const raw = new TextEncoder().encode(m.raw)
            return {
              uid: m.uid,
              ...(query.size ? { size: m.size ?? raw.byteLength } : {}),
              ...(query.flags ? { flags: new Set(m.flags ?? []) } : {}),
              ...(query.internalDate && m.internalDate ? { internalDate: m.internalDate } : {}),
              ...(query.source ? { source: Buffer.from(raw) } : {}),
            }
          })
      },
    }
    return client
  }
}

export const mail = (subject: string, messageId = `<${subject.replace(/\W/g, '')}@example.com>`): string =>
  [
    'From: Ana <ana@client.example>',
    'To: office@firm.example',
    `Subject: ${subject}`,
    `Message-ID: ${messageId}`,
    'Date: Tue, 08 Dec 2026 10:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    `Body of ${subject}`,
    '',
  ].join('\r\n')
