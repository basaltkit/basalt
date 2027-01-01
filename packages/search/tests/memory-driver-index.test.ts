import { describe, expect, it } from 'vitest'
import { MemorySearchDriver } from '../src/memory.js'
import type { SearchDocument, SearchQuery, SearchResult } from '../src/types.js'
// The driver as it was before the per-tenant index: the oracle for "same results".
import { MemorySearchDriver as BaselineDriver } from '../bench/baseline-memory-driver.js'

type Driver = Pick<MemorySearchDriver, 'register' | 'index' | 'bulk' | 'remove' | 'clear' | 'clearTenant' | 'search'>

function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const POOL = ['a', 'b', 'z', 'A', 'Z', '0', '9', ' ', '-', '.', '\n', 'é', 'É', 'ß', 'İ', 'ı', '\u212A', 'Σ', 'ﬁ', 'Ａ', '日本', '😀', '\uD800', 'in', 'inv', 'invoice', 'INV', 'paid']
const text = (r: () => number, max: number) => Array.from({ length: Math.floor(r() * max) }, () => POOL[Math.floor(r() * POOL.length)]).join('')

/** Only what a caller can observe: ids, scores, documents, order and total. */
const view = (res: SearchResult) => ({ total: res.total, hits: res.hits.map((h) => [h.id, h.score, h.document]) })

/** The operations of the current round, printed when the drivers disagree. */
let log: string[] = []

async function both(a: Driver, b: Driver, op: (d: Driver) => Promise<unknown>, label = op.toString()): Promise<void> {
  log.push(label)
  const [x, y] = await Promise.allSettled([op(a), op(b)])
  const trail = `after:\n${log.join('\n')}`
  expect(x.status, trail).toBe(y.status)
  if (x.status === 'fulfilled' && y.status === 'fulfilled' && x.value && typeof x.value === 'object') {
    expect(view(x.value as SearchResult), trail).toEqual(view(y.value as SearchResult))
  }
}

describe('MemorySearchDriver: same results as the original driver', () => {
  it('agrees on random sequences of every operation (2,000 rounds)', async () => {
    const rounds = Number(process.env.SEARCH_DIFF_ROUNDS ?? 2000)
    for (let round = 0; round < rounds; round++) {
      log = [`round ${round}`]
      const r = rng(round + 1)
      const current = new MemorySearchDriver()
      const baseline = new BaselineDriver() as unknown as Driver
      const registered = r() < 0.5
      if (registered) {
        // Drawn once, outside the operation: both drivers must get the same fields.
        const fields = r() < 0.5 ? ['title', 'body'] : ['body']
        await both(current, baseline, (d) => d.register!({ name: 'i', fields }), `register ${JSON.stringify(fields)}`)
      }
      const tenants = ['t0', 't1', 't2'].slice(0, 1 + Math.floor(r() * 3))
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
      const doc = (): SearchDocument => ({
        id: `d${Math.floor(r() * 12)}`,
        tenantId: pick(tenants),
        title: text(r, 6),
        body: text(r, 30),
        status: pick(['open', 'closed']),
        n: Math.floor(r() * 3),
      })
      for (let step = 0; step < 25; step++) {
        const k = r()
        if (k < 0.3) {
          const d = doc()
          await both(current, baseline, (x) => x.index('i', { ...d }), `index ${JSON.stringify(d)}`)
        } else if (k < 0.4) {
          const ds = Array.from({ length: Math.floor(r() * 6) }, doc)
          await both(current, baseline, (x) => x.bulk('i', ds.map((d) => ({ ...d }))), `bulk ${JSON.stringify(ds)}`)
        } else if (k < 0.47) {
          const [t, id] = [pick(tenants), `d${Math.floor(r() * 12)}`]
          await both(current, baseline, (x) => x.remove('i', t, id), `remove ${t} ${id}`)
        } else if (k < 0.5) {
          const t = pick(tenants)
          await both(current, baseline, (x) => x.clearTenant!('i', t), `clearTenant ${t}`)
        } else if (k < 0.51) {
          await both(current, baseline, (x) => x.clear('i'), 'clear')
        } else if (k < 0.53 && !registered) {
          // A late registration changes the searchable fields of documents already stored.
          await both(current, baseline, (x) => x.register!({ name: 'i', fields: ['title'] }), 'register [title]')
        } else {
          const query: SearchQuery = {
            tenantId: pick([...tenants, 'nobody']),
            q: text(r, 6),
            ...(r() < 0.3 ? { filters: r() < 0.5 ? { status: 'open' } : { n: [0, 2] } } : {}),
            ...(r() < 0.3 ? { offset: Math.floor(r() * 4) } : {}),
            ...(r() < 0.3 ? { limit: Math.floor(r() * 4) } : {}),
          }
          await both(current, baseline, (x) => x.search('i', query), `search ${JSON.stringify(query)}`)
        }
      }
    }
  })

  it('returns the stored document objects, like before', async () => {
    const d = new MemorySearchDriver()
    const stored = { id: 'a', tenantId: 't', title: 'hello' }
    await d.index('i', stored)
    expect((await d.search('i', { tenantId: 't', q: 'hel' })).hits[0]!.document).toBe(stored)
  })

  it('keeps a replaced document in its original position (tie order)', async () => {
    const d = new MemorySearchDriver()
    await d.bulk('i', [
      { id: 'a', tenantId: 't', title: 'x' },
      { id: 'b', tenantId: 't', title: 'x' },
    ])
    await d.index('i', { id: 'a', tenantId: 't', title: 'x' })
    expect((await d.search('i', { tenantId: 't', q: 'x' })).hits.map((h) => h.id)).toEqual(['a', 'b'])
  })
})

