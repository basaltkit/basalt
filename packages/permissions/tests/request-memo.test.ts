import { describe, expect, it } from 'vitest'
import { createApp, definePlugin, ensureMetadata, runWithContext, tryCtx, type RequestContext } from '@basaltkit/core'
import { route, type RequestEnricher } from '@basaltkit/http'
import { FASTIFY, fastifyPlugin } from '@basaltkit/fastify'
import { GATE, GLOBAL_SCOPE, Gate, MemoryAccessStore, MemoryTemporaryGrantStore, permissionsPlugin } from '../src/index.js'

/** Counts every read a permission check makes. */
class CountingStore extends MemoryAccessStore {
  reads = 0
  failNext = 0
  override async getUserPermissions(userId: string, scope: string): Promise<string[]> {
    this.reads++
    if (this.failNext > 0) {
      this.failNext--
      throw new Error('store down')
    }
    return super.getUserPermissions(userId, scope)
  }
  override async getUserRoles(userId: string, scope: string): Promise<string[]> {
    this.reads++
    return super.getUserRoles(userId, scope)
  }
  override async getRolePermissions(role: string, scope: string): Promise<string[]> {
    this.reads++
    return super.getRolePermissions(role, scope)
  }
}

const u = (id: string) => ({ id })

/**
 * An HTTP request's context as the pipeline builds it: `onDispose` is a
 * non-enumerable, read-only property, so a spread copy does not carry it.
 */
function inRequest<T>(fn: () => Promise<T>, extra: Record<string, unknown> = {}): Promise<T> {
  const context: RequestContext = { requestId: 'r', ...extra }
  Object.defineProperty(context, 'onDispose', { value: () => {}, enumerable: false })
  return runWithContext(context, fn)
}

async function seeded() {
  const store = new CountingStore()
  await store.grantToRole('editor', ['doc:read', 'doc:update'], GLOBAL_SCOPE)
  await store.grantToRole('viewer', ['doc:read'], 'tenant-a')
  await store.assignRole('alice', 'editor', GLOBAL_SCOPE)
  await store.assignRole('bob', 'viewer', 'tenant-a')
  store.reads = 0
  return store
}

describe('Gate request memo: fewer store reads, same answers', () => {
  it('reads each (user, scope) once per request, however many checks run', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    await inRequest(async () => {
      for (let i = 0; i < 10; i++) expect(await gate.can(u('alice'), 'doc:update')).toBe(true)
    })
    // One standing-grant read (permissions + roles + 1 role) for the global scope.
    expect(store.reads).toBe(3)
  })

  it('outside an HTTP request (jobs, CLI, no context) every check reads the store, as before', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    for (let i = 0; i < 3; i++) await gate.can(u('alice'), 'doc:update')
    expect(store.reads).toBe(9)
    store.reads = 0
    // A context without the pipeline's `onDispose` (a queue job, a CLI command).
    await runWithContext({ requestId: 'job' }, async () => {
      for (let i = 0; i < 3; i++) await gate.can(u('alice'), 'doc:update')
    })
    expect(store.reads).toBe(9)
  })

  it('requestMemo: false reads the store on every check', async () => {
    const store = await seeded()
    const gate = new Gate({ store, requestMemo: false })
    await inRequest(async () => {
      for (let i = 0; i < 3; i++) await gate.can(u('alice'), 'doc:update')
    })
    expect(store.reads).toBe(9)
  })

  it('concurrent checks in one request share one read', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    const answers = await inRequest(() => Promise.all(Array.from({ length: 25 }, () => gate.can(u('alice'), 'doc:read'))))
    expect(answers.every(Boolean)).toBe(true)
    expect(store.reads).toBe(3)
  })
})

