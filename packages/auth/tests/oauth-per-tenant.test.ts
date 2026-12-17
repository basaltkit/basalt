import { afterEach, describe, expect, it, vi } from 'vitest'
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

/** LexFirma E29 · a provider declared to enforce MFA makes the session two-factor. */
describe.each(availableAdapters)("OAuth login with mfa: 'provider' (%s)", (adapter) => {
  it('an MFA account gets no challenge, and the token carries amr fed + mfa', async () => {
    const users = new MemoryUserSource()
    const mfa = new MemoryMfaStore()
    const direct = new Auth({ users, mfa, secret, hasher: fastHasher })
    const user = await direct.register('ana@apex.ao', 'password123', { emailVerified: true })
    const { secret: totpSecret } = await direct.enrollMfa(user.id)
    await direct.activateMfa(user.id, totp(totpSecret))

    harness = await boot(
      adapter,
      [
        authPlugin({ users, mfa, secret, hasher: fastHasher }),
        oauthPlugin({ secret, fetch: tokenFetch, providers: [{ ...provider('apex'), mfa: 'provider' }] }),
      ],
      [...authRoutes(), ...oauthRoutes({ callbackBaseUrl: 'https://app.test', mfaRedirect: 'https://app.test/sso/code' })],
    )
    const start = await harness.call({ method: 'GET', url: '/auth/oauth/entra' })
    const state = new URL(String(start.headers['location'])).searchParams.get('state')!
    const cookie = String([start.headers['set-cookie']].flat()[0]).split(';')[0]!
    const done = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?code=c&state=${encodeURIComponent(state)}`, headers: { cookie } })
    expect(done.status).toBe(200)
    expect(done.body.user.email).toBe('ana@apex.ao')
    const claims = JSON.parse(Buffer.from(String(done.body.accessToken).split('.')[1]!, 'base64url').toString()) as { amr?: string[] }
    expect(claims.amr).toEqual(['fed', 'mfa'])
  })
})

/** LexFirma E25b · tenants on their own domains, and a login handed over without tokens in a URL. */
describe.each(availableAdapters)('OAuth callback per host, delivery: code (%s)', (adapter) => {
  const domains: Record<string, string> = { 'escritorio-a.ao': 'https://escritorio-a.ao', 'acme.lexfirma.test': 'https://acme.lexfirma.test' }
  const cookiesOf = (res: { headers: Record<string, unknown> }) => [res.headers['set-cookie']].flat().filter(Boolean).map((c) => String(c))
  const value = (cookies: string[], name: string) => cookies.find((c) => c.startsWith(`${name}=`))?.split(';')[0]

  const start = async (host: string) => {
    const started = await harness!.call({ method: 'GET', url: '/auth/oauth/entra', headers: { 'x-forwarded-host': host } })
    return started
  }

  it('builds the redirect_uri from the request host, and refuses a host the function rejects', async () => {
    harness = await boot(
      adapter,
      [authPlugin({ users: new MemoryUserSource(), secret, hasher: fastHasher }), oauthPlugin({ secret, fetch: tokenFetch, providers: [provider('apex')] })],
      oauthRoutes({ callbackBaseUrl: ({ host }) => (host ? domains[host] : undefined) }),
    )
    const own = await start('escritorio-a.ao')
    expect(own.status).toBe(302)
    expect(new URL(String(own.headers['location'])).searchParams.get('redirect_uri')).toBe('https://escritorio-a.ao/auth/oauth/entra/callback')
    const refused = await start('evil.example')
    expect(refused.status).toBe(400)
    expect(refused.body.error.code).toBe('AUTH_CALLBACK_HOST_REFUSED')
  })

  it("delivery: 'code' redirects with a single-use #login_code bound to the browser; POST /auth/login/redeem trades it once", async () => {
    harness = await boot(
      adapter,
      [authPlugin({ users: new MemoryUserSource(), secret, hasher: fastHasher }), oauthPlugin({ secret, fetch: tokenFetch, providers: [provider('apex')] })],
      [
        ...authRoutes(),
        ...oauthRoutes({ callbackBaseUrl: ({ host }) => (host ? domains[host] : undefined), successRedirect: '/sso/done', delivery: 'code', bindingCookie: { secure: false } }),
      ],
    )
    const started = await start('acme.lexfirma.test')
    const state = new URL(String(started.headers['location'])).searchParams.get('state')!
    const oauthCookie = value(cookiesOf(started), 'basalt_oauth')!
    const done = await harness!.call({
      method: 'GET',
      url: `/auth/oauth/entra/callback?code=c&state=${encodeURIComponent(state)}`,
      headers: { cookie: oauthCookie, 'x-forwarded-host': 'acme.lexfirma.test' },
    })
    expect(done.status).toBe(302)
    const target = new URL(String(done.headers['location']))
    // A path target stays on the tenant's own host; no token anywhere in the URL.
    expect(target.origin + target.pathname).toBe('https://acme.lexfirma.test/sso/done')
    expect(target.hash).not.toMatch(/access_token|refresh_token/)
    const code = new URLSearchParams(target.hash.slice(1)).get('login_code')!
    expect(code).toBeTruthy()
    const cookies = cookiesOf(done)
    expect(cookies.some((c) => c.startsWith('basalt_oauth=;'))).toBe(true) // the login's binding, cleared
    const handoff = value(cookies, 'basalt_login')!
    expect(cookies.find((c) => c.startsWith('basalt_login='))).toMatch(/HttpOnly/)

    // Another browser (no binding cookie) cannot redeem it.
    const stolen = await harness!.call({ method: 'POST', url: '/auth/login/redeem', payload: { code } })
    expect(stolen.status).toBe(400)
    expect(stolen.body.error.code).toBe('AUTH_TOKEN_INVALID')
    const ok = await harness!.call({ method: 'POST', url: '/auth/login/redeem', payload: { code }, headers: { cookie: handoff } })
    expect(ok.status).toBe(200)
    expect(ok.body.user.email).toBe('ana@apex.ao')
    expect(ok.body.accessToken).toEqual(expect.any(String))
    // Single use.
    const again = await harness!.call({ method: 'POST', url: '/auth/login/redeem', payload: { code }, headers: { cookie: handoff } })
    expect(again.status).toBe(400)
    // A forged code.
    const forged = await harness!.call({ method: 'POST', url: '/auth/login/redeem', payload: { code: `${code.slice(0, -4)}AAAA` }, headers: { cookie: handoff } })
    expect(forged.status).toBe(400)
  })
})

/** LexFirma E27 + E28 · a provider's ?error= callback, and failures sent back to the app instead of JSON. */
describe.each(availableAdapters)('OAuth callback failures (%s)', (adapter) => {
  const begin = async () => {
    const start = await harness!.call({ method: 'GET', url: '/auth/oauth/entra' })
    const state = new URL(String(start.headers['location'])).searchParams.get('state')!
    const cookie = String([start.headers['set-cookie']].flat()[0]).split(';')[0]!
    return { state, cookie }
  }
  const failing = (async () => ({ ok: false, status: 500, text: async () => 'boom' })) as unknown as typeof fetch
  const routes = (extra: Partial<Parameters<typeof oauthRoutes>[0]> = {}) => oauthRoutes({ callbackBaseUrl: 'https://app.test', ...extra })
  const plugins = (fetchImpl: typeof fetch = tokenFetch) => [
    authPlugin({ users: new MemoryUserSource(), secret, hasher: fastHasher }),
    oauthPlugin({ secret, fetch: fetchImpl, providers: [provider('apex')] }),
  ]

  it('?error=access_denied with a valid state → 401 AUTH_OAUTH_DENIED (the state is spent); a forged or replayed one → state invalid', async () => {
    harness = await boot(adapter, plugins(), routes())
    const { state, cookie } = await begin()
    const url = `/auth/oauth/entra/callback?error=access_denied&error_description=${encodeURIComponent('User <b>cancelled</b>')}&state=${encodeURIComponent(state)}`
    const denied = await harness.call({ method: 'GET', url, headers: { cookie } })
    expect(denied.status).toBe(401)
    expect(denied.body.error.code).toBe('AUTH_OAUTH_DENIED')
    expect(denied.body.error.details).toEqual({ error: 'access_denied' })
    expect(JSON.stringify(denied.body)).not.toContain('cancelled')
    const replay = await harness.call({ method: 'GET', url, headers: { cookie } })
    expect(replay.body.error.code).toBe('AUTH_OAUTH_STATE_INVALID')
    const forged = await harness.call({ method: 'GET', url: '/auth/oauth/entra/callback?error=access_denied&state=x.y', headers: { cookie } })
    expect(forged.body.error.code).toBe('AUTH_OAUTH_STATE_INVALID')
    const other = await begin()
    const noCookie = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?error=access_denied&state=${encodeURIComponent(other.state)}` })
    expect(noCookie.body.error.code).toBe('AUTH_OAUTH_STATE_INVALID')
    const empty = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?state=${encodeURIComponent(other.state)}`, headers: { cookie: other.cookie } })
    expect(empty.status).toBe(400)
    expect(empty.body.error.code).toBe('AUTH_OAUTH_CALLBACK_INVALID')
  })

  it('errorRedirect: a 4xx goes back to the app (path on the callback host, hash routers kept); a 5xx stays JSON', async () => {
    harness = await boot(adapter, plugins(), routes({ errorRedirect: '/sso/erro' }))
    const a = await begin()
    const denied = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?error=access_denied&state=${encodeURIComponent(a.state)}`, headers: { cookie: a.cookie } })
    expect(denied.status).toBe(302)
    expect(denied.headers['location']).toBe('https://app.test/sso/erro#error=AUTH_OAUTH_DENIED&provider_error=access_denied')
    const expired = await harness.call({ method: 'GET', url: '/auth/oauth/entra/callback?code=c&state=x.y', headers: { cookie: a.cookie } })
    expect(expired.headers['location']).toBe('https://app.test/sso/erro#error=AUTH_OAUTH_STATE_INVALID')
    await harness.close()

    harness = await boot(adapter, plugins(), routes({ errorRedirect: '/#/sso' }))
    const b = await begin()
    const hashRouter = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?error=login_required&state=${encodeURIComponent(b.state)}`, headers: { cookie: b.cookie } })
    expect(hashRouter.headers['location']).toBe('https://app.test/#/sso?error=AUTH_OAUTH_DENIED&provider_error=login_required')
    await harness.close()

    harness = await boot(adapter, plugins(failing), routes({ errorRedirect: '/sso/erro' }))
    const c = await begin()
    const upstream = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?code=c&state=${encodeURIComponent(c.state)}`, headers: { cookie: c.cookie } })
    expect(upstream.status).toBe(502)
    expect(upstream.body.error.code).toBe('AUTH_OAUTH_EXCHANGE_FAILED')
  })

  it('onFailure: sees every 4xx in the request context, renames the code for errorRedirect, never sees a 5xx (LexFirma)', async () => {
    const seen: Array<{ code: string; provider: string; tenantId?: string; path: string; className: string }> = []
    const onFailure = (err: { code: string; constructor: { name: string } }, info: { provider: string; tenantId?: string; request: { url: string } }) => {
      seen.push({ code: err.code, provider: info.provider, ...(info.tenantId ? { tenantId: info.tenantId } : {}), path: info.request.url.split('?')[0]!, className: err.constructor.name })
      return err.code === 'AUTH_OAUTH_DENIED' ? 'SSO_CANCELADO' : undefined
    }
    harness = await boot(adapter, plugins(), routes({ errorRedirect: '/#/sso', onFailure }))
    const a = await begin()
    const denied = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?error=access_denied&state=${encodeURIComponent(a.state)}`, headers: { cookie: a.cookie } })
    expect(denied.headers['location']).toBe('https://app.test/#/sso?error=SSO_CANCELADO&provider_error=access_denied')
    const expired = await harness.call({ method: 'GET', url: '/auth/oauth/entra/callback?code=c&state=x.y', headers: { cookie: a.cookie } })
    expect(expired.headers['location']).toBe('https://app.test/#/sso?error=AUTH_OAUTH_STATE_INVALID')
    expect(seen).toEqual([
      { code: 'AUTH_OAUTH_DENIED', provider: 'entra', path: '/auth/oauth/entra/callback', className: 'OAuthDeniedError' },
      { code: 'AUTH_OAUTH_STATE_INVALID', provider: 'entra', path: '/auth/oauth/entra/callback', className: 'OAuthStateInvalidError' },
    ])
    await harness.close()

    // Without errorRedirect the hook still sees it, and the JSON error is unchanged.
    seen.length = 0
    harness = await boot(adapter, plugins(), routes({ onFailure }))
    const b = await begin()
    const json = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?error=access_denied&state=${encodeURIComponent(b.state)}`, headers: { cookie: b.cookie } })
    expect(json.status).toBe(401)
    expect(json.body.error.code).toBe('AUTH_OAUTH_DENIED')
    expect(seen.map((s) => s.code)).toEqual(['AUTH_OAUTH_DENIED'])
    await harness.close()

    // A 5xx never reaches it; a hook returning garbage or throwing is a 500.
    seen.length = 0
    harness = await boot(adapter, plugins(failing), routes({ errorRedirect: '/sso', onFailure }))
    const c = await begin()
    const upstream = await harness.call({ method: 'GET', url: `/auth/oauth/entra/callback?code=c&state=${encodeURIComponent(c.state)}`, headers: { cookie: c.cookie } })
    expect(upstream.status).toBe(502)
    expect(seen).toEqual([])
    await harness.close()

    // A hook that returns garbage or throws is logged; the failure is answered with the package's code.
    const logged: unknown[][] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void logged.push(args))
    try {
      harness = await boot(adapter, plugins(), routes({ errorRedirect: '/sso', onFailure: () => 'not ok!' }))
      const bad = await harness.call({ method: 'GET', url: '/auth/oauth/entra/callback?code=c&state=x.y' })
      expect(bad.status).toBe(302)
      expect(bad.headers['location']).toBe('https://app.test/sso#error=AUTH_OAUTH_STATE_INVALID')
      await harness.close()
      harness = await boot(adapter, plugins(), routes({ errorRedirect: '/sso', onFailure: async () => { throw new Error('trail down') } }))
      const throwing = await harness.call({ method: 'GET', url: '/auth/oauth/entra/callback?code=c&state=x.y' })
      expect(throwing.status).toBe(302)
      expect(throwing.headers['location']).toBe('https://app.test/sso#error=AUTH_OAUTH_STATE_INVALID')
      await harness.close()
      harness = await boot(adapter, plugins(), routes({ onFailure: async () => { throw new Error('trail down') } }))
      const json = await harness.call({ method: 'GET', url: '/auth/oauth/entra/callback?code=c&state=x.y' })
      expect(json.status).toBe(400)
      expect(json.body.error.code).toBe('AUTH_OAUTH_STATE_INVALID')
    } finally {
      spy.mockRestore()
    }
    const lines = logged.map((args) => String(args[0]))
    expect(lines.some((l) => l.includes('onFailure returned "not ok!"') && l.includes('provider=entra') && l.includes('AUTH_OAUTH_STATE_INVALID'))).toBe(true)
    const threw = logged.filter((args) => String(args[0]).includes('onFailure threw'))
    expect(threw).toHaveLength(2)
    expect(String(threw[0]![0])).toContain('provider=entra')
    expect((threw[0]![1] as Error).message).toBe('trail down')
  })
})
