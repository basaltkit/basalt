import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it } from 'vitest'
import { HookBus } from '@basaltkit/core'
import {
  ApiKeys,
  Auth,
  InvalidCredentialsError,
  MemoryUserSource,
  MfaInvalidCodeError,
  totp,
  type AuthTransactionRunner,
  type PasswordHasher,
} from '../src/index.js'

/**
 * BK-U23: `transaction` runs the writes of a successful operation and the hook
 * that reports it as one unit, so an audit capture made by the hook commits or
 * rolls back with the change.
 */
const secret = 'transaction-test-secret-0123456789'

function harness(opts: { failCommit?: boolean } = {}) {
  const tx = new AsyncLocalStorage<number>()
  let opened = 0
  const transaction: AuthTransactionRunner = async (fn) => {
    const id = ++opened
    const result = await tx.run(id, fn)
    if (opts.failCommit) throw new Error('commit failed')
    return result
  }
  const hooks = new HookBus()
  const seen: Array<{ event: string; inTx: boolean }> = []
  for (const event of [
    'auth:registered',
    'auth:login',
    'auth:login_failed',
    'auth:logout',
    'auth:verify_requested',
    'auth:email_verified',
    'auth:password_reset_requested',
    'auth:password_reset',
    'auth:mfa_enabled',
    'auth:mfa_disabled',
    'auth:mfa_failed',
    'auth:apikey_issued',
    'auth:apikey_updated',
    'auth:apikey_rotated',
    'auth:apikey_revoked',
  ] as const) {
    hooks.on(event as never, () => {
      seen.push({ event, inTx: tx.getStore() !== undefined })
    })
  }
  const hashedInTx: boolean[] = []
  const hasher: PasswordHasher = {
    hash: async (p) => {
      hashedInTx.push(tx.getStore() !== undefined)
      return `h:${p}`
    },
    verify: async (p, h) => h === `h:${p}`,
  }
  const auth = new Auth({ users: new MemoryUserSource(), secret, loginThrottle: false, hooks, transaction, hasher })
  const apiKeys = new ApiKeys({ hooks, transaction })
  return { auth, apiKeys, seen, hashedInTx, opened: () => opened }
}

describe('Auth({ transaction }) — success events inside, failures outside (BK-U23)', () => {
  it('register, login, logout, verification, reset and MFA emit their hook inside the transaction', async () => {
    const { auth, seen } = harness()
    const user = await auth.register('ada@acme.test', 'password123')
    await auth.login('ada@acme.test', 'password123')
    const session = await auth.createSession(user.id)
    await auth.logout(session.id)
    const verify = await auth.requestEmailVerification('ada@acme.test')
    await auth.verifyEmail(verify!.token)
    const reset = await auth.requestPasswordReset('ada@acme.test')
    await auth.resetPassword(reset!.token, 'password456')
    const { secret: totpSecret } = await auth.enrollMfa(user.id)
    await auth.activateMfa(user.id, totp(totpSecret))
    await auth.disableMfa(user.id, totp(totpSecret))

    expect(seen.map((s) => s.event)).toEqual([
      'auth:registered',
      'auth:login',
      'auth:logout',
      'auth:verify_requested',
      'auth:email_verified',
      'auth:password_reset_requested',
      'auth:password_reset',
      'auth:mfa_enabled',
      'auth:mfa_disabled',
    ])
    expect(seen.every((s) => s.inTx)).toBe(true)
  })

  it('a refused attempt is reported outside the transaction, so it survives the throw', async () => {
    const { auth, seen } = harness()
    await auth.register('ada@acme.test', 'password123')
    await expect(auth.login('ada@acme.test', 'wrong-password')).rejects.toBeInstanceOf(InvalidCredentialsError)
    expect(seen.find((s) => s.event === 'auth:login_failed')).toEqual({ event: 'auth:login_failed', inTx: false })
  })

  it('a wrong MFA code at activation opens no transaction', async () => {
    const { auth, opened } = harness()
    const user = await auth.register('ada@acme.test', 'password123')
    await auth.enrollMfa(user.id)
    const before = opened()
    await expect(auth.activateMfa(user.id, '000000')).rejects.toBeInstanceOf(MfaInvalidCodeError)
    expect(opened()).toBe(before)
  })

  it('hashes passwords before the transaction opens (no slow hash holding a connection)', async () => {
    const { auth, hashedInTx } = harness()
    const user = await auth.register('ada@acme.test', 'password123')
    const reset = await auth.requestPasswordReset('ada@acme.test')
    await auth.resetPassword(reset!.token, 'password456')
    expect(user.email).toBe('ada@acme.test')
    expect(hashedInTx).toEqual([false, false])
  })

  it('a transaction that fails to commit fails the operation', async () => {
    const { auth } = harness({ failCommit: true })
    await expect(auth.register('ada@acme.test', 'password123')).rejects.toThrow('commit failed')
  })

  it('without the option nothing changes: hooks run as before', async () => {
    const hooks = new HookBus()
    const events: string[] = []
    hooks.on('auth:registered', () => {
      events.push('registered')
    })
    const auth = new Auth({ users: new MemoryUserSource(), secret, loginThrottle: false, hooks })
    await auth.register('ada@acme.test', 'password123')
    expect(events).toEqual(['registered'])
  })
})

describe('ApiKeys({ transaction }) (BK-U23)', () => {
  it('issue, update, rotate and revoke emit inside the transaction', async () => {
    const { apiKeys, seen } = harness()
    const { record } = await apiKeys.issue({ name: 'ci', scopes: ['read'] })
    await apiKeys.update(record.id, { name: 'ci-2' })
    await apiKeys.rotate(record.id)
    await apiKeys.revoke(record.id)
    expect(seen.map((s) => [s.event, s.inTx])).toEqual([
      ['auth:apikey_issued', true],
      ['auth:apikey_updated', true],
      ['auth:apikey_rotated', true],
      ['auth:apikey_revoked', true],
    ])
  })
})
