import { afterEach, describe, expect, it } from 'vitest'
import { createApp, runWithContext } from '@basaltkit/core'
import {
  Auth,
  authPlugin,
  authRoutes,
  discoverOidcConfig,
  MemoryMfaStore,
  totp,
  MemoryUserSource,
  OAUTH,
  OAUTH_SERVICES,
  oauthPlugin,
  oauthRoutes,
  OAuthStateInvalidError,
  oidcProvider,
  PerTenant,
  type OAuthProvider,
} from '../src/index.js'
import { availableAdapters, boot, fastHasher, type Harness } from './helpers/adapters.js'

/** LexFirma E12 · SSO configured per tenant: each firm's own IdP, resolved per request. */
const secret = 'x'.repeat(32)
const BINDING = 'b'.repeat(43)

const provider = (clientId: string): OAuthProvider => ({
  name: 'entra',
  authorizeUrl: 'https://login.example/authorize',
  tokenUrl: 'https://login.example/token',
  clientId,
  clientSecret: 'secret',
  scopes: ['email'],
  async fetchProfile() {
    return { subject: `s-${clientId}`, email: `ana@${clientId}.ao`, emailVerified: true }
  },
})
const tokenFetch = (async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'at' }) })) as unknown as typeof fetch
const as = <T>(tenant: string, fn: () => Promise<T>) => runWithContext({ tenant: { id: tenant } } as never, fn)

async function app(resolved: string[]) {
  const booted = await createApp({
    plugins: [
      authPlugin({ users: new MemoryUserSource(), secret, hasher: fastHasher }),
      oauthPlugin({
        secret,
        fetch: tokenFetch,
        providers: async ({ tenantId }) => {
          resolved.push(tenantId ?? '(apex)')
          return tenantId === undefined ? [] : [provider(`client-${tenantId}`)]
        },
      }),
    ],
  }).boot()
  return booted.container
}

describe('oauthPlugin({ providers: ({ tenantId }) => … })', () => {
  it('builds each tenant its own providers, caches them, and binds the state to the tenant', async () => {
    const resolved: string[] = []
    const container = await app(resolved)
    const services = container.get(OAUTH_SERVICES)
    const acme = await as('acme', () => services.current())
    const globex = await as('globex', () => services.current())
    const url = (o: typeof acme) => new URL(o.authorizeUrl('entra', 'https://app/cb', BINDING))
    expect(url(acme).searchParams.get('client_id')).toBe('client-acme')
    expect(url(globex).searchParams.get('client_id')).toBe('client-globex')
    await as('acme', () => services.current())
    expect(resolved).toEqual(['acme', 'globex']) // cached

    // A login started on acme cannot be finished on globex, even with the same provider name and browser.
    const state = url(acme).searchParams.get('state')!
    await expect(globex.callback('entra', { code: 'c', state, redirectUri: 'https://app/cb', binding: BINDING })).rejects.toBeInstanceOf(
      OAuthStateInvalidError,
    )
    const ok = await acme.callback('entra', { code: 'c', state, redirectUri: 'https://app/cb', binding: BINDING })
    expect(ok.user.email).toBe('ana@client-acme.ao')

    // A rebuilt instance (settings changed) still refuses the consumed state.
    services.invalidate('acme')
    const rebuilt = await as('acme', () => services.current())
    expect(rebuilt).not.toBe(acme)
    await expect(rebuilt.callback('entra', { code: 'c', state, redirectUri: 'https://app/cb', binding: BINDING })).rejects.toBeInstanceOf(
      OAuthStateInvalidError,
    )
    expect(() => container.get(OAUTH)).toThrow(/per tenant/)
  })

  it('PerTenant: LRU bound, failed builds are not cached', async () => {
    let calls = 0
    const cache = new PerTenant(async (id) => {
      calls += 1
      if (id === 'bad' && calls < 3) throw new Error('db down')
      return `svc:${id}`
    }, { max: 2 })
    await expect(cache.for('bad')).rejects.toThrow('db down')
    expect(await cache.for('a')).toBe('svc:a')
    expect(await cache.for('bad')).toBe('svc:bad') // retried, not the cached failure
    await cache.for('c') // evicts 'a'
    const before = calls
    await cache.for('a')
    expect(calls).toBe(before + 1)
  })
})

