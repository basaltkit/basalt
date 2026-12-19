import { describe, expect, it } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import { AccountLockedError, Auth, InvalidCredentialsError, LoginThrottle, MemoryUserSource } from '../src/index.js'

// BK-004 (SmartLand): with one schema per tenant the same address is a
// different account in each tenant, so failures in one tenant must not lock
// the account out of another.
const inTenant = <T>(id: string | undefined, fn: () => Promise<T>): Promise<T> =>
  runWithContext((id === undefined ? {} : { tenant: { id } }) as never, fn)

describe('login throttle per tenant (BK-004)', () => {
  async function setup() {
    const throttle = new LoginThrottle({ maxAttempts: 2, windowMs: 60_000, clock: () => 0 })
    const auth = new Auth({ users: new MemoryUserSource(), secret: 'test-secret-value-123456', loginThrottle: throttle })
    await auth.register('bob@example.com', 'correct-horse-battery')
    return auth
  }

  it('failures in tenant A do not lock the same address in tenant B or the central plane', async () => {
    const auth = await setup()
    for (let i = 0; i < 2; i++) {
      await expect(inTenant('a', () => auth.login('bob@example.com', 'wrong'))).rejects.toBeInstanceOf(InvalidCredentialsError)
    }
    await expect(inTenant('a', () => auth.login('bob@example.com', 'correct-horse-battery'))).rejects.toBeInstanceOf(AccountLockedError)

    const inB = await inTenant('b', () => auth.login('bob@example.com', 'correct-horse-battery'))
    expect(inB.tokens.accessToken).toBeTruthy()
    const central = await inTenant(undefined, () => auth.login('bob@example.com', 'correct-horse-battery'))
    expect(central.tokens.accessToken).toBeTruthy()
  })

  it('still locks within one tenant, case-insensitively', async () => {
    const auth = await setup()
    await expect(inTenant('a', () => auth.login('BOB@example.com', 'wrong'))).rejects.toBeInstanceOf(InvalidCredentialsError)
    await expect(inTenant('a', () => auth.login('bob@EXAMPLE.com', 'wrong'))).rejects.toBeInstanceOf(InvalidCredentialsError)
    await expect(inTenant('a', () => auth.login('bob@example.com', 'correct-horse-battery'))).rejects.toBeInstanceOf(AccountLockedError)
  })
})
