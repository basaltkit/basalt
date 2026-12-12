import { describe, expect, it } from 'vitest'
import { Teams, type RoleAssigner } from '../src/index.js'

/**
 * BK-U08 · `access` mirrored every team role under its own name: team `admin`
 * became permission role `admin`, with no grants, beside the app's real role.
 */
const recorder = () => {
  const calls: string[] = []
  const access: RoleAssigner = {
    assignRole: async (user, role, scope) => void calls.push(`+${user}:${role}@${scope}`),
    removeRole: async (user, role, scope) => void calls.push(`-${user}:${role}@${scope}`),
  }
  return { calls, access }
}

describe('Teams mirrorRoles', () => {
  it('mirrors under the same name by default', async () => {
    const { calls, access } = recorder()
    const teams = new Teams({ access })
    await teams.addMember('acme', 'u1', 'admin')
    expect(calls).toEqual(['+u1:admin@acme'])
  })

  it('renames, skips (false) and keeps unlisted roles', async () => {
    const { calls, access } = recorder()
    const teams = new Teams({ access, mirrorRoles: { admin: 'institution_admin', member: false } })
    await teams.addMember('acme', 'u1', 'admin')
    await teams.addMember('acme', 'u2', 'member')
    await teams.addMember('acme', 'u3', 'owner')
    await teams.changeRole('acme', 'u1', 'member')
    await teams.removeMember('acme', 'u3').catch(() => undefined) // last owner: refused, nothing mirrored
    expect(calls).toEqual(['+u1:institution_admin@acme', '+u3:owner@acme', '-u1:institution_admin@acme'])
  })

  it('false mirrors nothing', async () => {
    const { calls, access } = recorder()
    const teams = new Teams({ access, mirrorRoles: false })
    await teams.addMember('acme', 'u1', 'owner')
    await teams.removeMember('acme', 'u1').catch(() => undefined)
    await teams.addMember('acme', 'u2', 'owner')
    expect(calls).toEqual([])
  })

  it('refuses a map value that is not a role name or false', () => {
    expect(() => new Teams({ mirrorRoles: { admin: '' } })).toThrow(/mirrorRoles\.admin/)
  })
})
