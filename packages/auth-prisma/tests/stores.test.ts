import { Auth } from '@basaltkit/auth'
import { beforeEach, describe, expect, it } from 'vitest'
import { makeFakeClient } from './fake-client.js'
import {
  ApiKeySchemaOutdatedError,
  PrismaApiKeyStore,
  PrismaAuthTokenStore,
  type PrismaAuthClient,
  PrismaMfaStore,
  PrismaRefreshTokenStore,
  PrismaSessionStore,
  PrismaUserSource,
  prismaAuthStores,
  PrismaTokenVersionStore,
} from '../src/index.js'

let client: PrismaAuthClient
beforeEach(() => {
  client = makeFakeClient()
})

describe('PrismaUserSource', () => {
  it('creates, finds and updates users', async () => {
    const users = new PrismaUserSource(client)
    const created = await users.create({ email: 'a@b.com', passwordHash: 'h' })
    expect(created.id).toBeTruthy()
    expect(created.emailVerified).toBe(false)

    expect((await users.findByEmail('a@b.com'))?.id).toBe(created.id)
    expect((await users.findById(created.id))?.email).toBe('a@b.com')
    expect(await users.findByEmail('missing@b.com')).toBeNull()
    expect(await users.findById('nope')).toBeNull()

    const updated = await users.update(created.id, { emailVerified: true, passwordHash: 'h2' })
    expect(updated?.emailVerified).toBe(true)
    expect(updated?.passwordHash).toBe('h2')

    expect((await users.update(created.id, {}))?.email).toBe('a@b.com') // empty patch = read
  })

  it('an update of a missing user is null, as the UserSource contract says — so setPassword answers AUTH_ACCOUNT_NOT_FOUND (BK-024)', async () => {
    const users = new PrismaUserSource(client)
    expect(await users.update('nobody', { passwordHash: 'h' })).toBeNull()
    const auth = new Auth({ secret: 's'.repeat(40), users })
    await expect(auth.setPassword('nobody', 'long-enough-password')).rejects.toMatchObject({ status: 404, code: 'AUTH_ACCOUNT_NOT_FOUND' })
    const failing = { ...client, authUser: { ...client.authUser, update: async () => { throw Object.assign(new Error('boom'), { code: 'P1001' }) } } } as PrismaAuthClient
    await expect(new PrismaUserSource(failing).update('x', { passwordHash: 'h' })).rejects.toThrow('boom') // any other error still throws
  })

  it('rejects duplicate emails', async () => {
    const users = new PrismaUserSource(client)
    await users.create({ email: 'dup@b.com', passwordHash: 'h' })
    await expect(users.create({ email: 'dup@b.com', passwordHash: 'h' })).rejects.toThrow()
  })
})

describe('PrismaAuthTokenStore', () => {
  it('stores, marks used and clears by user/purpose', async () => {
    const store = new PrismaAuthTokenStore(client)
    await store.create({ token: 't1', userId: 'u1', purpose: 'verify_email', expiresAt: Date.now() + 1000 })
    expect((await store.find('t1'))?.userId).toBe('u1')
    expect((await store.find('t1'))?.usedAt).toBeUndefined()

    // a record created already-used round-trips its usedAt
    await store.create({ token: 'tu', userId: 'u1', purpose: 'verify_email', expiresAt: Date.now() + 1000, usedAt: 777 })
    expect((await store.find('tu'))?.usedAt).toBe(777)

    await store.markUsed('t1')
    expect((await store.find('t1'))?.usedAt).toBeGreaterThan(0)
    await store.markUsed('ghost') // tolerant no-op

    await store.create({ token: 't2', userId: 'u1', purpose: 'reset_password', expiresAt: Date.now() + 1000 })
    await store.deleteForUser('u1', 'verify_email')
    expect(await store.find('t1')).toBeNull()
    expect(await store.find('t2')).not.toBeNull()
    expect(await store.find('missing')).toBeNull()
  })
})

describe('PrismaSessionStore', () => {
  it('creates, finds and deletes', async () => {
    const store = new PrismaSessionStore(client)
    const s = await store.create('u1', 60_000)
    expect(s.userId).toBe('u1')
    expect((await store.find(s.id))?.id).toBe(s.id)
    expect(await store.delete(s.id)).toBe(true)
    expect(await store.delete(s.id)).toBe(false)
    expect(await store.find(s.id)).toBeNull()
  })

  it('treats expired sessions as gone and evicts them', async () => {
    const store = new PrismaSessionStore(client)
    const s = await store.create('u1', -1)
    expect(await store.find(s.id)).toBeNull()
    expect(await store.find(s.id)).toBeNull()
  })
})

