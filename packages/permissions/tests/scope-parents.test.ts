import { describe, expect, it } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import { definePolicy, Gate, GLOBAL_SCOPE, MemoryAccessStore, PermissionDeniedError } from '../src/index.js'

/**
 * BK-U16 · A role assigned on `unit:faculty` did not hold on a department of
 * that faculty: the Gate only read the request scope and the global one.
 */
const tree: Record<string, string[]> = {
  'unit:dept': ['unit:faculty', 'unit:university'],
  'unit:faculty': ['unit:university'],
}

const setup = async (calls: string[] = []) => {
  const store = new MemoryAccessStore()
  await store.grantToRole('coordinator', ['curriculum:manage'], GLOBAL_SCOPE)
  await store.assignRole('ana', 'coordinator', 'unit:faculty')
  const gate = new Gate({
    store,
    inheritGlobalRolePermissions: ['coordinator'],
    scopeParents: (scope) => {
      calls.push(scope)
      return tree[scope] ?? []
    },
  })
  return { store, gate }
}

describe('Gate scopeParents', () => {
  it('a role held on an ancestor holds below it, not above or beside it', async () => {
    const { gate } = await setup()
    const ana = { id: 'ana' }
    expect(await gate.canIn(ana, 'curriculum:manage', 'unit:faculty')).toBe(true)
    expect(await gate.canIn(ana, 'curriculum:manage', 'unit:dept')).toBe(true)
    expect(await gate.canIn(ana, 'curriculum:manage', 'unit:university')).toBe(false)
    expect(await gate.canIn(ana, 'curriculum:manage', 'unit:other')).toBe(false)
    await expect(gate.authorizeIn(ana, 'curriculum:manage', 'unit:university')).rejects.toBeInstanceOf(PermissionDeniedError)
  })

  it('can() walks the ancestors of the request scope', async () => {
    const { store } = await setup()
    const gate = new Gate({ store, inheritGlobalRolePermissions: true, scope: () => 'unit:dept', scopeParents: (s) => tree[s] ?? [] })
    expect(await gate.can({ id: 'ana' }, 'curriculum:manage')).toBe(true)
  })

  it('asks once per scope per request', async () => {
    const calls: string[] = []
    const { gate } = await setup(calls)
    await runWithContext({}, async () => {
      await gate.canIn({ id: 'ana' }, 'curriculum:manage', 'unit:dept')
      await gate.canIn({ id: 'ana' }, 'curriculum:approve', 'unit:dept')
    })
    expect(calls).toEqual(['unit:dept'])
  })

  it('describeAccess({ scope }) reports what canIn() honours', async () => {
    const { gate } = await setup()
    const report = await gate.describeAccess({ id: 'ana' }, { scope: 'unit:dept' })
    expect(report.permissions).toContain('curriculum:manage')
    expect(report.roles).toEqual(['coordinator'])
    expect(report.grants).toContainEqual({ permission: 'curriculum:manage', source: 'role', scope: 'unit:faculty', role: 'coordinator' })
    expect((await gate.describeAccess({ id: 'ana' }, { scope: 'unit:university' })).permissions).toEqual([])
  })

  it('refuses a malformed answer', async () => {
    const gate = new Gate({ store: new MemoryAccessStore(), scopeParents: () => [''] as never })
    await expect(gate.canIn({ id: 'x' }, 'a:b', 'unit:x')).rejects.toThrow(/scopeParents/)
  })
})

describe('policies with multi-segment actions', () => {
  it('curriculum:plan:approve reaches the plan:approve check', async () => {
    const gate = new Gate({
      store: new MemoryAccessStore(),
      policies: [definePolicy<{ owner: string }>('curriculum', { 'plan:approve': (user, plan) => plan.owner === user.id })],
    })
    expect(await gate.can({ id: 'u1' }, 'curriculum:plan:approve', { owner: 'u1' })).toBe(true)
    expect(await gate.can({ id: 'u2' }, 'curriculum:plan:approve', { owner: 'u1' })).toBe(false)
  })
})
