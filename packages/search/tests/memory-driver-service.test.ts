import { describe, expect, it } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import { Search } from '../src/search.js'
import { MemorySearchDriver } from '../src/memory.js'

/**
 * The optimised MemorySearchDriver seen through the public `Search` service,
 * as applications use it: tenant from the request context, re-indexing to
 * update, removal, `authorize`, and what a caller holding a returned document
 * can and cannot do.
 */
const INDEX = { name: 'notes', fields: ['title', 'body'], filterable: ['status'] }
const inTenant = <T>(id: string, fn: () => Promise<T>) => runWithContext({ tenant: { id } } as never, fn)

async function service() {
  const search = new Search({ driver: new MemorySearchDriver(), indexes: [INDEX] }, () => true)
  await inTenant('acme', () =>
    search.bulk('notes', [
      { id: 'n1', title: 'Quarterly invoice', body: 'paid in full', status: 'open' },
      { id: 'n2', title: 'Invoice reminder', body: 'second notice', status: 'closed' },
    ] as never),
  )
  await inTenant('globex', () => search.index('notes', { id: 'n1', title: 'Globex invoice', body: 'secret terms', status: 'open' } as never))
  return search
}

describe('MemorySearchDriver through Search', () => {
  it('scopes every read to the context tenant, even for the same document id', async () => {
    const search = await service()
    const acme = await inTenant('acme', () => search.search('notes', 'invoice'))
    expect(acme.hits.map((h) => [h.id, h.document['tenantId']])).toEqual([
      ['n1', 'acme'],
      ['n2', 'acme'],
    ])
    const globex = await inTenant('globex', () => search.search('notes', 'secret'))
    expect(globex.hits.map((h) => h.document['title'])).toEqual(['Globex invoice'])
    expect((await inTenant('acme', () => search.search('notes', 'secret'))).total).toBe(0)
  })

  it('updates a document by re-indexing it, and only in its own tenant', async () => {
    const search = await service()
    await inTenant('acme', () => search.index('notes', { id: 'n1', title: 'Credit note', body: 'refund', status: 'open' } as never))
    expect((await inTenant('acme', () => search.search('notes', 'quarterly'))).total).toBe(0)
    expect((await inTenant('acme', () => search.search('notes', 'refund'))).hits.map((h) => h.id)).toEqual(['n1'])
    // Globex's n1 is untouched.
    expect((await inTenant('globex', () => search.search('notes', 'globex'))).total).toBe(1)
  })

  it('removes a document from its own tenant only', async () => {
    const search = await service()
    await inTenant('acme', () => search.remove('notes', 'n1'))
    expect((await inTenant('acme', () => search.search('notes', 'invoice'))).hits.map((h) => h.id)).toEqual(['n2'])
    expect((await inTenant('globex', () => search.search('notes', 'invoice'))).hits.map((h) => h.id)).toEqual(['n1'])
  })

  it('applies filters and the authorize hook on top of the tenant scope', async () => {
    const search = await service()
    const filtered = await inTenant('acme', () => search.search('notes', 'invoice', { filters: { status: 'closed' } }))
    expect(filtered.hits.map((h) => h.id)).toEqual(['n2'])
    const authorized = await inTenant('acme', () =>
      search.search('notes', 'invoice', { authorize: async (hits) => hits.filter((h) => h.id !== 'n1') }),
    )
    expect(authorized.hits.map((h) => h.id)).toEqual(['n2'])
  })

  it('stores its own copy: mutating the input after indexing changes nothing', async () => {
    const search = new Search({ driver: new MemorySearchDriver(), indexes: [INDEX] })
    const input = { id: 'x', tenantId: 't', title: 'original', body: '', status: 'open' }
    await search.index('notes', input)
    input.title = 'changed'
    expect((await search.search('notes', 'original', { tenantId: 't' })).total).toBe(1)
    expect((await search.search('notes', 'changed', { tenantId: 't' })).total).toBe(0)
  })

  it('a returned hit.document is treated as immutable: editing it is not a re-index (documented change)', async () => {
    const search = new Search({ driver: new MemorySearchDriver(), indexes: [INDEX] })
    await search.index('notes', { id: 'x', tenantId: 't', title: 'original', body: '', status: 'open' })
    const [hit] = (await search.search('notes', 'original', { tenantId: 't' })).hits
    ;(hit!.document as Record<string, unknown>)['title'] = 'edited'
    // Before this release the edit would have been searchable; now the tokens
    // come from the indexed text until the document is indexed again.
    expect((await search.search('notes', 'edited', { tenantId: 't' })).total).toBe(0)
    await search.index('notes', { id: 'x', tenantId: 't', title: 'edited', body: '', status: 'open' })
    expect((await search.search('notes', 'edited', { tenantId: 't' })).total).toBe(1)
  })

  it('concurrent writes and reads across tenants stay consistent', async () => {
    const search = new Search({ driver: new MemorySearchDriver(), indexes: [INDEX] })
    await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        search.index('notes', { id: `d${i % 20}`, tenantId: `t${i % 4}`, title: `word${i}`, body: 'common', status: 'open' }),
      ),
    )
    const totals = await Promise.all([0, 1, 2, 3].map((t) => search.search('notes', 'common', { tenantId: `t${t}`, limit: 100 })))
    // 20 ids, i%20 and i%4 aligned: each tenant holds the 5 ids ≡ t (mod 4), last write wins.
    expect(totals.map((r) => r.total)).toEqual([5, 5, 5, 5])
    for (const [t, r] of totals.entries()) {
      for (const hit of r.hits) expect(hit.document['tenantId']).toBe(`t${t}`)
    }
  })
})