describe('discoverOidcConfig', () => {
  it('returns a storable config, with extra accepted issuers', async () => {
    const meta = {
      issuer: 'https://login.microsoftonline.com/t1/v2.0',
      authorization_endpoint: 'https://login.microsoftonline.com/t1/oauth2/v2.0/authorize',
      token_endpoint: 'https://login.microsoftonline.com/t1/oauth2/v2.0/token',
      userinfo_endpoint: 'https://graph.microsoft.com/oidc/userinfo',
    }
    const doFetch = (async () => ({ ok: true, status: 200, json: async () => meta })) as unknown as typeof fetch
    const config = await discoverOidcConfig({
      name: 'entra',
      issuer: 'https://login.microsoftonline.com/t1/v2.0',
      issuers: ['https://sts.windows.net/t1/'],
      clientId: 'c',
      clientSecret: 's',
      fetch: doFetch,
    })
    expect(config).toMatchObject({ tokenUrl: meta.token_endpoint, issuer: [meta.issuer, 'https://sts.windows.net/t1/'] })
    const stored = JSON.parse(JSON.stringify(config))
    expect(oidcProvider(stored).authorizeUrl).toBe(meta.authorization_endpoint)
  })
})

let harness: Harness | undefined
afterEach(async () => {
  await harness?.close()
  harness = undefined
})

describe.each(availableAdapters)('per-tenant OAuth routes (%s)', (adapter) => {
  it('serve through the per-tenant service', async () => {
    harness = await boot(
      adapter,
      [
        authPlugin({ users: new MemoryUserSource(), secret, hasher: fastHasher }),
        oauthPlugin({ secret, fetch: tokenFetch, providers: () => [provider('apex')] }),
      ],
      oauthRoutes({ callbackBaseUrl: 'https://app.test' }),
    )
    const start = await harness.call({ method: 'GET', url: '/auth/oauth/entra' })
    expect(start.status).toBe(302)
    const state = new URL(String(start.headers['location'])).searchParams.get('state')!
    const cookie = String([start.headers['set-cookie']].flat()[0]).split(';')[0]!
    const done = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?code=c&state=${encodeURIComponent(state)}`, headers: { cookie } })
    expect(done.status).toBe(200)
    expect(done.body.user.email).toBe('ana@apex.ao')
  })
})

/** LexFirma round 3 · the callback cannot take an MFA code: it redirects with a challenge. */
describe.each(availableAdapters)('OAuth login of an MFA account (%s)', (adapter) => {
  it('redirects to mfaRedirect with the challenge, and POST /auth/login/mfa completes it', async () => {
    const users = new MemoryUserSource()
    const mfa = new MemoryMfaStore()
    const direct = new Auth({ users, mfa, secret, hasher: fastHasher })
    const user = await direct.register('ana@apex.ao', 'password123', { emailVerified: true })
    const { secret: totpSecret } = await direct.enrollMfa(user.id)
    const { recoveryCodes } = await direct.activateMfa(user.id, totp(totpSecret))

    harness = await boot(
      adapter,
      [authPlugin({ users, mfa, secret, hasher: fastHasher }), oauthPlugin({ secret, fetch: tokenFetch, providers: [provider('apex')] })],
      [...authRoutes(), ...oauthRoutes({ callbackBaseUrl: 'https://app.test', mfaRedirect: 'https://app.test/sso/code' })],
    )
    const start = await harness.call({ method: 'GET', url: '/auth/oauth/entra' })
    const state = new URL(String(start.headers['location'])).searchParams.get('state')!
    const cookie = String([start.headers['set-cookie']].flat()[0]).split(';')[0]!
    const done = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?code=c&state=${encodeURIComponent(state)}`, headers: { cookie } })
    expect(done.status).toBe(302)
    const target = new URL(String(done.headers['location']))
    expect(target.origin + target.pathname).toBe('https://app.test/sso/code')
    const challenge = new URLSearchParams(target.hash.slice(1)).get('mfa_challenge')!
    expect(challenge).toBeTruthy()

    const wrong = await harness.call({ method: 'POST', url: '/auth/login/mfa', payload: { challenge, code: '000000' } })
    expect(wrong.status).toBe(401)
    expect(wrong.body.error.code).toBe('AUTH_MFA_INVALID')
    const ok = await harness.call({ method: 'POST', url: '/auth/login/mfa', payload: { challenge, code: recoveryCodes[0] } })
    expect(ok.status).toBe(200)
    expect(ok.body.user.email).toBe('ana@apex.ao')
    expect(ok.body.accessToken).toEqual(expect.any(String))
  })
})
