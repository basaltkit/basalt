import { describe, expect, it } from 'vitest'
import { permissionMatches, permitted } from '../src/match.js'

// BK-008 (SmartLand): `platform:*` only covers one more segment; apps granted
// `platform:*:*` to reach `platform:a:b`. A final `**` covers one or more.
describe("a final '**' segment (BK-008)", () => {
  it('covers one or more segments under its prefix', () => {
    expect(permissionMatches('platform:**', 'platform:tenants')).toBe(true)
    expect(permissionMatches('platform:**', 'platform:tenants:read')).toBe(true)
    expect(permissionMatches('platform:**', 'platform:a:b:c:d')).toBe(true)
  })

  it('does not cover the prefix itself or another prefix', () => {
    expect(permissionMatches('platform:**', 'platform')).toBe(false)
    expect(permissionMatches('platform:**', 'platformx:a')).toBe(false)
    expect(permissionMatches('platform:**', 'other:platform:a')).toBe(false)
  })

  it('combines with single-segment wildcards in the prefix', () => {
    expect(permissionMatches('*:reports:**', 'acme:reports:q1:read')).toBe(true)
    expect(permissionMatches('*:reports:**', 'acme:users:q1')).toBe(false)
  })

  it("'**' anywhere but last, or alone, grants nothing", () => {
    expect(permissionMatches('**', 'a')).toBe(false)
    expect(permissionMatches('**:read', 'a:read')).toBe(false)
    expect(permissionMatches('a:**:b', 'a:x:b')).toBe(false)
  })

  it('single-segment wildcards keep their meaning', () => {
    expect(permissionMatches('platform:*', 'platform:a:b')).toBe(false)
    expect(permitted(['platform:*:*'], 'platform:a:b')).toBe(true)
  })
})

import { Gate, MemoryAccessStore, MemoryDelegationStore } from '../src/index.js'

describe("'**' through the Gate", () => {
  const build = () => {
    const store = new MemoryAccessStore()
    const delegations = new MemoryDelegationStore()
    const gate = new Gate({ store, delegations, scope: () => 'global', now: () => 1000 })
    return { gate, store }
  }

  it('a role or direct grant with ** opens every nested permission', async () => {
    const { gate, store } = build()
    await store.grantToUser('admin', ['platform:**'], 'global')
    expect(await gate.can({ id: 'admin' }, 'platform:tenants:suspend')).toBe(true)
    expect(await gate.can({ id: 'admin' }, 'billing:read')).toBe(false)
  })

  it('refuses a misplaced ** at grant time', async () => {
    const { gate } = build()
    await expect(gate.delegate({ from: 'boss', to: 'temp', permissions: ['**:read'] })).rejects.toThrow(/"\*\*" only as the last segment/)
    expect(() => new Gate({ store: new MemoryAccessStore(), scope: () => 'global', roleCatalog: { admin: ['a:**:b'] } })).toThrow(/"\*\*" only last/)
  })

  it('delegations intersect ** exactly (describeAccess)', async () => {
    const { gate, store } = build()
    await store.grantToUser('boss', ['platform:**'], 'global')
    await gate.delegate({ from: 'boss', to: 'temp', permissions: ['platform:tenants:**', 'billing:**'] })
    expect(await gate.can({ id: 'temp' }, 'platform:tenants:a:b')).toBe(true)
    expect(await gate.can({ id: 'temp' }, 'platform:users:a')).toBe(false)
    expect(await gate.can({ id: 'temp' }, 'billing:read')).toBe(false)
    const report = await gate.describeAccess({ id: 'temp' })
    expect(report.permissions).toEqual(['platform:tenants:**'])
  })
})
