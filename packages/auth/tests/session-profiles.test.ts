import { describe, expect, it } from 'vitest'
import { createApp } from '@basaltkit/core'
import { fastifyPlugin, FASTIFY } from '@basaltkit/fastify'
import { Auth, authPlugin, authRoutes, MemoryUserSource, MemoryRefreshTokenStore, UnknownSessionProfileError } from '../src/index.js'
import { fastHasher } from './helpers/adapters.js'

// BK-002 (SmartLand): one Auth, other token lifetimes for the mobile app.
const secret = 'test-secret-value-123456'
const expOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()).exp as number

describe('sessionProfiles (BK-002)', () => {
  async function setup() {
    const refreshTokens = new MemoryRefreshTokenStore()
    const records: { familyId: string; expiresAt: number }[] = []
    const create = refreshTokens.create.bind(refreshTokens)
    refreshTokens.create = async (record) => {
      records.push(record)
      return create(record)
    }
    const auth = new Auth({
      users: new MemoryUserSource(),
      secret,
      hasher: fastHasher,
      loginThrottle: false,
      refreshTokens,
      accessTtl: '15m',
      refreshTtl: '30d',
      sessionProfiles: { mobile: { accessTtl: '2h', refreshTtl: '180d' } },
    })
    await auth.register('a@x.test', 'password123')
    return { auth, records }
  }

  it('a login with a profile gets its lifetimes, and every refresh keeps them', async () => {
    const { auth, records } = await setup()
    const now = Math.floor(Date.now() / 1000)
    const { tokens } = await auth.login('a@x.test', 'password123', undefined, { profile: 'mobile' })
    expect(expOf(tokens.accessToken) - now).toBeGreaterThan(2 * 3600 - 10)
    expect(records[0]!.expiresAt - Date.now()).toBeGreaterThan(179 * 86_400_000)
    expect(records[0]!.familyId).toMatch(/~mobile\.pwd$/)

    const refreshed = await auth.refresh(tokens.refreshToken)
    expect(expOf(refreshed.accessToken) - now).toBeGreaterThan(2 * 3600 - 10)
    expect(records[1]!.expiresAt - Date.now()).toBeGreaterThan(179 * 86_400_000)
  })

  it('without a profile the defaults apply, and amr is still carried', async () => {
    const { auth, records } = await setup()
    const now = Math.floor(Date.now() / 1000)
    const { tokens } = await auth.login('a@x.test', 'password123')
    expect(expOf(tokens.accessToken) - now).toBeLessThanOrEqual(15 * 60 + 5) // `now` is read before the login: a second boundary may fall between
    expect(records[0]!.expiresAt - Date.now()).toBeLessThan(31 * 86_400_000)
    const refreshed = await auth.refresh(tokens.refreshToken)
    expect(JSON.parse(Buffer.from(refreshed.accessToken.split('.')[1]!, 'base64url').toString()).amr).toEqual(['pwd'])
  })

  it('an undeclared profile is refused before any work, a bad name at construction', async () => {
    const { auth } = await setup()
    await expect(auth.login('a@x.test', 'password123', undefined, { profile: 'tv' })).rejects.toBeInstanceOf(UnknownSessionProfileError)
    expect(() => new Auth({ users: new MemoryUserSource(), secret, sessionProfiles: { 'Mobile.App': {} } })).toThrow(TypeError)
    expect(() => new Auth({ users: new MemoryUserSource(), secret, sessionProfiles: { mobile: { refreshTtl: 'forever' as never } } })).toThrow()
  })

  it('over HTTP: authRoutes({ sessionProfile }) picks the profile from the request', async () => {
    const app = await createApp({
      plugins: [
        authPlugin({ users: new MemoryUserSource(), secret, hasher: fastHasher, loginThrottle: false, sessionProfiles: { mobile: { accessTtl: '2h' } } }),
        fastifyPlugin({
          routes: authRoutes({
            rateLimit: false,
            sessionProfile: (request) => (request.headers['x-client-type'] === 'mobile' ? 'mobile' : undefined),
          }),
        }),
      ],
    }).boot()
    const server = app.container.get(FASTIFY)
    await server.inject({ method: 'POST', url: '/auth/register', payload: { email: 'a@x.test', password: 'password123' } })
    const now = Math.floor(Date.now() / 1000)
    const web = await server.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@x.test', password: 'password123' } })
    const mobile = await server.inject({ method: 'POST', url: '/auth/login', headers: { 'x-client-type': 'mobile' }, payload: { email: 'a@x.test', password: 'password123' } })
    expect(expOf(web.json().accessToken) - now).toBeLessThanOrEqual(15 * 60 + 5) // `now` is read before the login: a second boundary may fall between
    expect(expOf(mobile.json().accessToken) - now).toBeGreaterThan(2 * 3600 - 10)
    await app.shutdown()
  })
})
