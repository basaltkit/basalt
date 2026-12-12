import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { openPermissionsDatabase, SqliteAccessStore, sqliteAccessStore } from '../src/index.js'

describe('SqliteAccessStore', () => {
  it('assigns roles (as a set), scoped, and removes them', async () => {
    const store = new SqliteAccessStore(openPermissionsDatabase())
    await store.assignRole('u1', 'admin', 't1')
    await store.assignRole('u1', 'editor', 't1')
    await store.assignRole('u1', 'admin', 't1') // re-assign is a no-op
    await store.assignRole('u1', 'viewer', 't2') // different scope

    expect(await store.getUserRoles('u1', 't1')).toEqual(['admin', 'editor'])
    expect(await store.getUserRoles('u1', 't2')).toEqual(['viewer'])
    expect(await store.getUserRoles('u2', 't1')).toEqual([])

    await store.removeRole('u1', 'admin', 't1')
    expect(await store.getUserRoles('u1', 't1')).toEqual(['editor'])
    await store.removeRole('u1', 'ghost', 't1') // no-op
    expect(await store.getUserRoles('u1', 't1')).toEqual(['editor'])
  })

  it('grants permissions to roles and users (deduped, scoped)', async () => {
    const store = new SqliteAccessStore(openPermissionsDatabase())
    await store.grantToRole('admin', ['projects:read', 'projects:write'], 't1')
    await store.grantToRole('admin', ['projects:write', 'projects:delete'], 't1') // overlap deduped
    expect(await store.getRolePermissions('admin', 't1')).toEqual(['projects:read', 'projects:write', 'projects:delete'])
    expect(await store.getRolePermissions('admin', 't2')).toEqual([])

    await store.grantToUser('u1', ['billing:read'], 't1')
    await store.grantToUser('u1', ['billing:read'], 't1') // dedup
    expect(await store.getUserPermissions('u1', 't1')).toEqual(['billing:read'])
    expect(await store.getUserPermissions('u1', 't2')).toEqual([])
  })
})

describe('sqliteAccessStore + durability', () => {
  const dir = mkdtempSync(join(tmpdir(), 'basalt-perms-'))
  const file = join(dir, 'permissions.db')
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('bundles the store named for permissionsPlugin', () => {
    expect(sqliteAccessStore().store).toBeInstanceOf(SqliteAccessStore)
  })

  it('accepts an existing DatabaseSync and migrates it', async () => {
    const db = openPermissionsDatabase()
    const p = sqliteAccessStore(db)
    expect(p.db).toBe(db)
    await p.store.assignRole('u1', 'admin', 't1')
    expect(await new SqliteAccessStore(db).getUserRoles('u1', 't1')).toEqual(['admin'])
  })

  it('survives a process restart', async () => {
    const first = sqliteAccessStore(file)
    await first.store.assignRole('u1', 'admin', 't1')
    await first.store.grantToRole('admin', ['projects:*'], 't1')
    first.db.close()
    const second = sqliteAccessStore(file)
    expect(await second.store.getUserRoles('u1', 't1')).toEqual(['admin'])
    expect(await second.store.getRolePermissions('admin', 't1')).toEqual(['projects:*'])
    second.db.close()
  })
})

// FA-070 / I5: a multi-permission grant ran one autocommitted INSERT per
// permission, so a failure part-way left the earlier ones granted.
describe('grants are all-or-nothing (FA-070/I5)', () => {
  it('grantToRole: a failing permission rolls back the ones before it', async () => {
    const store = new SqliteAccessStore(openPermissionsDatabase())
    await expect(
      store.grantToRole('editor', ['posts.read', Symbol('bad') as unknown as string], 'acme'),
    ).rejects.toThrow()
    expect(await store.getRolePermissions('editor', 'acme')).toEqual([])
    await store.grantToRole('editor', ['posts.read', 'posts.write'], 'acme')
    expect((await store.getRolePermissions('editor', 'acme')).sort()).toEqual(['posts.read', 'posts.write'])
  })

  it('grantToUser: same', async () => {
    const store = new SqliteAccessStore(openPermissionsDatabase())
    await expect(store.grantToUser('u1', ['a', Symbol('bad') as unknown as string], 'acme')).rejects.toThrow()
    expect(await store.getUserPermissions('u1', 'acme')).toEqual([])
  })
})

describe('SqliteAccessStore.listUsers', () => {
  it('lists distinct holders of a role or a direct grant in one scope', async () => {
    const store = new SqliteAccessStore(openPermissionsDatabase())
    await store.assignRole('u1', 'admin', 's')
    await store.grantToUser('u1', ['x:y'], 's')
    await store.grantToUser('u2', ['x:y'], 's')
    await store.assignRole('u3', 'admin', 'other')
    expect((await store.listUsers('s')).sort()).toEqual(['u1', 'u2'])
    expect(await store.listUsers('s', { role: 'admin' })).toEqual(['u1'])
    expect(await store.listUsers('s', { role: 'ghost' })).toEqual([])
  })
})

describe('SqliteAccessStore.revokeFromRole (BK-U15)', () => {
  it('takes only the named permissions from the role, in that scope', async () => {
    const store = new SqliteAccessStore(openPermissionsDatabase())
    await store.grantToRole('editor', ['a:read', 'a:write', 'a:delete'], 't1')
    await store.grantToRole('editor', ['a:write'], 't2')
    await store.revokeFromRole('editor', ['a:write', 'a:delete', 'a:ghost'], 't1')
    expect(await store.getRolePermissions('editor', 't1')).toEqual(['a:read'])
    expect(await store.getRolePermissions('editor', 't2')).toEqual(['a:write'])
  })
})

