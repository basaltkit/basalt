import { afterEach, describe, expect, it } from 'vitest'
import { Auth, authPlugin, authRoutes, MemorySessionStore, MemoryUserSource } from '../src/index.js'
import { availableAdapters, boot, fastHasher, type Harness } from './helpers/adapters.js'

/** LexFirma E30 · `authRoutes({ session: false })`: a sign-in hands out tokens only. */
const secret = 'x'.repeat(32)
let harness: Harness | undefined
afterEach(async () => {
  await harness?.close()
  harness = undefined
})

class CountingSessions extends MemorySessionStore {
  created = 0
  override async create(...args: Parameters<MemorySessionStore['create']>) {
    this.created++
    return super.create(...args)
  }
}

describe.each(availableAdapters)('authRoutes session option (%s)', (adapter) => {
  const setup = async (session?: boolean) => {
    const users = new MemoryUserSource()
    const sessions = new CountingSessions()
    await new Auth({ users, secret, hasher: fastHasher }).register('ana@acme.ao', 'password123', { emailVerified: true })
    harness = await boot(adapter, [authPlugin({ users, sessions, secret, hasher: fastHasher })], authRoutes(session === undefined ? {} : { session }))
    return sessions
  }
  const login = () => harness!.call({ method: 'POST', url: '/auth/login', payload: { email: 'ana@acme.ao', password: 'password123' } })

  it('default: the login opens a server session and sets its cookie', async () => {
    const sessions = await setup()
    const res = await login()
    expect(res.status).toBe(200)
    expect(sessions.created).toBe(1)
    expect([res.headers['set-cookie']].flat().filter(Boolean).length).toBe(1)
  })

  it('session: false → tokens only: no session row, no cookie', async () => {
    const sessions = await setup(false)
    const res = await login()
    expect(res.status).toBe(200)
    expect(res.body.accessToken).toEqual(expect.any(String))
    expect(sessions.created).toBe(0)
    expect([res.headers['set-cookie']].flat().filter(Boolean)).toEqual([])
  })
})
