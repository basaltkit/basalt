import { describe, expect, it } from 'vitest'
import { teamRoutes } from '../src/index.js'

describe('teamRoutes({ meta }) (LexFirma B2)', () => {
  it('adds the app meta as defaults', () => {
    const routes = teamRoutes({ meta: { tenant: true, rateLimit: { limit: 5, windowMs: 1000 } } })
    expect(routes.length).toBeGreaterThan(0)
    expect(routes.every((r) => r.meta?.['tenant'] === true)).toBe(true)
  })
})