describe('Gate request memo: isolation', () => {
  it('is never shared between requests', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    await inRequest(() => gate.can(u('alice'), 'doc:update'))
    await store.removeRole('alice', 'editor', GLOBAL_SCOPE) // between requests, straight on the store
    expect(await inRequest(() => gate.can(u('alice'), 'doc:update'))).toBe(false)
  })

  it('concurrent requests for different users each get their own answers', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    const run = (user: string, tenant?: string) =>
      inRequest(async () => {
        await new Promise((r) => setImmediate(r))
        return [await gate.can(u(user), 'doc:read'), await gate.can(u(user), 'doc:update')]
      }, tenant ? { tenant: { id: tenant } } : {})
    const [alice, bob, bobInA] = await Promise.all([run('alice'), run('bob'), run('bob', 'tenant-a')])
    expect(alice).toEqual([true, true])
    expect(bob).toEqual([false, false]) // bob's role exists only in tenant-a
    expect(bobInA).toEqual([true, false])
  })

  it('isolates users inside one request', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    await inRequest(async () => {
      expect(await gate.can(u('alice'), 'doc:update')).toBe(true)
      expect(await gate.can(u('mallory'), 'doc:update')).toBe(false)
      expect(await gate.can(u('alice'), 'doc:update')).toBe(true)
    })
  })

  it('isolates tenants inside one request: tenancy.run()-style copies and explicit scopes', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    await inRequest(
      async () => {
        expect(await gate.can(u('bob'), 'doc:read')).toBe(true) // tenant-a
        // A spread copy (what tenancy.run() does) switching tenant: not the same memo.
        const inB = await runWithContext({ ...tryCtx(), tenant: { id: 'tenant-b' } }, () => gate.can(u('bob'), 'doc:read'))
        expect(inB).toBe(false)
        expect(await gate.canIn(u('bob'), 'doc:read', 'tenant-b')).toBe(false)
        expect(await gate.canIn(u('bob'), 'doc:read', 'tenant-a')).toBe(true)
        expect(await gate.can(u('bob'), 'doc:read')).toBe(true)
      },
      { tenant: { id: 'tenant-a' } },
    )
  })

  it('two Gates with different role catalogs never read each other’s memo', async () => {
    const store = await seeded()
    const plain = new Gate({ store })
    const withCatalog = new Gate({ store, roleCatalog: { guest: ['doc:read'] } })
    await store.assignRole('gus', 'guest', GLOBAL_SCOPE)
    await inRequest(async () => {
      expect(await plain.can(u('gus'), 'doc:read')).toBe(false)
      expect(await withCatalog.can(u('gus'), 'doc:read')).toBe(true)
      expect(await plain.can(u('gus'), 'doc:read')).toBe(false)
    })
  })
})

