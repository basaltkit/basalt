import { describe, expect, it } from 'vitest'
import { Gate, GLOBAL_SCOPE, MemoryAccessStore, MemoryDelegationStore, MemoryTemporaryGrantStore, type AccessStore } from '../src/index.js'

const build = (options: { scope?: string; roleCatalog?: Record<string, string[]> } = {}) => {
  let t = 1000
  const store = new MemoryAccessStore()
  const temporaryGrants = new MemoryTemporaryGrantStore()
  const delegations = new MemoryDelegationStore()
  const gate = new Gate({
    store,
    temporaryGrants,
    delegations,
    scope: () => options.scope ?? GLOBAL_SCOPE,
    now: () => t,
    ...(options.roleCatalog ? { roleCatalog: options.roleCatalog } : {}),
  })
  return { gate, store, setNow: (n: number) => (t = n) }
}

const sorted = (ids: string[]) => [...ids].sort()

describe('usersWithPermission', () => {
  it('finds holders through roles, direct grants, wildcards and the role catalogue', async () => {
    const { gate, store } = build({ roleCatalog: { owner: ['*'] } })
    await store.grantToRole('manager', ['members:*'], GLOBAL_SCOPE)
    await store.assignRole('ana', 'manager', GLOBAL_SCOPE)
    await store.grantToUser('rui', ['members:decide'], GLOBAL_SCOPE)
    await store.assignRole('eva', 'owner', GLOBAL_SCOPE)
    await store.grantToUser('zé', ['reports:read'], GLOBAL_SCOPE)
    await store.assignRole('sem', 'viewer', GLOBAL_SCOPE)

    expect(sorted(await gate.usersWithPermission('members:decide'))).toEqual(['ana', 'eva', 'rui'])
    // Every holder is one can() agrees with.
    for (const id of ['ana', 'eva', 'rui']) expect(await gate.can({ id }, 'members:decide')).toBe(true)
    for (const id of ['zé', 'sem']) expect(await gate.can({ id }, 'members:decide')).toBe(false)
  })

  it('counts live temporary grants and delegations, and drops them once expired', async () => {
    const { gate, store, setNow } = build()
    await store.grantToUser('boss', ['invoices:approve'], GLOBAL_SCOPE)
    await gate.grantTemporarily('temp', ['invoices:approve'], { ttlMs: 500, scope: GLOBAL_SCOPE })
    await gate.delegate({ from: 'boss', to: 'deputy', permissions: ['invoices:*'], scope: GLOBAL_SCOPE, expiresAt: 1500 })

    expect(sorted(await gate.usersWithPermission('invoices:approve'))).toEqual(['boss', 'deputy', 'temp'])
    setNow(2000)
    expect(await gate.usersWithPermission('invoices:approve')).toEqual(['boss'])
  })

  it('reads the given (or current) scope plus the global one, never another tenant', async () => {
    const { gate, store } = build({ scope: 't1' })
    await store.grantToUser('local', ['docs:read'], 't1')
    await store.grantToUser('platform', ['docs:read'], GLOBAL_SCOPE)
    await store.grantToUser('elsewhere', ['docs:read'], 't2')

    expect(sorted(await gate.usersWithPermission('docs:read'))).toEqual(['local', 'platform'])
    expect(sorted(await gate.usersWithPermission('docs:read', { scope: 't2' }))).toEqual(['elsewhere', 'platform'])
  })

  it('validates its input and explains a store without listUsers', async () => {
    const { gate } = build()
    await expect(gate.usersWithPermission('bad perm')).rejects.toThrow(TypeError)
    // A store written before listUsers existed: every other check still works.
    const inner = new MemoryAccessStore()
    const old: AccessStore = {
      getUserRoles: (u, s) => inner.getUserRoles(u, s),
      getUserPermissions: (u, s) => inner.getUserPermissions(u, s),
      getRolePermissions: (r, s) => inner.getRolePermissions(r, s),
      assignRole: (u, r, s) => inner.assignRole(u, r, s),
      removeRole: (u, r, s) => inner.removeRole(u, r, s),
      grantToRole: (r, p, s) => inner.grantToRole(r, p, s),
      grantToUser: (u, p, s) => inner.grantToUser(u, p, s),
    }
    const legacy = new Gate({ store: old, scope: () => GLOBAL_SCOPE })
    await old.grantToUser('u', ['docs:read'], GLOBAL_SCOPE)
    expect(await legacy.can({ id: 'u' }, 'docs:read')).toBe(true)
    await expect(legacy.usersWithPermission('docs:read')).rejects.toThrow(/does not implement listUsers/)
    await expect(legacy.usersWithRole('admin')).rejects.toThrow(/does not implement listUsers/)
  })
})

describe('usersWithRole', () => {
  it('lists the holders of a role in the scope and globally', async () => {
    const { gate, store } = build({ scope: 't1' })
    await store.assignRole('a', 'owner', 't1')
    await store.assignRole('b', 'owner', GLOBAL_SCOPE)
    await store.assignRole('c', 'owner', 't2')
    await store.assignRole('d', 'member', 't1')

    expect(sorted(await gate.usersWithRole('owner'))).toEqual(['a', 'b'])
    expect(sorted(await gate.usersWithRole('owner', { scope: 't2' }))).toEqual(['b', 'c'])
    await store.removeRole('a', 'owner', 't1')
    expect(await gate.usersWithRole('owner')).toEqual(['b'])
  })
})

describe('MemoryAccessStore.listUsers', () => {
  it('lists distinct holders of a role or a direct grant in one scope', async () => {
    const store = new MemoryAccessStore()
    await store.assignRole('u1', 'admin', 's')
    await store.grantToUser('u1', ['x:y'], 's')
    await store.grantToUser('u2', ['x:y'], 's')
    await store.assignRole('u3', 'admin', 'other')
    expect(sorted(await store.listUsers('s'))).toEqual(['u1', 'u2'])
    expect(await store.listUsers('s', { role: 'admin' })).toEqual(['u1'])
    expect(await store.listUsers('s', { role: 'ghost' })).toEqual([])
  })
})
