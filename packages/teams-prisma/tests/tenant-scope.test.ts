import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { StoreRlsError, TenantScope } from '../src/tenant-scope.js'

// Real policies: apps/pg-integration/tests/store-rls.integration.test.ts.
function fakeClient(lookup: (string | null)[] = []) {
  const calls: string[] = []
  return {
    calls,
    $connect: () => {},
    $transaction: async (work: Promise<unknown>[]) => { calls.push('batch'); return Promise.all(work) },
    $executeRawUnsafe: async (_sql: string, ...params: unknown[]) => { calls.push(`set ${params.join('=')}`) },
    $queryRawUnsafe: async () => lookup.map((tenant_id) => ({ tenant_id })),
    find: async () => { calls.push('query'); return 'row' },
  }
}
type Fake = ReturnType<typeof fakeClient>
const scope = (client: Fake, options?: boolean | { setting?: string }) => new TenantScope<Fake>('pkg', () => client, options)

describe('TenantScope', () => {
  it('is off by default: the query runs on the client as before', async () => {
    const client = fakeClient()
    expect(await scope(client).run(undefined, (c) => c.find())).toBe('row')
    expect(await scope(client).byKey('t', 'id', 'x', (c) => c.find(), 'none')).toBe('row')
    expect(client.calls).toEqual(['query', 'query'])
  })

  it('sets the tenant in the same batch as the query', async () => {
    const client = fakeClient()
    expect(await scope(client, { setting: 'my.tenant' }).run('acme', (c) => c.find())).toBe('row')
    expect(client.calls).toEqual(['set my.tenant=acme', 'query', 'batch'])
  })

  it.each([undefined, null, ''])('refuses tenant %j before touching the database', async (tenant) => {
    const client = fakeClient()
    await expect(scope(client, true).run(tenant, (c) => c.find())).rejects.toThrow(StoreRlsError)
    expect(client.calls).toEqual([])
  })

  it('an unknown key runs no query; a row without a tenant is an error, not a miss', async () => {
    const client = fakeClient()
    expect(await scope(client, true).byKey('t', 'id', '__proto__', (c) => c.find(), 'none')).toBe('none')
    expect(client.calls).toEqual([])
    await expect(scope(fakeClient([null]), true).byKey('t', 'id', 'x', (c) => c.find(), 'none')).rejects.toThrow(StoreRlsError)
  })

  it('refuses an invalid setting, a sweep, and a client without raw queries', async () => {
    expect(() => scope(fakeClient(), { setting: "x' or" })).toThrow(TypeError)
    expect(() => scope(fakeClient(), true).refuse('all')).toThrow(StoreRlsError)
    const bare = { find: async () => 'row' } as unknown as Fake
    await expect(scope(bare, true).run('acme', (c) => c.find())).rejects.toThrow(TypeError)
  })

  it('ships identical in every store package', () => {
    const at = (name: string) => readFileSync(new URL(`../../${name}-prisma/src/tenant-scope.ts`, import.meta.url), 'utf8')
    expect(at('permissions')).toBe(at('teams'))
    expect(at('auth')).toBe(at('teams'))
  })
})
