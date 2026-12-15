import { describe, expect, it } from 'vitest'
import { Auth, AuthTokenInvalidError, MemoryUserSource, MfaInvalidCodeError, MfaRequiredError, totp } from '../src/index.js'
import { fastHasher } from './helpers/adapters.js'

/** LexFirma round 3 · an OAuth/SAML callback cannot take a code: it hands out a challenge. */
describe('MFA challenge of a federated login', () => {
  const setup = async () => {
    const auth = new Auth({ users: new MemoryUserSource(), secret: 'x'.repeat(32), hasher: fastHasher, loginThrottle: false })
    const user = await auth.register('ana@firm.ao', 'password123', { emailVerified: true })
    const { secret } = await auth.enrollMfa(user.id)
    const { recoveryCodes } = await auth.activateMfa(user.id, totp(secret))
    return { auth, user, recoveryCodes }
  }

  const challengeOf = async (p: Promise<unknown>): Promise<string> => {
    const err = await p.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MfaRequiredError)
    expect(err).toMatchObject({ code: 'AUTH_MFA_REQUIRED', details: { challenge: expect.any(String) } })
    return (err as MfaRequiredError).challenge!
  }

  it('exchanges the challenge and the code for the login, once, and links the identity', async () => {
    const { auth, user, recoveryCodes } = await setup()
    const identity = { provider: 'entra', subject: 'e-1' }
    const challenge = await challengeOf(auth.socialLogin('ana@firm.ao', { emailVerified: true, identity, via: { method: 'saml', provider: 'firm' } }))

    await expect(auth.completeMfaChallenge(challenge, '000000')).rejects.toBeInstanceOf(MfaInvalidCodeError)
    const ok = await auth.completeMfaChallenge(challenge, recoveryCodes[0]!) // a wrong code did not spend it
    expect(ok.user.id).toBe(user.id)
    expect(ok.amr).toEqual(['fed', 'mfa'])
    expect((await auth.verifyAccessToken(ok.tokens.accessToken)).sub).toBe(user.id)
    await expect(auth.completeMfaChallenge(challenge, recoveryCodes[1]!)).rejects.toBeInstanceOf(AuthTokenInvalidError)

    // The identity is linked now: the next login goes by the link (and still asks for MFA).
    await challengeOf(auth.socialLogin('other-email@firm.ao', { emailVerified: true, identity }))
  })

  it('a challenge is not an access token, and a tampered one is refused', async () => {
    const { auth, recoveryCodes } = await setup()
    const challenge = await challengeOf(auth.socialLogin('ana@firm.ao', { emailVerified: true }))
    await expect(auth.verifyAccessToken(challenge)).rejects.toThrow()
    await expect(auth.completeMfaChallenge(`${challenge}x`, recoveryCodes[0]!)).rejects.toBeInstanceOf(AuthTokenInvalidError)
    const access = (await auth.login('ana@firm.ao', 'password123', recoveryCodes[1]!)).tokens.accessToken
    await expect(auth.completeMfaChallenge(access, recoveryCodes[2]!)).rejects.toBeInstanceOf(AuthTokenInvalidError)
  })

  it('a password login still answers without a challenge', async () => {
    const { auth } = await setup()
    const err = await auth.login('ana@firm.ao', 'password123').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MfaRequiredError)
    expect((err as MfaRequiredError).challenge).toBeUndefined()
  })
})
