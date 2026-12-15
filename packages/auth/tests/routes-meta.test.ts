import { describe, expect, it } from 'vitest'
import { apiKeyRoutes, authRoutes, mfaRoutes } from '../src/index.js'

// LexFirma B2: package routes take the app's meta as defaults.
describe('auth route factories take meta', () => {
  it('authRoutes({ meta }) adds tenant: false to every route without touching their own keys', () => {
    for (const r of authRoutes({ meta: { tenant: false } })) {
      expect(r.meta?.['tenant']).toBe(false)
    }
    // Every auth route declares `account: true`; an app default cannot strip it.
    expect(authRoutes({ meta: { account: false } }).every((r) => r.meta?.['account'] === true)).toBe(true)
  })

  it('mfaRoutes and apiKeyRoutes take it too', () => {
    expect(mfaRoutes({ meta: { tenant: false } }).every((r) => r.meta?.['tenant'] === false)).toBe(true)
    expect(apiKeyRoutes({ meta: (r) => (r.method === 'GET' ? { tag: 'keys' } : undefined) }).some((r) => r.meta?.['tag'] === 'keys')).toBe(true)
  })

  it('without meta the routes are unchanged', () => {
    expect(mfaRoutes().map((r) => r.meta)).toEqual(mfaRoutes({}).map((r) => r.meta))
  })
})
