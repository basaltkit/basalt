import { describe, expect, it } from 'vitest'
import { route, withRouteMeta } from '../src/index.js'

const handler = () => ({})
const routes = [
  route({ method: 'POST', url: '/auth/login', meta: { auth: false }, handler }),
  route({ method: 'GET', url: '/auth/tenant-thing', meta: { auth: true, tenant: true }, handler }),
  route({ method: 'GET', url: '/auth/me', handler }),
]

// LexFirma B2: an app placing a package's routes must not strip what the package declared.
describe('withRouteMeta', () => {
  it('fills keys a route left open and keeps the ones it declared', () => {
    const out = withRouteMeta(routes, { tenant: false, auth: 'ignored' })
    expect(out.map((r) => r.meta)).toEqual([
      { tenant: false, auth: false },
      { tenant: true, auth: true },
      { tenant: false, auth: 'ignored' },
    ])
  })

  it('override: true replaces declared keys', () => {
    expect(withRouteMeta(routes, { tenant: false }, { override: true })[1]!.meta).toEqual({ auth: true, tenant: false })
  })

  it('a function decides per route; undefined leaves the route as it is', () => {
    const out = withRouteMeta(routes, (r) => (r.url === '/auth/me' ? { tenant: false } : undefined))
    expect(out[0]).toBe(routes[0])
    expect(out[2]!.meta).toEqual({ tenant: false })
  })

  it('does not mutate the input', () => {
    withRouteMeta(routes, { tenant: false })
    expect(routes[2]!.meta).toBeUndefined()
  })
})