describe('Gate request memo: invalidation inside the same request', () => {
  const cases: [string, (gate: Gate) => Promise<unknown>, string, boolean][] = [
    ['removeRole', (g) => g.removeRole('alice', 'editor', GLOBAL_SCOPE), 'doc:update', false],
    ['revokeFromRole', (g) => g.revokeFromRole('editor', ['doc:update'], GLOBAL_SCOPE), 'doc:update', false],
    ['syncRole', (g) => g.syncRole('editor', ['doc:read'], GLOBAL_SCOPE), 'doc:update', false],
    ['assignRole', (g) => g.assignRole('alice', 'admin', GLOBAL_SCOPE), 'site:admin', true],
    ['grantToRole', (g) => g.grantToRole('editor', ['doc:delete'], GLOBAL_SCOPE), 'doc:delete', true],
    ['grantToUser', (g) => g.grantToUser('alice', ['doc:delete'], GLOBAL_SCOPE), 'doc:delete', true],
  ]
  for (const [name, write, permission, after] of cases) {
    it(`${name} through the Gate is seen by the next check`, async () => {
      const store = await seeded()
      await store.grantToRole('admin', ['site:admin'], GLOBAL_SCOPE)
      const gate = new Gate({ store })
      await inRequest(async () => {
        expect(await gate.can(u('alice'), permission)).toBe(!after)
        await write(gate)
        expect(await gate.can(u('alice'), permission)).toBe(after)
      })
    })
  }

  it('a write made straight on the store needs clearRequestCache() to be seen in the same request', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    await inRequest(async () => {
      expect(await gate.can(u('alice'), 'doc:update')).toBe(true)
      await store.removeRole('alice', 'editor', GLOBAL_SCOPE)
      expect(await gate.can(u('alice'), 'doc:update')).toBe(true) // documented: memoised for this request
      gate.clearRequestCache()
      expect(await gate.can(u('alice'), 'doc:update')).toBe(false)
    })
  })

  it('a write through one Gate clears the memo of every Gate in the request', async () => {
    const store = await seeded()
    const reader = new Gate({ store })
    const writer = new Gate({ store })
    await inRequest(async () => {
      expect(await reader.can(u('alice'), 'doc:update')).toBe(true)
      await writer.removeRole('alice', 'editor', GLOBAL_SCOPE)
      expect(await reader.can(u('alice'), 'doc:update')).toBe(false)
    })
  })

  it('a write that fails still clears the memo (it may have applied part-way)', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    const original = store.removeRole.bind(store)
    store.removeRole = async (...args) => {
      await original(...args)
      throw new Error('replica lag')
    }
    await inRequest(async () => {
      expect(await gate.can(u('alice'), 'doc:update')).toBe(true)
      await expect(gate.removeRole('alice', 'editor', GLOBAL_SCOPE)).rejects.toThrow('replica lag')
      expect(await gate.can(u('alice'), 'doc:update')).toBe(false)
    })
  })

  it('a failed store read is not remembered', async () => {
    const store = await seeded()
    const gate = new Gate({ store })
    await inRequest(async () => {
      store.failNext = 1
      await expect(gate.can(u('alice'), 'doc:update')).rejects.toThrow('store down')
      expect(await gate.can(u('alice'), 'doc:update')).toBe(true)
    })
  })

  it('an entry is reused for at most 5 seconds (long-lived requests)', async () => {
    const store = await seeded()
    let now = 1_000_000
    const gate = new Gate({ store, now: () => now })
    await inRequest(async () => {
      expect(await gate.can(u('alice'), 'doc:update')).toBe(true)
      await store.removeRole('alice', 'editor', GLOBAL_SCOPE)
      now += 4_999
      expect(await gate.can(u('alice'), 'doc:update')).toBe(true)
      now += 1
      expect(await gate.can(u('alice'), 'doc:update')).toBe(false)
    })
  })

  it('temporary grants are read fresh: one that expires mid-request stops counting', async () => {
    const store = await seeded()
    let now = 1_000_000
    const gate = new Gate({ store, temporaryGrants: new MemoryTemporaryGrantStore(), now: () => now })
    await inRequest(async () => {
      await gate.grantTemporarily('carol', ['doc:read'], { ttlMs: 1_000, scope: GLOBAL_SCOPE })
      expect(await gate.can(u('carol'), 'doc:read')).toBe(true)
      now += 1_000
      expect(await gate.can(u('carol'), 'doc:read')).toBe(false)
    })
  })
})

