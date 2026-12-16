import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it } from 'vitest'
import { Auth } from '@basaltkit/auth'
import { prismaAuthStores, PrismaUserSource, type PrismaAuthClient } from '../src/index.js'
import { makeFakeClient } from './fake-client.js'

/**
 * BK-U23: a store built from a resolver writes through whatever client the
 * resolver returns at each call — the transaction open in the context.
 */
describe('stores built from a client resolver', () => {
  it('reads the resolver at every call, not once', async () => {
    const outside = makeFakeClient()
    const inside = makeFakeClient()
    const current = new AsyncLocalStorage<PrismaAuthClient>()
    const users = new PrismaUserSource(() => current.getStore() ?? outside)

    await current.run(inside, () => users.create({ email: 'in@acme.test', passwordHash: 'h' }))
    await users.create({ email: 'out@acme.test', passwordHash: 'h' })

    expect(await new PrismaUserSource(inside).findByEmail('in@acme.test')).not.toBeNull()
    expect(await new PrismaUserSource(inside).findByEmail('out@acme.test')).toBeNull()
    expect(await new PrismaUserSource(outside).findByEmail('out@acme.test')).not.toBeNull()
  })

  it('prismaAuthStores(resolver) does not call it at construction, and Auth writes through the open one', async () => {
    const base = makeFakeClient()
    const tx = makeFakeClient()
    const current = new AsyncLocalStorage<PrismaAuthClient>()
    let calls = 0
    const stores = prismaAuthStores(() => {
      calls++
      return current.getStore() ?? base
    })
    expect(calls).toBe(0)

    const auth = new Auth({
      users: stores.users,
      sessions: stores.sessions,
      refreshTokens: stores.refreshTokens,
      tokens: stores.tokens,
      mfa: stores.mfa,
      secret: 'resolver-test-secret-0123456789abcdef',
      loginThrottle: false,
      transaction: (fn) => current.run(tx, fn),
    })
    await auth.register('ada@acme.test', 'password123')

    // The user row was written inside the transaction's client, not the base one.
    expect(await new PrismaUserSource(tx).findByEmail('ada@acme.test')).not.toBeNull()
    expect(await new PrismaUserSource(base).findByEmail('ada@acme.test')).toBeNull()
  })
})
