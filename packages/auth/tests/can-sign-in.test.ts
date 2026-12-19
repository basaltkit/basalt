import { describe, expect, it } from 'vitest'
import { createApp, ctx } from '@basaltkit/core'
import { FASTIFY, fastifyPlugin, route } from '@basaltkit/fastify'
import {
  AccountDisabledError,
  Auth,
  authPlugin,
  authRoutes,
  InvalidCredentialsError,
  MemoryUserSource,
} from '../src/index.js'
import { fastHasher } from './helpers/adapters.js'

/**
 * BK-U13 · A deactivated account must be refused everywhere: at login, on
 * refresh, for sessions and for access tokens already in circulation.
 */
const secret = 'x'.repeat(32)

describe('Auth({ canSignIn })', () => {
  const setup = () => {
    const disabled = new Set<string>()
    const auth = new Auth({
      users: new MemoryUserSource(),
      secret,
      hasher: fastHasher,
      loginThrottle: false,
      canSignIn: (user) => !disabled.has(user.id),
    })
    return { auth, disabled }
  }

  it('refuses login only after the password checks out', async () => {
    const { auth, disabled } = setup()
    const user = await auth.register('a@x.test', 'password123')
    disabled.add(user.id)
    // wrong password: the usual answer, nothing about the account state
    await expect(auth.login('a@x.test', 'wrong-password')).rejects.toBeInstanceOf(InvalidCredentialsError)
    await expect(auth.login('a@x.test', 'password123')).rejects.toMatchObject({ status: 403, code: 'AUTH_ACCOUNT_DISABLED' })
  })

  it('kills refresh tokens, sessions and new sessions of a disabled account', async () => {
    const { auth, disabled } = setup()
    const user = await auth.register('a@x.test', 'password123')
    const { tokens } = await auth.login('a@x.test', 'password123')
    const session = await auth.createSession(user.id)
    disabled.add(user.id)
    await expect(auth.refresh(tokens.refreshToken)).rejects.toMatchObject({ status: 401, code: 'AUTH_ACCOUNT_DISABLED' })
    await expect(auth.sessionAuth(session.id)).rejects.toMatchObject({ status: 401, code: 'AUTH_ACCOUNT_DISABLED' })
    await expect(auth.createSession(user.id)).rejects.toMatchObject({ status: 403, code: 'AUTH_ACCOUNT_DISABLED' })
    await expect(auth.createSession(user.id)).rejects.toBeInstanceOf(AccountDisabledError)
    // re-enabled: the session works again, the refresh family stays revoked
    disabled.delete(user.id)
    expect((await auth.sessionAuth(session.id))?.user.id).toBe(user.id)
    await expect(auth.refresh(tokens.refreshToken)).rejects.toThrow()
  })

  it('refuses social login into a disabled account', async () => {
    const { auth, disabled } = setup()
    const user = await auth.register('a@x.test', 'password123', { emailVerified: true })
    disabled.add(user.id)
    await expect(auth.socialLogin('a@x.test', { emailVerified: true })).rejects.toBeInstanceOf(AccountDisabledError)
  })

  it('over HTTP: an access token already issued stops working at once', async () => {
    const disabled = new Set<string>()
    const users = new MemoryUserSource()
    const app = await createApp({
      plugins: [
        authPlugin({ users, secret, hasher: fastHasher, loginThrottle: false, canSignIn: (u) => !disabled.has(u.id) }),
        fastifyPlugin({
          routes: [...authRoutes({ rateLimit: false }), route({ method: 'GET', url: '/me2', meta: { auth: true }, handler: () => ({ id: (ctx().user as { id?: string } | undefined)?.id }) })],
        }),
      ],
    }).boot()
    const server = app.container.get(FASTIFY)
    await server.inject({ method: 'POST', url: '/auth/register', payload: { email: 'a@x.test', password: 'password123' } })
    const login = await server.inject({ method: 'POST', url: '/auth/login', payload: { email: 'a@x.test', password: 'password123' } })
    const { accessToken, user } = login.json() as { accessToken: string; user: { id: string } }
    const headers = { authorization: `Bearer ${accessToken}` }
    expect((await server.inject({ method: 'GET', url: '/me2', headers })).statusCode).toBe(200)
    disabled.add(user.id)
    const refused = await server.inject({ method: 'GET', url: '/me2', headers })
    // 401, not 403: a held token stopped working, so the client signs out.
    expect(refused.statusCode).toBe(401)
    expect(refused.json().error.code).toBe('AUTH_ACCOUNT_DISABLED')
    await app.shutdown()
  })

  it('without the option nothing changes', async () => {
    const auth = new Auth({ users: new MemoryUserSource(), secret, hasher: fastHasher, loginThrottle: false })
    const user = await auth.register('a@x.test', 'password123')
    expect(await auth.canSignIn(user)).toBe(true)
  })
})
