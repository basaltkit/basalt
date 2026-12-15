import { describe, expect, it } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import { Auth, discoverOidcEndpoints, MemoryUserSource, MfaRequiredError, OAuth, oidcProvider, PerTenant, totp } from '../src/index.js'
import { fastHasher } from './helpers/adapters.js'

/** LexFirma round 4 · per-provider MFA, endpoints-only discovery, a richer per-tenant cache key. */
describe('OAuthProvider.mfa', () => {
  it('a provider whose IdP enforces MFA skips the code; the service default still applies to the others', async () => {
    const auth = new Auth({ users: new MemoryUserSource(), secret: 'x'.repeat(32), hasher: fastHasher, loginThrottle: false })
    const user = await auth.register('ana@firm.ao', 'password123', { emailVerified: true })
    const { secret } = await auth.enrollMfa(user.id)
    await auth.activateMfa(user.id, totp(secret))
    const provider = (name: string, mfa?: 'skip') =>
      oidcProvider({
        name,
        authorizeUrl: 'https://idp.test/a',
        tokenUrl: 'https://idp.test/t',
        userInfoUrl: 'https://idp.test/u',
        clientId: 'c',
        clientSecret: 's',
        allowedEmailDomains: ['firm.ao'],
        scopes: ['email'], // no openid: no id_token to forge in this test
        ...(mfa ? { mfa } : {}),
      })
    const doFetch = (async (url: string) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ access_token: 'at' }),
      json: async () => (String(url).endsWith('/u') ? { sub: 's-1', email: 'ana@firm.ao', email_verified: true } : { access_token: 'at' }),
    })) as unknown as typeof fetch
    const oauth = new OAuth(auth, [provider('strict'), provider('enforced', 'skip')], { secret: 'y'.repeat(32), fetch: doFetch })
    const login = async (name: string) => {
      const { url, binding } = oauth.authorize(name, 'https://app.test/cb')
      const state = new URL(url).searchParams.get('state')!
      return oauth.callback(name, { code: 'c', state, redirectUri: 'https://app.test/cb', binding })
    }
    await expect(login('strict')).rejects.toBeInstanceOf(MfaRequiredError)
    expect((await login('enforced')).user.email).toBe('ana@firm.ao')
  })
})

describe('discoverOidcEndpoints', () => {
  it('checks an issuer without client credentials', async () => {
    const meta = {
      issuer: 'https://acme.okta.com',
      authorization_endpoint: 'https://acme.okta.com/oauth2/v1/authorize',
      token_endpoint: 'https://acme.okta.com/oauth2/v1/token',
      userinfo_endpoint: 'https://acme.okta.com/oauth2/v1/userinfo',
    }
    const doFetch = (async () => ({ ok: true, status: 200, json: async () => meta })) as unknown as typeof fetch
    expect(await discoverOidcEndpoints({ issuer: 'https://acme.okta.com/', fetch: doFetch })).toEqual({
      authorizeUrl: meta.authorization_endpoint,
      tokenUrl: meta.token_endpoint,
      userInfoUrl: meta.userinfo_endpoint,
      issuer: meta.issuer,
    })
  })
})

describe('PerTenant({ key })', () => {
  it('builds per tenant and host, and invalidate(tenant) drops every host', async () => {
    let host = 'acme.app.test'
    const built: string[] = []
    const cache = new PerTenant(
      async (tenantId) => {
        built.push(`${tenantId}@${host}`)
        return `${tenantId}@${host}`
      },
      { key: () => host },
    )
    const inTenant = <T>(fn: () => Promise<T>) => runWithContext({ tenant: { id: 'acme' } } as never, fn)
    expect(await inTenant(() => cache.current())).toBe('acme@acme.app.test')
    host = 'sso.acme.ao'
    expect(await inTenant(() => cache.current())).toBe('acme@sso.acme.ao')
    expect(await inTenant(() => cache.current())).toBe('acme@sso.acme.ao')
    expect(built).toHaveLength(2)
    cache.invalidate('acme')
    await inTenant(() => cache.current())
    expect(built).toHaveLength(3)
  })
})
