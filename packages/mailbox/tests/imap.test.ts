import { describe, expect, it } from 'vitest'
import { imapDriver } from '../src/imap.js'
import { ImapFlow } from 'imapflow'
import type { ImapClient, ImapClientOptions } from '../src/imap.js'
import { FakeImap, mail, type FakeMessage } from './fake-imap.js'

const inbox = (messages: FakeMessage[] = [1, 2, 3].map((uid) => ({ uid, raw: mail(`m${uid}`) }))) => ({
  path: 'INBOX',
  specialUse: '\\Inbox',
  uidValidity: 7n,
  messages,
})
const driverFor = (server: FakeImap, extra: Partial<Parameters<typeof imapDriver>[0]> = {}) =>
  imapDriver({ host: 'imap.example.com', auth: { user: 'u', pass: 'p' }, client: server.factory, ...extra })

// The real client must fit the slice of it the driver relies on.
export const realClientFits = (options: ImapClientOptions): ImapClient => new ImapFlow(options)

describe('imapDriver', () => {
  it('refuses a connection that may send the password in clear', () => {
    expect(() => imapDriver({ host: 'h', secure: false, auth: { user: 'u', pass: 'p' } })).toThrow(/allowInsecure/)
    expect(() => imapDriver({ host: 'h', secure: false, allowInsecure: true, auth: { user: 'u', pass: 'p' } })).not.toThrow()
  })

  it('connects over TLS on 993 with logging off by default, once', async () => {
    const server = new FakeImap([inbox()])
    const driver = driverFor(server)
    await driver.listFolders()
    await driver.fetch({ folder: 'INBOX', limit: 10, maxMessageBytes: 1e6 })
    expect(server.connects).toHaveLength(1)
    expect(server.connects[0]).toMatchObject({ host: 'imap.example.com', port: 993, secure: true, logger: false })
    await driver.close()
    expect(server.loggedOut).toBe(1)
  })

  it('resolves an OAuth2 token on every connect', async () => {
    const server = new FakeImap([inbox()])
    let n = 0
    const driver = driverFor(server, { auth: { user: 'u', accessToken: async () => `token-${++n}` } })
    await driver.listFolders()
    await driver.close()
    await driver.listFolders()
    expect(server.connects.map((c) => c.auth)).toEqual([
      { user: 'u', accessToken: 'token-1' },
      { user: 'u', accessToken: 'token-2' },
    ])
  })

  it('lists selectable folders with their role', async () => {
    const server = new FakeImap([
      inbox(),
      { path: '[Gmail]', flags: ['\\Noselect'], uidValidity: 1n, messages: [] },
      { path: '[Gmail]/Sent Mail', specialUse: '\\Sent', uidValidity: 1n, messages: [] },
    ])
    expect(await driverFor(server).listFolders()).toEqual([
      { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
      { path: '[Gmail]/Sent Mail', name: 'Sent Mail', specialUse: '\\Sent' },
    ])
  })

  it('reads in UID order, read-only, in batches that resume from the cursor', async () => {
    const server = new FakeImap([inbox()])
    const driver = driverFor(server)
    const first = await driver.fetch({ folder: 'INBOX', limit: 2, maxMessageBytes: 1e6 })
    expect(first.entries.map((e) => e.uid)).toEqual([1, 2])
    expect(first.more).toBe(true)
    expect(first.reset).toBe(false)
    expect(first.entries[0]).toMatchObject({ status: 'ok', id: 'INBOX/7/1', folder: 'INBOX' })
    expect(new TextDecoder().decode((first.entries[0] as { raw: Uint8Array }).raw)).toContain('Subject: m1')

    const second = await driver.fetch({ folder: 'INBOX', cursor: first.cursor, limit: 2, maxMessageBytes: 1e6 })
    expect(second.entries.map((e) => e.uid)).toEqual([3])
    expect(second.more).toBe(false)

    // Nothing new: `4:*` still matches UID 3 on a real server; it must not come back.
    const third = await driver.fetch({ folder: 'INBOX', cursor: second.cursor, limit: 2, maxMessageBytes: 1e6 })
    expect(third.entries).toEqual([])
    expect(third.cursor).toBe(second.cursor)
    expect(server.openedReadOnly.every(Boolean)).toBe(true)
  })

  it('reports a message over the limit without downloading it', async () => {
    const server = new FakeImap([inbox([{ uid: 1, raw: mail('a') }, { uid: 2, raw: mail('big'), size: 50_000_000 }])])
    const result = await driverFor(server).fetch({ folder: 'INBOX', limit: 10, maxMessageBytes: 1_000_000 })
    expect(result.entries.map((e) => [e.uid, e.status])).toEqual([[1, 'ok'], [2, 'too-large']])
    expect(server.fetchedSources).toEqual([[1]])
  })

  it('reads the folder from the start when UIDVALIDITY changes', async () => {
    const server = new FakeImap([inbox()])
    const driver = driverFor(server)
    const done = await driver.fetch({ folder: 'INBOX', limit: 10, maxMessageBytes: 1e6 })
    server.folder('INBOX').uidValidity = 8n
    server.folder('INBOX').messages = [{ uid: 1, raw: mail('renumbered') }]
    const after = await driver.fetch({ folder: 'INBOX', cursor: done.cursor, limit: 10, maxMessageBytes: 1e6 })
    expect(after.reset).toBe(true)
    expect(after.entries.map((e) => e.id)).toEqual(['INBOX/8/1'])
  })

  it('applies since to a first sync only', async () => {
    const old = new Date('2026-01-01T00:00:00Z')
    const recent = new Date('2026-12-01T12:00:00Z')
    const server = new FakeImap([
      inbox([
        { uid: 1, raw: mail('old'), internalDate: old },
        { uid: 2, raw: mail('recent'), internalDate: recent },
      ]),
    ])
    const driver = driverFor(server)
    const since = new Date('2026-12-01T18:30:00Z')
    const first = await driver.fetch({ folder: 'INBOX', since, limit: 10, maxMessageBytes: 1e6 })
    expect(first.entries.map((e) => e.uid)).toEqual([2])
    expect(server.searches[0]!.since!.toISOString()).toBe('2026-12-01T00:00:00.000Z')
    expect(first.entries[0]!.receivedAt).toEqual(recent)
    await driver.fetch({ folder: 'INBOX', cursor: first.cursor, since, limit: 10, maxMessageBytes: 1e6 })
    expect(server.searches[1]).toEqual({ uid: '3:*' })
  })

  it('skips a message expunged between the search and the fetch', async () => {
    const server = new FakeImap([inbox()])
    server.expungeAfterSearch.add(2)
    const result = await driverFor(server).fetch({ folder: 'INBOX', limit: 10, maxMessageBytes: 1e6 })
    expect(result.entries.map((e) => e.uid)).toEqual([1, 3])
  })

  it('rejects a cursor it did not write', async () => {
    const driver = driverFor(new FakeImap([inbox()]))
    for (const cursor of ['nope', '{"v":2}', '{"v":1,"uidValidity":"x","uid":1}', '{"v":1,"uidValidity":"1","uid":-1}']) {
      await expect(driver.fetch({ folder: 'INBOX', cursor, limit: 1, maxMessageBytes: 1 })).rejects.toThrow(/cursor/)
    }
  })

  it('explains the missing peer dependency', async () => {
    const driver = imapDriver({
      host: 'h',
      auth: { user: 'u', pass: 'p' },
      client: async () => {
        throw new Error('imapDriver needs the "imapflow" package: pnpm add imapflow')
      },
    })
    await expect(driver.listFolders()).rejects.toThrow(/imapflow/)
  })
})
