import { describe, expect, it } from 'vitest'
import { headerResolver, MemoryTenantSource, routeResolver, Tenancy } from '../src/index.js'

// BK-006 (SmartLand): tenant ids are lowercase by grammar, so `X-Tenant-ID: ACME`
// used to resolve to no tenant at all.
describe('resolved ids are folded to the grammar (BK-006)', () => {
  it('a header or route id in another case names the lowercase tenant', async () => {
    const src = new MemoryTenantSource().add({ id: 'acme' })
    const byHeader = new Tenancy(src, [headerResolver()])
    expect((await byHeader.resolve({ headers: { 'x-tenant-id': 'ACME' } }))?.id).toBe('acme')
    const byRoute = new Tenancy(src, [routeResolver()])
    expect((await byRoute.resolve({ params: { tenant: 'Acme' } }))?.id).toBe('acme')
  })

  it('folding never rescues an id outside the grammar', async () => {
    const seen: string[] = []
    const src = new MemoryTenantSource().add({ id: 'acme' })
    const t = new Tenancy({ find: async (id) => { seen.push(id); return src.find(id) } }, [headerResolver()])
    expect(await t.resolve({ headers: { 'x-tenant-id': 'ACME:x' } })).toBeNull()
    expect(await t.resolve({ headers: { 'x-tenant-id': '../ACME' } })).toBeNull()
    expect(seen).toEqual([])
  })

  it('a custom grammar that admits mixed case keeps the id exact', async () => {
    const src = new MemoryTenantSource({ validateTenantId: () => true }).add({ id: 'Legacy' })
    const t = new Tenancy(src, [headerResolver()], undefined, undefined, 'inline', undefined, undefined, (id) => /^[A-Za-z]+$/.test(id))
    expect((await t.resolve({ headers: { 'x-tenant-id': 'Legacy' } }))?.id).toBe('Legacy')
    expect(await t.resolve({ headers: { 'x-tenant-id': 'LEGACY' } })).toBeNull()
  })
})
