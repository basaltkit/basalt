import { describe, expect, it } from 'vitest'
import { imapDriver } from '../src/imap.js'
import { defaultFolders, MailboxSyncError, MemoryMailboxCursorStore, syncMailbox, type SyncMailboxOptions } from '../src/index.js'
import { FakeImap, mail } from './fake-imap.js'

function setup(count = 5) {
  const server = new FakeImap([
    {
      path: 'INBOX',
      specialUse: '\\Inbox',
      uidValidity: 1n,
      messages: Array.from({ length: count }, (_, i) => ({ uid: i + 1, raw: mail(`in${i + 1}`) })),
    },
    { path: 'Sent', specialUse: '\\Sent', uidValidity: 1n, messages: [{ uid: 10, raw: mail('reply') }] },
    { path: 'Junk', specialUse: '\\Junk', uidValidity: 1n, messages: [{ uid: 1, raw: mail('spam') }] },
  ])
  const driver = imapDriver({ host: 'h', auth: { user: 'u', pass: 'p' }, client: server.factory })
  const store = new MemoryMailboxCursorStore()
  const seen: string[] = []
  const base = {
    driver,
    store,
    account: 'tenant-1:office',
    onMessage: ({ message }) => {
      seen.push(message.id)
    },
  } satisfies SyncMailboxOptions
  return { server, driver, store, seen, base }
}

