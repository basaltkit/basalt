import { describe, expect, it } from 'vitest'
import { MailboxAuthRequiredError, MemoryMailboxCursorStore, syncMailbox } from '../src/index.js'
import { graphDriver } from '../src/graph.js'

const BASE = 'https://graph.microsoft.com/v1.0'
const mime = (id: string) => `From: a@x.ao\r\nTo: b@firm.ao\r\nSubject: ${id}\r\nMessage-ID: <${id}@x>\r\n\r\nbody ${id}\r\n`

/** A tiny Graph: one inbox, two delta pages, then a delta link; `$value` serves MIME. */
function fakeGraph(options: { messages: string[]; status?: number; afterDelta?: string[] }) {
  const calls: string[] = []
  const seenAuth: string[] = []
  let expired = false
  const fetch = (async (input: string, init?: { headers?: Record<string, string> }) => {
    const url = new URL(input)
    calls.push(url.pathname + url.search)
    seenAuth.push(init?.headers?.['authorization'] ?? '')
    if (options.status) return new Response('{}', { status: options.status })
    const path = url.pathname.replace('/v1.0', '')
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (path === '/me/mailFolders/inbox') return json({ id: 'INBOX-ID' })
    if (path === '/me/mailFolders/sentitems') return json({ id: 'SENT-ID' })
    if (path.startsWith('/me/mailFolders/') && !path.endsWith('/delta') && path.split('/').length === 4) return json({}, 404)
    if (path === '/me/mailFolders') return json({ value: [{ id: 'INBOX-ID', displayName: 'Inbox' }, { id: 'SENT-ID', displayName: 'Sent Items' }, { id: 'X', displayName: 'Clients' }] })
    if (path.endsWith('/messages/delta')) {
      if (url.searchParams.get('$deltatoken') === 'expired' && !expired) {
        expired = true
        return json({}, 410)
      }
      if (url.searchParams.get('$deltatoken') === 'd1') {
        return json({ value: (options.afterDelta ?? []).map((id) => ({ id, isRead: false })), '@odata.deltaLink': `${BASE}/me/mailFolders/INBOX-ID/messages/delta?$deltatoken=d2` })
      }
      const page = url.searchParams.get('$skiptoken') === 'p2' ? 2 : 1
      const ids = page === 1 ? options.messages.slice(0, 2) : options.messages.slice(2)
      return json({
        value: ids.map((id) => (id === 'gone' ? { id, '@removed': { reason: 'deleted' } } : { id, isRead: id === 'm1', receivedDateTime: '2026-12-01T10:00:00Z' })),
        ...(page === 1 ? { '@odata.nextLink': `${BASE}/me/mailFolders/INBOX-ID/messages/delta?$skiptoken=p2` } : { '@odata.deltaLink': `${BASE}/me/mailFolders/INBOX-ID/messages/delta?$deltatoken=d1` }),
      })
    }
    const m = /^\/me\/messages\/([^/]+)\/\$value$/.exec(path)
    if (m) return new Response(mime(decodeURIComponent(m[1]!)), { status: 200 })
    return json({}, 404)
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls, seenAuth }
}

describe('graphDriver', () => {
  it('lists folders with their roles', async () => {
    const g = fakeGraph({ messages: [] })
    const driver = graphDriver({ getAccessToken: async () => 't0k', fetch: g.fetch })
    expect(await driver.listFolders()).toEqual([
      { path: 'INBOX-ID', name: 'Inbox', specialUse: '\\Inbox' },
      { path: 'SENT-ID', name: 'Sent Items', specialUse: '\\Sent' },
      { path: 'X', name: 'Clients' },
    ])
    expect(g.seenAuth.every((a) => a === 'Bearer t0k')).toBe(true)
  })

  it('syncs through delta pages, resumes mid-page, and picks up new mail from the delta link', async () => {
    const g = fakeGraph({ messages: ['m1', 'm2', 'm3', 'gone'], afterDelta: ['m4'] })
    const driver = graphDriver({ getAccessToken: async () => 't', fetch: g.fetch })
    const store = new MemoryMailboxCursorStore()
    const got: string[] = []
    const run = (max?: number) =>
      syncMailbox({ driver, account: 'acme:ana', store, folders: ['INBOX-ID'], ...(max ? { maxMessagesPerRun: max } : {}), onMessage: async ({ message, parse }) => {
        got.push(`${message.serverId}:${(await parse()).subject}:${message.flags.join('')}`)
      } })
    const first = await run(1)
    expect(first.more).toBe(true)
    await run()
    expect(got).toEqual(['m1:m1:\\Seen', 'm2:m2:', 'm3:m3:'])
    await run()
    expect(got.at(-1)).toBe('m4:m4:')
    expect(got).toHaveLength(4)
  })

  it('restarts an expired delta and reports reset; refuses foreign links; maps 401 to reconnect', async () => {
    const g = fakeGraph({ messages: ['m1'] })
    const driver = graphDriver({ getAccessToken: async () => 't', fetch: g.fetch })
    const expired = JSON.stringify({ v: 1, link: `${BASE}/me/mailFolders/INBOX-ID/messages/delta?$deltatoken=expired`, skip: 0 })
    const r = await driver.fetch({ folder: 'INBOX-ID', cursor: expired, limit: 10, maxMessageBytes: 1e6 })
    expect(r.reset).toBe(true)
    expect(r.entries.map((e) => e.serverId)).toEqual(['m1'])

    const evil = JSON.stringify({ v: 1, link: 'https://evil.example/steal', skip: 0 })
    await expect(driver.fetch({ folder: 'INBOX-ID', cursor: evil, limit: 10, maxMessageBytes: 1e6 })).rejects.toThrow(/outside the Graph host/)

    const denied = graphDriver({ getAccessToken: async () => 't', fetch: fakeGraph({ messages: [], status: 401 }).fetch })
    await expect(denied.listFolders()).rejects.toBeInstanceOf(MailboxAuthRequiredError)
  })

  it('reports a message over the limit as too-large without its bytes', async () => {
    const g = fakeGraph({ messages: ['m1'] })
    const driver = graphDriver({ getAccessToken: async () => 't', fetch: g.fetch })
    const r = await driver.fetch({ folder: 'INBOX-ID', limit: 10, maxMessageBytes: 20 })
    expect(r.entries[0]).toMatchObject({ status: 'too-large', serverId: 'm1' })
  })

  it('asks for a fresh token once after a 401, and writes the $filter with %20', async () => {
    const urls: string[] = []
    const auths: string[] = []
    const fetch = (async (input: string, init?: { headers?: Record<string, string> }) => {
      urls.push(input)
      const auth = init?.headers?.['authorization'] ?? ''
      auths.push(auth)
      if (auth !== 'Bearer fresh') return new Response('{}', { status: 401 })
      return new Response(JSON.stringify({ value: [], '@odata.deltaLink': `${BASE}/me/mailFolders/INBOX-ID/messages/delta?$deltatoken=d` }), { status: 200 })
    }) as unknown as typeof globalThis.fetch
    const asked: Array<boolean | undefined> = []
    const driver = graphDriver({
      fetch,
      getAccessToken: async (o) => {
        asked.push(o?.forceRefresh)
        return o?.forceRefresh ? 'fresh' : 'stale'
      },
    })
    const r = await driver.fetch({ folder: 'INBOX-ID', since: new Date('2026-12-01T00:00:00Z'), limit: 10, maxMessageBytes: 1e6 })
    expect(r.entries).toEqual([])
    expect(asked).toEqual([undefined, true])
    expect(auths).toEqual(['Bearer stale', 'Bearer fresh'])
    expect(urls[0]).toContain('%24filter=receivedDateTime%20ge%202026-12-01T00%3A00%3A00.000Z')
    expect(urls[0]).not.toContain('+')

    // Still refused with the fresh token: reconnect.
    const never = graphDriver({ fetch: (async () => new Response('{}', { status: 401 })) as unknown as typeof globalThis.fetch, getAccessToken: async () => 't' })
    await expect(never.listFolders()).rejects.toBeInstanceOf(MailboxAuthRequiredError)
  })
})