describe('MemorySearchDriver: tenant isolation', () => {
  it('never lets a crafted id replace another tenant’s document (the old NUL-joined key collided)', async () => {
    const d = new MemorySearchDriver()
    // Under the old `${tenantId}\0${id}` key these two were the same document.
    await d.index('i', { id: 'c', tenantId: 'a\u0000b', title: 'victim' })
    await d.index('i', { id: 'b\u0000c', tenantId: 'a', title: 'attacker' })
    expect((await d.search('i', { tenantId: 'a\u0000b', q: 'victim' })).total).toBe(1)
    expect((await d.search('i', { tenantId: 'a', q: 'victim' })).total).toBe(0)
    await d.remove('i', 'a', 'b\u0000c')
    expect((await d.search('i', { tenantId: 'a\u0000b', q: '' })).total).toBe(1)
  })

  it('a query touches no other tenant, whatever the query or filters', async () => {
    const d = new MemorySearchDriver()
    await d.bulk('i', [
      { id: '1', tenantId: 'acme', title: 'shared secret', tenantIdCopy: 'acme' },
      { id: '1', tenantId: 'globex', title: 'shared secret', tenantIdCopy: 'globex' },
    ])
    for (const q of ['', 'shared', 'sec', 'secret shared']) {
      const res = await d.search('i', { tenantId: 'acme', q, filters: { tenantIdCopy: ['acme', 'globex'] } })
      expect(res.hits.map((h) => h.document.tenantId)).toEqual(['acme'])
    }
    await d.clearTenant('i', 'acme')
    expect((await d.search('i', { tenantId: 'globex', q: 'shared' })).total).toBe(1)
  })

  it('keeps one vocabulary per tenant: a word only one tenant indexed changes nothing for another', async () => {
    const d = new MemorySearchDriver()
    await d.index('i', { id: '1', tenantId: 'a', title: 'zebra' })
    await d.index('i', { id: '1', tenantId: 'b', title: 'zeal' })
    expect((await d.search('i', { tenantId: 'b', q: 'zebra' })).total).toBe(0)
    expect((await d.search('i', { tenantId: 'b', q: 'ze' })).hits.map((h) => h.score)).toEqual([1])
  })
})

describe('MemorySearchDriver: cached tokens follow the searchable fields', () => {
  it('rebuilds when an index is registered after its documents were searched', async () => {
    const d = new MemorySearchDriver()
    await d.index('i', { id: '1', tenantId: 't', title: 'apple', body: 'banana' })
    expect((await d.search('i', { tenantId: 't', q: 'banana' })).total).toBe(1)
    await d.register({ name: 'i', fields: ['title'] })
    expect((await d.search('i', { tenantId: 't', q: 'banana' })).total).toBe(0)
    expect((await d.search('i', { tenantId: 't', q: 'apple' })).total).toBe(1)
  })

  it('rebuilds when the sample document of an unregistered index changes', async () => {
    const d = new MemorySearchDriver()
    await d.index('i', { id: '1', tenantId: 't', title: 'apple' })
    await d.index('i', { id: '2', tenantId: 't', title: 'apple', note: 'cherry' })
    // The sample is document 1, which has no `note`: `note` is not searched.
    expect((await d.search('i', { tenantId: 't', q: 'cherry' })).total).toBe(0)
    await d.remove('i', 't', '1')
    expect((await d.search('i', { tenantId: 't', q: 'cherry' })).total).toBe(1)
  })

  it('documents are immutable once indexed: an in-place edit needs a re-index (documented)', async () => {
    const d = new MemorySearchDriver()
    const doc = { id: '1', tenantId: 't', title: 'before' }
    await d.index('i', doc)
    expect((await d.search('i', { tenantId: 't', q: 'before' })).total).toBe(1)
    doc.title = 'after'
    expect((await d.search('i', { tenantId: 't', q: 'after' })).total).toBe(0)
    await d.index('i', doc)
    expect((await d.search('i', { tenantId: 't', q: 'after' })).total).toBe(1)
  })

  it('a replaced document is searched by its new text', async () => {
    const d = new MemorySearchDriver()
    await d.index('i', { id: '1', tenantId: 't', title: 'old' })
    expect((await d.search('i', { tenantId: 't', q: 'old' })).total).toBe(1)
    await d.index('i', { id: '1', tenantId: 't', title: 'new' })
    expect((await d.search('i', { tenantId: 't', q: 'old' })).total).toBe(0)
    expect((await d.search('i', { tenantId: 't', q: 'new' })).total).toBe(1)
  })
})

