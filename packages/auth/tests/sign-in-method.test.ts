import { describe, expect, it } from 'vitest'
import { HookBus } from '@basaltkit/core'
import { Auth, InvalidCredentialsError, MemoryUserSource, SignInMethodNotAllowedError, type SignInAttempt } from '../src/index.js'
import { fastHasher } from './helpers/adapters.js'

/** LexFirma E14a · a firm that requires SSO refuses passwords, at login only. */
describe('Auth({ signInMethod })', () => {
  const setup = () => {
    const ssoOnly = new Set<string>()
    const seen: SignInAttempt[] = []
    const refused: string[] = []
    const hooks = new HookBus()
    hooks.on('auth:method_refused', ({ method }) => {
      refused.push(method)
    })
    const auth = new Auth({
      users: new MemoryUserSource(),
      secret: 'x'.repeat(32),
      hasher: fastHasher,
      loginThrottle: false,
      hooks,
      signInMethod: (user, attempt) => {
        seen.push(attempt)
        return attempt.method !== 'password' || !ssoOnly.has(user.email)
      },
    })
    return { auth, ssoOnly, seen, refused }
  }

  it('refuses a password login after the password checks out, and lets SSO in', async () => {
    const { auth, ssoOnly, seen, refused } = setup()
    await auth.register('ana@firm.ao', 'password123', { emailVerified: true })
    ssoOnly.add('ana@firm.ao')
    await expect(auth.login('ana@firm.ao', 'wrong-password')).rejects.toBeInstanceOf(InvalidCredentialsError)
    expect(seen).toEqual([]) // never consulted for a wrong password
    const error = await auth.login('ana@firm.ao', 'password123').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SignInMethodNotAllowedError)
    expect(error).toMatchObject({ status: 403, code: 'AUTH_METHOD_NOT_ALLOWED', details: { method: 'password' } })
    expect(refused).toEqual(['password'])

    const social = await auth.socialLogin('ana@firm.ao', { emailVerified: true, identity: { provider: 'entra', subject: 's-1' } })
    expect(social.user.email).toBe('ana@firm.ao')
    await auth.socialLogin('ana@firm.ao', { emailVerified: true, via: { method: 'saml', provider: 'firm-idp' } })
    expect(seen.slice(1)).toEqual([
      { method: 'social', provider: 'entra' },
      { method: 'saml', provider: 'firm-idp' },
    ])
  })

  it('can refuse a provider too', async () => {
    const auth = new Auth({
      users: new MemoryUserSource(),
      secret: 'x'.repeat(32),
      hasher: fastHasher,
      loginThrottle: false,
      signInMethod: (_user, { provider }) => provider !== 'google',
    })
    await expect(
      auth.socialLogin('x@acme.ao', { emailVerified: true, identity: { provider: 'google', subject: 'g-1' } }),
    ).rejects.toMatchObject({ code: 'AUTH_METHOD_NOT_ALLOWED', details: { method: 'social' } })
  })
})