describe('PrismaRefreshTokenStore', () => {
  it('handles reuse (family revoke) and password reset (user revoke)', async () => {
    const store = new PrismaRefreshTokenStore(client)
    await store.create({ token: 'r1', familyId: 'f1', userId: 'u1', expiresAt: Date.now() + 1000 })
    await store.create({ token: 'r2', familyId: 'f1', userId: 'u1', expiresAt: Date.now() + 1000 })
    await store.create({ token: 'r3', familyId: 'f2', userId: 'u2', expiresAt: Date.now() + 1000, usedAt: Date.now() })

    expect((await store.find('r1'))?.familyId).toBe('f1')
    expect((await store.find('r3'))?.usedAt).toBeGreaterThan(0) // round-trips usedAt on create
    await store.markUsed('r1')
    expect((await store.find('r1'))?.usedAt).toBeGreaterThan(0)

    await store.revokeFamily('f1')
    expect(await store.find('r1')).toBeNull()
    expect(await store.find('r2')).toBeNull()
    expect(await store.find('r3')).not.toBeNull()

    await store.revokeAllForUser('u2')
    expect(await store.find('r3')).toBeNull()
  })
})

describe('PrismaApiKeyStore', () => {
  it('creates, looks up, lists active, touches and revokes', async () => {
    const store = new PrismaApiKeyStore(client)
    const base = { name: 'k', prefix: 'mk_ab', scopes: ['*'], createdAt: Date.now() }
    await store.create({ id: 'k1', hash: 'h1', tenantId: 't1', userId: 'u1', ...base })
    await store.create({ id: 'k2', hash: 'h2', tenantId: 't1', ...base })
    await store.create({ id: 'k3', hash: 'h3', tenantId: 't2', ...base })

    expect((await store.findByHash('h1'))?.id).toBe('k1')
    expect((await store.findByHash('h1'))?.scopes).toEqual(['*'])
    expect((await store.findById('k2'))?.userId).toBeUndefined()
    expect(await store.findByHash('nope')).toBeNull()
    expect(await store.findById('nope')).toBeNull()

    expect((await store.list({ tenantId: 't1' })).map((k) => k.id).sort()).toEqual(['k1', 'k2'])
    expect((await store.list({ tenantId: 't1', userId: 'u1' })).map((k) => k.id)).toEqual(['k1'])
    expect((await store.list({})).length).toBe(3)

    await store.touch('k1', 12345)
    expect((await store.findById('k1'))?.lastUsedAt).toBe(12345)

    await store.revoke('k1', 999)
    expect((await store.findById('k1'))?.revokedAt).toBe(999)
    expect((await store.list({ tenantId: 't1' })).map((k) => k.id)).toEqual(['k2'])

    // a key created already-used/already-revoked round-trips both timestamps
    await store.create({ id: 'k4', hash: 'h4', tenantId: 't3', lastUsedAt: 111, revokedAt: 222, ...base })
    const k4 = await store.findById('k4')
    expect(k4?.lastUsedAt).toBe(111)
    expect(k4?.revokedAt).toBe(222)
  })

  it('rejects duplicate hashes', async () => {
    const store = new PrismaApiKeyStore(client)
    const rec = { id: 'x', name: 'k', prefix: 'p', hash: 'same', scopes: [], createdAt: Date.now() }
    await store.create(rec)
    await expect(store.create({ ...rec, id: 'y' })).rejects.toThrow()
  })
})

// FA-070 / I4: touch/revoke used `update`, which throws P2025 when the row is
// gone (a key deleted between verify's lookup and its touch) — a 500 where the
// SQLite and memory stores are a no-op.
describe('PrismaApiKeyStore · touch/revoke of a missing key are no-ops (FA-070/I4)', () => {
  it('resolves instead of throwing P2025', async () => {
    const store = new PrismaApiKeyStore(makeFakeClient())
    await expect(store.touch('gone', 1)).resolves.toBeUndefined()
    await expect(store.revoke('gone', 1)).resolves.toBeUndefined()
  })
})

