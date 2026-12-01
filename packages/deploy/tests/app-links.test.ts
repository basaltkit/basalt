import { describe, expect, it } from 'vitest'
import { appLinks } from '../src/pipeline.js'
import { acmeConfig } from './fake-host.js'

describe('the app\'s links (0.13.5)', () => {
  it('behind a proxy: the app, the API under its prefix, the health check, the tenants pattern', () => {
    expect(appLinks(acmeConfig())).toEqual({
      app: 'https://acme.example.com/',
      api: 'https://acme.example.com/api/',
      health: 'https://acme.example.com/api/health',
      tenants: 'https://*.acme.example.com/',
    })
  })

  it('a whole-host API has no separate API link; no proxy, no public address', () => {
    const apiOnly = acmeConfig({ proxy: { kind: 'apache', webRoot: 'web/dist', apiPrefix: '' }, tenants: 'none', health: { path: '/readyz' } })
    expect(appLinks(apiOnly)).toEqual({ app: 'https://acme.example.com/', health: 'https://acme.example.com/readyz' })
    expect(appLinks(acmeConfig({ proxy: { kind: 'none' } }))).toBeUndefined()
  })
})