describe('MemorySearchDriver: errors and batches behave as before', () => {
  it('a field whose String() throws fails the search, on every search, as it did', async () => {
    const d = new MemorySearchDriver()
    const bad = { toString: () => { throw new Error('boom') } }
    await d.register({ name: 'i', fields: ['title'] })
    await d.index('i', { id: '1', tenantId: 't', title: bad })
    await expect(d.search('i', { tenantId: 't', q: 'x' })).rejects.toThrow('boom')
    await expect(d.search('i', { tenantId: 't', q: 'x' })).rejects.toThrow('boom')
    // An empty query never tokenized, so it never threw.
    expect((await d.search('i', { tenantId: 't', q: '' })).total).toBe(1)
  })

  it('bulk stays sequential: documents before a failing one are kept (unchanged behaviour)', async () => {
    const current = new MemorySearchDriver()
    const baseline = new BaselineDriver()
    const docs = () => [
      { id: 'ok', tenantId: 't', title: 'kept' },
      { id: Symbol('bad') as unknown as string, tenantId: 't', title: 'never' },
      { id: 'after', tenantId: 't', title: 'kept' },
    ]
    await expect(current.bulk('i', docs())).rejects.toThrow(TypeError)
    await expect(baseline.bulk('i', docs())).rejects.toThrow(TypeError)
    const q = { tenantId: 't', q: 'kept' }
    expect(view(await current.search('i', q))).toEqual(view(await baseline.search('i', q)))
    expect((await current.search('i', q)).total).toBe(1)
  })
})

describe('MemorySearchDriver: memory stays bounded', () => {
  it('compacts a tenant vocabulary that churned through unique words', async () => {
    const d = new MemorySearchDriver()
    await d.register({ name: 'i', fields: ['title'] })
    for (let round = 0; round < 50; round++) {
      // Each round replaces the same 20 documents with 50 brand-new words each.
      const docs = Array.from({ length: 20 }, (_, k) => ({
        id: `d${k}`,
        tenantId: 't',
        title: Array.from({ length: 50 }, (_, w) => `w${round}x${k}x${w}`).join(' '),
      }))
      await d.bulk('i', docs)
      await d.search('i', { tenantId: 't', q: 'w' })
    }
    // 1,000 live words; without compaction the vocabulary would hold 50,000.
    expect(d.approximateIndexBytes('i')).toBeLessThan(200_000)
    expect((await d.search('i', { tenantId: 't', q: 'w49x3x7' })).total).toBe(1)
    expect((await d.search('i', { tenantId: 't', q: 'w0x3x7' })).total).toBe(0)
  })

  it('switches to 32-bit token ids past 65,536 words, and still finds the newest ones', async () => {
    const d = new MemorySearchDriver()
    await d.register({ name: 'i', fields: ['title'] })
    const words = (from: number, n: number) => Array.from({ length: n }, (_, w) => `u${from + w}`).join(' ')
    await d.index('i', { id: 'wide', tenantId: 't', title: words(0, 70_000) })
    await d.index('i', { id: 'late', tenantId: 't', title: 'u69999 zzlate' })
    expect((await d.search('i', { tenantId: 't', q: 'u69999' })).hits.map((h) => [h.id, h.score])).toEqual([
      ['wide', 2],
      ['late', 2],
    ])
    expect((await d.search('i', { tenantId: 't', q: 'zzlate' })).total).toBe(1)
    // Dropping the wide document lets compaction shrink the vocabulary back.
    await d.remove('i', 't', 'wide')
    expect((await d.search('i', { tenantId: 't', q: 'u69999' })).hits.map((h) => h.id)).toEqual(['late'])
    expect(d.approximateIndexBytes('i')).toBeLessThan(10_000)
  })

  it('drops a tenant’s partition when its last document goes', async () => {
    const d = new MemorySearchDriver()
    await d.index('i', { id: '1', tenantId: 't', title: 'x' })
    await d.search('i', { tenantId: 't', q: 'x' })
    await d.remove('i', 't', '1')
    expect(d.approximateIndexBytes('i')).toBe(0)
  })
})