describe('PrismaMfaStore', () => {
  it('gets, upserts and deletes', async () => {
    const store = new PrismaMfaStore(client)
    expect(await store.get('u1')).toBeNull()

    await store.set('u1', { secret: 's', enabled: false, recoveryCodes: ['a', 'b'] })
    expect(await store.get('u1')).toEqual({ secret: 's', enabled: false, recoveryCodes: ['a', 'b'] })

    await store.set('u1', { secret: 's2', enabled: true, recoveryCodes: [] })
    expect(await store.get('u1')).toEqual({ secret: 's2', enabled: true, recoveryCodes: [] })

    await store.delete('u1')
    expect(await store.get('u1')).toBeNull()
  })
})

describe('prismaAuthStores', () => {
  it('bundles every store named for authPlugin/apiKeysPlugin', () => {
    const s = prismaAuthStores(client)
    expect(s.users).toBeInstanceOf(PrismaUserSource)
    expect(s.sessions).toBeInstanceOf(PrismaSessionStore)
    expect(s.refreshTokens).toBeInstanceOf(PrismaRefreshTokenStore)
    expect(s.tokens).toBeInstanceOf(PrismaAuthTokenStore)
    expect(s.apiKeys).toBeInstanceOf(PrismaApiKeyStore)
    expect(s.mfa).toBeInstanceOf(PrismaMfaStore)
  })
})

describe('prismaAuthStores guard', () => {
  it('throws an actionable error when the client lacks the Auth models', () => {
    expect(() => prismaAuthStores({} as never)).toThrow(/authUser/)
    expect(() => prismaAuthStores({} as never)).toThrow(/prisma:sync/)
  })
  it('tolerates a lazy/proxy client (database-per-tenant)', () => {
    const proxy = new Proxy({}, { get() { throw new Error('no context') } }) as never
    expect(() => prismaAuthStores(proxy)).not.toThrow()
  })
})

describe('PrismaTokenVersionStore', () => {
  it('reads 0 by default and increments via upsert', async () => {
    const rows = new Map<string, number>()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = {
      authTokenVersion: {
        async findUnique({ where: { userId } }: any) {
          return rows.has(userId) ? { userId, version: rows.get(userId) } : null
        },
        async upsert({ where: { userId }, create }: any) {
          const v = rows.has(userId) ? (rows.get(userId) as number) + 1 : create.version
          rows.set(userId, v)
          return { userId, version: v }
        },
      },
    } as any
    const store = new PrismaTokenVersionStore(client)
    expect(await store.get('u1')).toBe(0)
    expect(await store.increment('u1')).toBe(1)
    expect(await store.increment('u1')).toBe(2)
    expect(await store.get('u1')).toBe(2)
  })
})


describe('F-1 · Prisma refresh/auth token consumption is a compare-and-swap', () => {
  it('markUsed reports whether THIS call consumed the refresh token', async () => {
    const stores = prismaAuthStores(makeFakeClient())
    await stores.refreshTokens.create({ token: 'r1', userId: 'u1', familyId: 'f1', expiresAt: Date.now() + 60_000 })

    expect(await stores.refreshTokens.markUsed('r1')).toBe(true)
    expect(await stores.refreshTokens.markUsed('r1')).toBe(false)
  })

  it('markUsed reports whether THIS call consumed a single-use auth token', async () => {
    const stores = prismaAuthStores(makeFakeClient())
    await stores.tokens.create({ token: 't1', userId: 'u1', purpose: 'reset_password', expiresAt: Date.now() + 60_000 })

    expect(await stores.tokens.markUsed('t1')).toBe(true)
    expect(await stores.tokens.markUsed('t1')).toBe(false)
  })

  it('two concurrent refreshes of the same token: at most one is served, and reuse is detected', async () => {
    const stores = prismaAuthStores(makeFakeClient())
    const auth = new Auth({
      secret: 'test-secret-test-secret-test-secret',
      users: stores.users,
      refreshTokens: stores.refreshTokens,
      tokens: stores.tokens,
    })
    await auth.register('a@b.com', 'correct-horse-battery')
    const { tokens } = await auth.login('a@b.com', 'correct-horse-battery')

    const results = await Promise.allSettled([
      auth.refresh(tokens.refreshToken),
      auth.refresh(tokens.refreshToken),
    ])

    // The CAS lets at most one consume the token; the loser revokes the family,
    // and a winner whose rotated token landed after that revocation is refused too.
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(1)
    expect(results.filter((r) => r.status === 'rejected').length).toBeGreaterThanOrEqual(1)
    for (const r of results) {
      if (r.status === 'fulfilled') await expect(auth.refresh(r.value.refreshToken)).rejects.toThrow()
    }
  })
})