describe('syncMailbox', () => {
  it('reads the inbox and the sent folder by default, and nothing twice', async () => {
    const { base, seen } = setup(3)
    const first = await syncMailbox(base)
    expect(seen).toEqual(['INBOX/1/1', 'INBOX/1/2', 'INBOX/1/3', 'Sent/1/10'])
    expect(first).toMatchObject({ delivered: 4, skipped: 0, more: false })
    expect(first.folders.map((f) => f.folder)).toEqual(['INBOX', 'Sent'])

    const again = await syncMailbox(base)
    expect(again.delivered).toBe(0)
    expect(seen).toHaveLength(4)
  })

  it('picks up only new mail on the next run', async () => {
    const { base, seen, server } = setup(2)
    await syncMailbox(base)
    server.folder('INBOX').messages.push({ uid: 3, raw: mail('new') })
    await syncMailbox(base)
    expect(seen.slice(-1)).toEqual(['INBOX/1/3'])
  })

  it('caps a run and continues on the next', async () => {
    const { base, seen } = setup(5)
    const first = await syncMailbox({ ...base, folders: ['INBOX'], batchSize: 2, maxMessagesPerRun: 3 })
    expect(seen).toHaveLength(3)
    expect(first.more).toBe(true)
    const second = await syncMailbox({ ...base, folders: ['INBOX'], batchSize: 2, maxMessagesPerRun: 3 })
    expect(seen).toEqual(['INBOX/1/1', 'INBOX/1/2', 'INBOX/1/3', 'INBOX/1/4', 'INBOX/1/5'])
    expect(second.more).toBe(false)
  })

  it('stops at a failing message and retries it next time', async () => {
    const { base, seen } = setup(3)
    let fail = true
    const options: SyncMailboxOptions = {
      ...base,
      folders: ['INBOX'],
      onMessage: ({ message }) => {
        if (message.uid === 2 && fail) throw new Error('db down')
        seen.push(message.id)
      },
    }
    const error = await syncMailbox(options).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MailboxSyncError)
    expect(error).toMatchObject({ account: 'tenant-1:office', folder: 'INBOX', messageId: 'INBOX/1/2' })
    expect((error as Error).cause).toEqual(new Error('db down'))
    fail = false
    await syncMailbox(options)
    expect(seen).toEqual(['INBOX/1/1', 'INBOX/1/2', 'INBOX/1/3'])
  })

  it('parses on demand with the bounded parser', async () => {
    const { base } = setup(1)
    const subjects: string[] = []
    await syncMailbox({
      ...base,
      folders: ['INBOX'],
      onMessage: async ({ parse }) => {
        const parsed = await parse()
        subjects.push(`${parsed.subject} ${parsed.messageId} ${parsed.from?.address}`)
      },
    })
    expect(subjects).toEqual(['in1 <in1@example.com> ana@client.example'])
  })

  it('hands oversized mail to onSkipped once, and moves past it', async () => {
    const { base, server, seen } = setup(1)
    server.folder('INBOX').messages.push({ uid: 2, raw: mail('huge'), size: 30 * 1024 * 1024 }, { uid: 3, raw: mail('after') })
    const skipped: string[] = []
    const result = await syncMailbox({ ...base, folders: ['INBOX'], onSkipped: (e) => void skipped.push(`${e.account} ${e.id}`) })
    expect(skipped).toEqual(['tenant-1:office INBOX/1/2'])
    expect(seen).toEqual(['INBOX/1/1', 'INBOX/1/3'])
    expect(result).toMatchObject({ delivered: 2, skipped: 1 })
    await syncMailbox({ ...base, folders: ['INBOX'], onSkipped: (e) => void skipped.push(e.id) })
    expect(skipped).toHaveLength(1)
  })

  it('reports a folder reset', async () => {
    const { base, server, seen } = setup(1)
    await syncMailbox({ ...base, folders: ['INBOX'] })
    server.folder('INBOX').uidValidity = 2n
    const result = await syncMailbox({ ...base, folders: ['INBOX'] })
    expect(result.folders[0]).toMatchObject({ reset: true, delivered: 1 })
    expect(seen).toEqual(['INBOX/1/1', 'INBOX/2/1'])
  })

  it('stops between messages when aborted, keeping the position', async () => {
    const { base, seen } = setup(3)
    const controller = new AbortController()
    const options: SyncMailboxOptions = {
      ...base,
      folders: ['INBOX'],
      signal: controller.signal,
      onMessage: ({ message }) => {
        seen.push(message.id)
        if (message.uid === 1) controller.abort()
      },
    }
    const result = await syncMailbox(options)
    expect(seen).toEqual(['INBOX/1/1'])
    expect(result.more).toBe(true)
    await syncMailbox({ ...options, signal: new AbortController().signal })
    expect(seen).toEqual(['INBOX/1/1', 'INBOX/1/2', 'INBOX/1/3'])
  })

  it('keeps cursors per account', async () => {
    const { base, seen } = setup(1)
    await syncMailbox({ ...base, folders: ['INBOX'] })
    await syncMailbox({ ...base, account: 'tenant-2:office', folders: ['INBOX'] })
    expect(seen).toEqual(['INBOX/1/1', 'INBOX/1/1'])
  })

  it('accepts a folder chooser', async () => {
    const { base, seen } = setup(1)
    await syncMailbox({ ...base, folders: (all) => all.filter((f) => f.specialUse === '\\Junk').map((f) => f.path) })
    expect(seen).toEqual(['Junk/1/1'])
  })

  it('validates its numbers', async () => {
    const { base } = setup(1)
    await expect(syncMailbox({ ...base, batchSize: 0 })).rejects.toThrow(/batchSize/)
    await expect(syncMailbox({ ...base, maxMessagesPerRun: 1.5 })).rejects.toThrow(/maxMessagesPerRun/)
  })

  it('stops instead of looping on a driver that says more but returns nothing', async () => {
    const { base } = setup(0)
    const result = await syncMailbox({
      ...base,
      driver: {
        name: 'broken',
        listFolders: async () => [],
        fetch: async () => ({ entries: [], cursor: 'c', reset: false, more: true }),
        close: async () => {},
      },
      folders: ['INBOX'],
    })
    expect(result.more).toBe(true)
  })
})

describe('defaultFolders', () => {
  it('falls back to the INBOX path and leaves sent out when undeclared', () => {
    expect(defaultFolders([{ path: 'Archive', name: 'Archive' }, { path: 'inbox', name: 'inbox' }])).toEqual(['inbox'])
    expect(defaultFolders([])).toEqual([])
  })
})
