import { describe, expect, it } from 'vitest'
import { MemoryMailboxCursorStore, syncMailbox, type MailboxDriver, type MailboxFetchResult } from '../src/index.js'

const driverOf = (pages: Array<Omit<MailboxFetchResult, 'reset'>>): MailboxDriver & { reads: number } => {
  const d = {
    name: 'fake',
    reads: 0,
    async listFolders() {
      return [{ path: 'INBOX', name: 'INBOX' }]
    },
    async fetch() {
      const page = pages[Math.min(d.reads, pages.length - 1)]!
      d.reads++
      return { ...page, reset: false }
    },
    async close() {},
  }
  return d
}

const raw = new TextEncoder().encode('Subject: x\r\n\r\nx')
const entry = (n: number) => ({ folder: 'INBOX', uid: n, id: `INBOX/${n}`, size: raw.length, flags: [], cursor: `c${n}`, status: 'ok' as const, raw })

describe('empty pages', () => {
  it('keeps going while the cursor moves', async () => {
    const driver = driverOf([
      { entries: [], cursor: 'e1', more: true },
      { entries: [], cursor: 'e2', more: true },
      { entries: [entry(1)], cursor: 'c1', more: false },
    ])
    const r = await syncMailbox({ driver, account: 'a', store: new MemoryMailboxCursorStore(), onMessage: () => {} })
    expect(r.delivered).toBe(1)
    expect(r.more).toBe(false)
  })

  it('stops on a page that does not move, and after maxEmptyPages', async () => {
    const stuck = driverOf([{ entries: [], cursor: 'same', more: true }])
    const store = new MemoryMailboxCursorStore()
    await store.set('a', 'INBOX', 'same')
    const r = await syncMailbox({ driver: stuck, account: 'a', store, onMessage: () => {} })
    expect(r.more).toBe(true)
    expect(stuck.reads).toBe(1)

    let n = 0
    const endless: MailboxDriver = { ...driverOf([]), async fetch() { n++; return { entries: [], cursor: `e${n}`, more: true, reset: false } } }
    const r2 = await syncMailbox({ driver: endless, account: 'b', store, maxEmptyPages: 3, onMessage: () => {} })
    expect(r2.more).toBe(true)
    expect(n).toBe(3)
  })
})
