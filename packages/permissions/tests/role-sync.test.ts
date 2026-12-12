import { describe, expect, it } from 'vitest'
import { createApp, HookBus, runWithContext } from '@basaltkit/core'
import { ACCESS_STORE, type AccessStore, Gate, GATE, GLOBAL_SCOPE, MemoryAccessStore, permissionsPlugin } from '../src/index.js'

/**
 * BK-U15 · Removing a permission from a role in code must remove it from the
 * store: `grantToRole` alone only ever adds, so every holder kept the old grant.
 */
const central = <T>(fn: () => Promise<T>): Promise<T> => runWithContext({}, fn)

describe('Gate.revokeFromRole / syncRole', () => {
  it('revokeFromRole takes the permission away from every holder and emits permission:revoked', async () => {
    const hooks = new HookBus()
    const revoked: unknown[] = []
    hooks.on('permission:revoked', (payload) => void revoked.push(payload))
    const gate = new Gate({ store: new MemoryAccessStore(), hooks })
    await central(async () => {
      await gate.grantToRole('editor', ['doc:read', 'doc:delete'], GLOBAL_SCOPE)
      await gate.assignRole('u1', 'editor', GLOBAL_SCOPE)
      expect(await gate.can({ id: 'u1' }, 'doc:delete')).toBe(true)
      await gate.revokeFromRole('editor', ['doc:delete'], GLOBAL_SCOPE)
      expect(await gate.can({ id: 'u1' }, 'doc:delete')).toBe(false)
      expect(await gate.can({ id: 'u1' }, 'doc:read')).toBe(true)
    })
    expect(revoked).toEqual([{ role: 'editor', permissions: ['doc:delete'], scope: GLOBAL_SCOPE }])
  })

  it('syncRole grants what is missing and revokes the rest, reporting both', async () => {
    const store = new MemoryAccessStore()
    const gate = new Gate({ store })
    await central(async () => {
      await gate.grantToRole('editor', ['doc:read', 'doc:delete'], GLOBAL_SCOPE)
      expect(await gate.syncRole('editor', ['doc:read', 'doc:write'], GLOBAL_SCOPE)).toEqual({
        granted: ['doc:write'],
        revoked: ['doc:delete'],
      })
      expect((await store.getRolePermissions('editor', GLOBAL_SCOPE)).sort()).toEqual(['doc:read', 'doc:write'])
      // idempotent
      expect(await gate.syncRole('editor', ['doc:read', 'doc:write'], GLOBAL_SCOPE)).toEqual({ granted: [], revoked: [] })
      // an empty list empties the role
      expect(await gate.syncRole('editor', [], GLOBAL_SCOPE)).toEqual({ granted: [], revoked: ['doc:read', 'doc:write'] })
    })
  })

  it('refuses a custom store without revokeFromRole instead of pretending', async () => {
    const memory = new MemoryAccessStore()
    const store: AccessStore = {
      getUserRoles: (u, s) => memory.getUserRoles(u, s),
      getUserPermissions: (u, s) => memory.getUserPermissions(u, s),
      getRolePermissions: (r, s) => memory.getRolePermissions(r, s),
      assignRole: (u, r, s) => memory.assignRole(u, r, s),
      removeRole: (u, r, s) => memory.removeRole(u, r, s),
      grantToRole: (r, p, s) => memory.grantToRole(r, p, s),
      grantToUser: (u, p, s) => memory.grantToUser(u, p, s),
    }
    const gate = new Gate({ store })
    await central(async () => {
      await expect(gate.revokeFromRole('editor', ['doc:read'], GLOBAL_SCOPE)).rejects.toThrow(/revokeFromRole/)
      await expect(gate.syncRole('editor', ['doc:read'], GLOBAL_SCOPE)).rejects.toThrow(/revokeFromRole/)
    })
  })
})

describe('ACCESS_STORE (BK-U09)', () => {
  it('resolves to the store the plugin was given', async () => {
    const store = new MemoryAccessStore()
    const app = await createApp({ plugins: [permissionsPlugin({ store })] }).boot()
    expect(app.container.get(ACCESS_STORE)).toBe(store)
    expect(app.container.get(GATE)).toBeInstanceOf(Gate)
    await app.shutdown()
  })
})
