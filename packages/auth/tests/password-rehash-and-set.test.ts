import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  Auth,
  bcryptVerifier,
  InvalidCredentialsError,
  MemoryUserSource,
  PasswordPolicyError,
  ScryptPasswordHasher,
} from '../src/index.js'

const secret = 'test-secret-value-123456'
const cheap = () => new ScryptPasswordHasher({ N: 1024, r: 8, p: 1 })

// A stand-in for bcryptjs.compare: a "bcrypt" hash of the right shape whose
// 53-char tail is a digest of the password.
const tail = (plain: string) => createHash('sha256').update(plain).digest('base64').replace(/[+=]/g, '.').slice(0, 53).padEnd(53, '.')
const fakeBcrypt = (plain: string) => `$2b$10$${tail(plain)}`
const fakeCompare = async (plain: string, hashed: string) => hashed === fakeBcrypt(plain)

describe('needsRehash and legacy verifiers (BK-001)', () => {
  it('ScryptPasswordHasher.needsRehash: other params or another scheme', async () => {
    const weak = new ScryptPasswordHasher({ N: 1024, r: 8, p: 1 })
    const strong = new ScryptPasswordHasher({ N: 2048, r: 8, p: 1 })
    const hash = await weak.hash('pw-123456')
    expect(weak.needsRehash(hash)).toBe(false)
    expect(strong.needsRehash(hash)).toBe(true)
    expect(strong.needsRehash(fakeBcrypt('x'))).toBe(true)
  })

  it("a login with a bcrypt hash succeeds and replaces it with the main hasher's", async () => {
    const users = new MemoryUserSource()
    const events: string[] = []
    const auth = new Auth({
      users,
      secret,
      hasher: cheap(),
      loginThrottle: false,
      legacyVerifiers: [bcryptVerifier(fakeCompare)],
      hooks: { emit: async (name: string) => { events.push(name) } } as never,
    })
    const created = await users.create({ email: 'old@x.test', passwordHash: fakeBcrypt('legacy-pass') })
    await expect(auth.login('old@x.test', 'wrong-pass')).rejects.toBeInstanceOf(InvalidCredentialsError)
    const { user } = await auth.login('old@x.test', 'legacy-pass')
    expect(user.id).toBe(created.id)
    const stored = (await users.findById(created.id))!.passwordHash
    expect(stored.startsWith('scrypt$1024$')).toBe(true)
    expect(events).toContain('auth:password_rehashed')
    // The new hash works; the old one is gone.
    await expect(auth.login('old@x.test', 'legacy-pass')).resolves.toBeTruthy()
  })

  it('a hash from weaker scrypt params is upgraded at login', async () => {
    const users = new MemoryUserSource()
    const before = await cheap().hash('the-password')
    await users.create({ email: 'a@x.test', passwordHash: before })
    const auth = new Auth({ users, secret, hasher: new ScryptPasswordHasher({ N: 2048, r: 8, p: 1 }), loginThrottle: false })
    await auth.login('a@x.test', 'the-password')
    expect((await users.findByEmail('a@x.test'))!.passwordHash.startsWith('scrypt$2048$')).toBe(true)
  })

  it('a current hash is left alone, and without a verifier a bcrypt hash never signs in', async () => {
    const users = new MemoryUserSource()
    const auth = new Auth({ users, secret, hasher: cheap(), loginThrottle: false })
    await auth.register('a@x.test', 'the-password')
    const before = (await users.findByEmail('a@x.test'))!.passwordHash
    await auth.login('a@x.test', 'the-password')
    expect((await users.findByEmail('a@x.test'))!.passwordHash).toBe(before)
    await users.create({ email: 'b@x.test', passwordHash: fakeBcrypt('legacy-pass') })
    await expect(auth.login('b@x.test', 'legacy-pass')).rejects.toBeInstanceOf(InvalidCredentialsError)
  })

  it('bcryptVerifier only claims bcrypt-shaped hashes and swallows compare errors', async () => {
    const v = bcryptVerifier(async () => { throw new Error('bad salt') })
    expect(v.canVerify(fakeBcrypt('x'))).toBe(true)
    expect(v.canVerify('scrypt$1$2$3$4$5')).toBe(false)
    expect(await v.verify('x', fakeBcrypt('x'))).toBe(false)
  })
})

describe('auth.setPassword (BK-009)', () => {
  async function setup() {
    const users = new MemoryUserSource()
    const auth = new Auth({ users, secret, hasher: cheap(), loginThrottle: false })
    const user = await auth.register('a@x.test', 'first-password')
    const { tokens } = await auth.login('a@x.test', 'first-password')
    return { auth, user, tokens }
  }

  it('sets the password and revokes the sessions by default', async () => {
    const { auth, user, tokens } = await setup()
    await auth.setPassword(user.id, 'second-password')
    await expect(auth.login('a@x.test', 'first-password')).rejects.toBeInstanceOf(InvalidCredentialsError)
    await expect(auth.login('a@x.test', 'second-password')).resolves.toBeTruthy()
    await expect(auth.refresh(tokens.refreshToken)).rejects.toBeTruthy()
  })

  it('revokeSessions: false keeps them', async () => {
    const { auth, user, tokens } = await setup()
    await auth.setPassword(user.id, 'second-password', { revokeSessions: false })
    await expect(auth.refresh(tokens.refreshToken)).resolves.toBeTruthy()
  })

  it('applies the password policy', async () => {
    const { auth, user } = await setup()
    await expect(auth.setPassword(user.id, 'short')).rejects.toBeInstanceOf(PasswordPolicyError)
    await expect(auth.setPassword(user.id, 'long-enough', { policy: { minLength: 16 } })).rejects.toMatchObject({ status: 400, code: 'AUTH_PASSWORD_POLICY' })
    await expect(auth.setPassword(user.id, 'x'.repeat(2000))).rejects.toBeInstanceOf(PasswordPolicyError)
  })

  it('an unknown account is refused', async () => {
    const { auth } = await setup()
    await expect(auth.setPassword('nobody', 'second-password')).rejects.toMatchObject({ status: 404, code: 'AUTH_ACCOUNT_NOT_FOUND' })
  })
})
