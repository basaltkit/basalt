import { describe, expect, it } from 'vitest'
import { HookBus, runWithContext } from '@basaltkit/core'
import { AccountLockedError, Auth, InvalidCredentialsError, LoginThrottle, loginThrottleKey, MemoryUserSource } from '../src/index.js'

// LexFirma, after auth 5.15: the per-tenant lockout key (BK-004) was internal,
// so a console that read or cleared locks through LoginThrottle with the bare
// email stopped seeing them. These are the public ways in.
const inTenant = <T>(id: string | undefined, fn: () => Promise<T>): Promise<T> =>
  runWithContext((id === undefined ? {} : { tenant: { id } }) as never, fn)

async function setup(options: { throttle?: false } = {}) {
  const throttle = new LoginThrottle({ maxAttempts: 2, windowMs: 60_000, clock: () => 0 })
  const hooks = new HookBus()
  const auth = new Auth({ users: new MemoryUserSource(), secret: 'test-secret-value-123456', loginThrottle: options.throttle ?? throttle, hooks })
  await auth.register('bob@example.com', 'correct-horse-battery')
  return { auth, throttle, hooks }
}
const lockOut = async (auth: Auth) => {
  for (let i = 0; i < 2; i++) await expect(auth.login('bob@example.com', 'wrong')).rejects.toBeInstanceOf(InvalidCredentialsError)
}

describe('loginLockout / unlockLogin / loginThrottleKey', () => {
  it('an app WITHOUT tenancy: no request context at all, the key is the email', async () => {
    const { auth, throttle, hooks } = await setup()
    expect(await auth.loginLockout('bob@example.com')).toEqual({ locked: false, attempts: 0, retryAfterMs: 0 })
    await lockOut(auth)
    expect(await auth.loginLockout('BOB@example.com ')).toEqual({ locked: true, attempts: 2, retryAfterMs: 60_000 })
    expect(loginThrottleKey(' Bob@Example.com')).toBe('bob@example.com')
    // The key also drives a LoginThrottle directly, as an app's own console might.
    await expect((async () => throttle.assertAllowed(loginThrottleKey("bob@example.com")))()).rejects.toBeInstanceOf(AccountLockedError)

    const unlocked: unknown[] = []
    hooks.on('auth:login_unlocked', (payload: unknown) => void unlocked.push(payload))
    await auth.unlockLogin('bob@example.com')
    expect(unlocked).toEqual([{ email: 'bob@example.com', tenantId: null }])
    expect((await auth.login('bob@example.com', 'correct-horse-battery')).tokens.accessToken).toBeTruthy()
  })

  it('with tenancy: the current tenant by default, an explicit tenant from a platform console, null for the central plane', async () => {
    const { auth } = await setup()
    await inTenant('acme', () => lockOut(auth))
    expect((await inTenant('acme', () => auth.loginLockout('bob@example.com'))).locked).toBe(true)
    expect((await inTenant('globex', () => auth.loginLockout('bob@example.com'))).locked).toBe(false)
    // A console in the central plane (no tenant) names the tenant it looks at.
    expect((await auth.loginLockout('bob@example.com')).locked).toBe(false)
    expect((await auth.loginLockout('bob@example.com', { tenantId: 'acme' })).locked).toBe(true)
    expect(loginThrottleKey('bob@example.com', { tenantId: 'acme' })).toBe('tenant:acme:bob@example.com')
    expect(await inTenant('acme', async () => loginThrottleKey('bob@example.com', { tenantId: null }))).toBe('bob@example.com')

    await auth.unlockLogin('bob@example.com', { tenantId: 'acme' })
    expect((await inTenant('acme', () => auth.login('bob@example.com', 'correct-horse-battery'))).tokens.accessToken).toBeTruthy()
  })

  it('with loginThrottle: false there is nothing to report or clear', async () => {
    const { auth } = await setup({ throttle: false })
    expect(await auth.loginLockout('bob@example.com')).toEqual({ locked: false, attempts: 0, retryAfterMs: 0 })
    await expect(auth.unlockLogin('bob@example.com')).resolves.toBeUndefined()
  })
})