describe('PrismaApiKeyStore · un-migrated auth_api_keys (auth-prisma 1.5.0 added expiresAt)', () => {
  // A client whose every authApiKey call rejects with `error`.
  const failingStore = (error: unknown): PrismaApiKeyStore => {
    const reject = async (): Promise<never> => {
      throw error
    }
    return new PrismaApiKeyStore({
      authApiKey: { findUnique: reject, findMany: reject, create: reject, updateMany: reject },
    } as unknown as PrismaAuthClient)
  }

  const rejection = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => expect.unreachable('expected a rejection'),
      (e: unknown) => e,
    )

  const record = { id: 'k1', name: 'k', prefix: 'mk_ab', hash: 'h1', scopes: ['*'], createdAt: Date.now() }
  const methods: Array<[string, (s: PrismaApiKeyStore) => Promise<unknown>]> = [
    ['create', (s) => s.create(record)],
    ['findByHash', (s) => s.findByHash('h1')],
    ['findById', (s) => s.findById('k1')],
    ['list', (s) => s.list({ tenantId: 't1' })],
    ['touch', (s) => s.touch('k1', 1)],
    ['revoke', (s) => s.revoke('k1', 1)],
    ['update', (s) => s.update('k1', { name: 'x' })],
  ]

  // The shape of PrismaClientKnownRequestError for a missing column.
  const p2022 = (): Error =>
    Object.assign(new Error('The column `auth_api_keys.expiresAt` does not exist in the current database.'), {
      code: 'P2022',
      meta: { modelName: 'AuthApiKey', column: 'auth_api_keys.expiresAt' },
      clientVersion: '6.0.0',
    })

  const expectOutdated = (err: unknown, cause: unknown): void => {
    expect(err).toBeInstanceOf(ApiKeySchemaOutdatedError)
    expect((err as ApiKeySchemaOutdatedError).code).toBe('AUTH_API_KEY_SCHEMA_OUTDATED')
    expect((err as Error).cause).toBe(cause)
  }

  it.each(methods)('%s rethrows a P2022 as AUTH_API_KEY_SCHEMA_OUTDATED with the original as cause', async (_, call) => {
    const original = p2022()
    const err = await rejection(call(failingStore(original)))
    expectOutdated(err, original)
    const message = (err as Error).message
    expect(message).toContain('1.5.0')
    expect(message).toContain('expiresAt (since 1.5.0)')
    expect(message).toContain('"expiresAt" TIMESTAMP(3)')
    expect(message).toContain('EVERY tenant schema')
    expect(message).toContain('basalt tenant:migrate')
  })

  it('recognises driver-adapter errors that name expiresAt without a Prisma code', async () => {
    const byMessage = new Error('column "expiresAt" does not exist')
    expectOutdated(await rejection(failingStore(byMessage).findByHash('h1')), byMessage)

    const byCause = Object.assign(new Error('driver adapter error'), {
      cause: { kind: 'ColumnNotFound', column: 'expiresAt', originalCode: '42703' },
    })
    expectOutdated(await rejection(failingStore(byCause).list({})), byCause)

    const byMeta = Object.assign(new Error('Invalid query'), {
      meta: { driverAdapterError: { cause: { kind: 'ColumnNotFound', column: 'expiresAt' } } },
    })
    expectOutdated(await rejection(failingStore(byMeta).findById('k1')), byMeta)
  })

  it.each(methods)('%s passes unrelated errors through unchanged', async (_, call) => {
    const unique = Object.assign(new Error('Unique constraint failed on the fields: (`hash`)'), {
      code: 'P2002',
      meta: { target: ['hash'] },
    })
    expect(await rejection(call(failingStore(unique)))).toBe(unique)

    // "does not exist" without expiresAt (e.g. a missing table) is not relabelled
    const missingTable = new Error('relation "auth_api_keys" does not exist')
    expect(await rejection(call(failingStore(missingTable)))).toBe(missingTable)
  })

  it('leaves the success path unchanged', async () => {
    const store = new PrismaApiKeyStore(makeFakeClient())
    await store.create({ ...record, expiresAt: 5_000 })
    expect(await store.findByHash('h1')).toMatchObject({ id: 'k1', expiresAt: 5_000 })
    expect((await store.list({})).map((k) => k.id)).toEqual(['k1'])
  })
})