describe('Gate request memo: same decisions as without it', () => {
  it('agrees with a memo-less Gate over random check/write sequences (500 rounds)', async () => {
    let seed = 1
    const r = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed / 2 ** 31
    }
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
    const users = ['u1', 'u2', 'u3']
    const roles = ['r1', 'r2']
    const perms = ['a:read', 'a:write', 'b:*', 'b:read']
    const scopes = [GLOBAL_SCOPE, 't1', 't2']
    for (let round = 0; round < 500; round++) {
      const store = new MemoryAccessStore()
      const memo = new Gate({ store })
      const plain = new Gate({ store, requestMemo: false })
      const tenant = pick(['t1', 't2', undefined])
      await inRequest(
        async () => {
          for (let step = 0; step < 40; step++) {
            const k = r()
            if (k < 0.15) await memo.assignRole(pick(users), pick(roles), pick(scopes))
            else if (k < 0.25) await memo.removeRole(pick(users), pick(roles), pick(scopes))
            else if (k < 0.35) await memo.grantToRole(pick(roles), [pick(perms)], pick(scopes))
            else if (k < 0.42) await memo.revokeFromRole(pick(roles), [pick(perms)], pick(scopes))
            else if (k < 0.5) await memo.grantToUser(pick(users), [pick(perms)], pick(scopes))
            else {
              const [user, perm] = [pick(users), pick(['a:read', 'a:write', 'b:read', 'b:write'])]
              if (r() < 0.5) expect(await memo.can(u(user), perm)).toBe(await plain.can(u(user), perm))
              else {
                const scope = pick(scopes)
                expect(await memo.canIn(u(user), perm, scope)).toBe(await plain.canIn(u(user), perm, scope))
              }
            }
          }
        },
        tenant ? { tenant: { id: tenant } } : {},
      )
    }
  })
})

describe('Gate request memo: through a real HTTP app', () => {
  const fakeAuth = definePlugin({
    name: 'fake-auth',
    register({ container }) {
      const enricher: RequestEnricher = ({ request, context }) => {
        const userId = request.headers['x-user-id']
        if (typeof userId === 'string') context.user = { id: userId }
      }
      ensureMetadata(container).add('http:enrichers', enricher)
    },
  })

  async function boot() {
    const store = await seeded()
    let gate!: Gate
    const routes = [
      route({
        method: 'GET',
        url: '/docs',
        meta: { can: 'doc:read' },
        handler: async () => {
          const user = tryCtx()?.['user'] as { id: string }
          return { update: await gate.can(user, 'doc:update'), read: await gate.can(user, 'doc:read') }
        },
      }),
      route({
        method: 'POST',
        url: '/demote',
        meta: { can: 'doc:read' },
        handler: async () => {
          const user = tryCtx()?.['user'] as { id: string }
          const before = await gate.can(user, 'doc:update')
          await gate.removeRole(user.id, 'editor', GLOBAL_SCOPE)
          return { before, after: await gate.can(user, 'doc:update') }
        },
      }),
    ]
    const app = await createApp({ plugins: [fakeAuth, permissionsPlugin({ store }), fastifyPlugin({ routes })] }).boot()
    gate = app.container.get(GATE)
    return { store, server: app.container.get(FASTIFY) }
  }

  it('the guard and the handler’s checks share one read per request; each request reads afresh', async () => {
    const { store, server } = await boot()
    const first = await server.inject({ method: 'GET', url: '/docs', headers: { 'x-user-id': 'alice' } })
    expect(first.json()).toEqual({ update: true, read: true })
    const perRequest = store.reads
    expect(perRequest).toBe(3) // guard + two handler checks: one standing-grant read
    await server.inject({ method: 'GET', url: '/docs', headers: { 'x-user-id': 'alice' } })
    expect(store.reads).toBe(2 * perRequest)
  })

  it('a demotion inside the request is seen by the same request and the next', async () => {
    const { server } = await boot()
    const res = await server.inject({ method: 'POST', url: '/demote', headers: { 'x-user-id': 'alice' } })
    expect(res.json()).toEqual({ before: true, after: false })
    const next = await server.inject({ method: 'GET', url: '/docs', headers: { 'x-user-id': 'alice' } })
    expect(next.statusCode).toBe(403)
  })

  it('concurrent requests by different users never see each other’s grants', async () => {
    const { server } = await boot()
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => server.inject({ method: 'GET', url: '/docs', headers: { 'x-user-id': i % 2 ? 'alice' : 'mallory' } })),
    )
    responses.forEach((res, i) => expect(res.statusCode).toBe(i % 2 ? 200 : 403))
  })
})
