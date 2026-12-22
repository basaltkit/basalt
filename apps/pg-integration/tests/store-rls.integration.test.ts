import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PrismaPg } from '@prisma/adapter-pg'
import { ApiKeys } from '@basaltkit/auth'
import { prismaAuthStores } from '@basaltkit/auth-prisma'
import { prismaAccessStore } from '@basaltkit/permissions-prisma'
import { rlsPolicySql, tenantLookupSql } from '@basaltkit/prisma'
import { Teams } from '@basaltkit/teams'
import { prismaTeamsStores } from '@basaltkit/teams-prisma'

// The `rls` option of the *-prisma stores against real PostgreSQL policies.
// The application role is a plain LOGIN role and the tables are owned by a
// third one, as in a real deployment. Policies are removed afterwards: other
// suites of this app use the same tables.
const url = process.env['TEST_DATABASE_URL']
const APP = 'basalt_store_rls_app'
const OWNER = 'basalt_store_rls_owner'
const TENANT_TABLES = ['team_memberships', 'team_invitations', 'auth_api_keys']
const SCOPE_TABLES = ['perm_user_roles', 'perm_user_permissions', 'perm_role_permissions', 'perm_temporary_grants', 'perm_delegations']
const LOOKUPS = [
  { table: 'team_memberships', tenantColumn: 'tenantId', keys: ['userId'] },
  { table: 'team_invitations', tenantColumn: 'tenantId', keys: ['id', 'token'] },
  { table: 'auth_api_keys', tenantColumn: 'tenantId', keys: ['id', 'hash', 'previousHash', 'userId', 'serviceId'] },
  { table: 'perm_temporary_grants', tenantColumn: 'scope', keys: ['id'] },
  { table: 'perm_delegations', tenantColumn: 'scope', keys: ['id'] },
]
const ALL = [...TENANT_TABLES, ...SCOPE_TABLES]
const later = (): number => Date.now() + 60_000

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = any

describe.skipIf(!url)('*-prisma stores with `rls` against real PostgreSQL policies', () => {
  let admin: Client
  let app: Client
  let me = ''
  const each = async (sql: string): Promise<void> => {
    // One statement per call; function bodies hold no semicolon.
    for (const statement of sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)) await admin.$executeRawUnsafe(statement)
  }

  beforeAll(async () => {
    const clientModule: string = '../generated/client/index.js'
    const { PrismaClient } = (await import(clientModule)) as { PrismaClient: new (opts?: unknown) => Client }
    admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) })
    me = (await admin.$queryRawUnsafe('select current_user::text as me'))[0].me
    for (const role of [APP, OWNER]) {
      await admin.$executeRawUnsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} LOGIN PASSWORD '${role}' NOSUPERUSER NOBYPASSRLS; END IF; END $$`)
    }
    await each(`GRANT USAGE, CREATE ON SCHEMA public TO ${OWNER}; GRANT USAGE ON SCHEMA public TO ${APP}; GRANT SELECT, INSERT, UPDATE, DELETE ON ${ALL.join(', ')} TO ${APP}`)
    for (const table of ALL) await admin.$executeRawUnsafe(`ALTER TABLE ${table} OWNER TO ${OWNER}`)
    await each(rlsPolicySql({ tables: TENANT_TABLES, tenantColumn: 'tenantId' }))
    await each(rlsPolicySql({ tables: SCOPE_TABLES, tenantColumn: 'scope' }))
    for (const lookup of LOOKUPS) await each(tenantLookupSql({ ...lookup, owner: OWNER, role: APP }))
    const appUrl = new URL(url!)
    appUrl.username = APP
    appUrl.password = APP
    // One connection: a tenant left set after an operation would show in the next.
    app = new PrismaClient({ adapter: new PrismaPg({ connectionString: appUrl.toString(), max: 1 }) })
  })

  afterAll(async () => {
    if (!admin) return
    for (const { table } of LOOKUPS) await each(`DROP POLICY IF EXISTS basalt_tenant_lookup ON ${table}; DROP FUNCTION IF EXISTS basalt_tenants_of_${table}(text, text)`)
    for (const table of ALL) await each(`DROP POLICY IF EXISTS tenant_isolation ON ${table}; ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY; ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY; ALTER TABLE ${table} OWNER TO "${me}"`)
    for (const role of [APP, OWNER]) await each(`DROP OWNED BY ${role}; DROP ROLE ${role}`)
    await app?.$disconnect()
    await admin.$disconnect()
  })

  beforeEach(async () => {
    await admin.$executeRawUnsafe(`TRUNCATE ${ALL.join(', ')}`)
  })

  const invitation = (id: string, tenantId: string) => ({ id, tenantId, email: 'x@corp.test', role: 'member', token: `t-${id}`, expiresAt: later() })
  const key = (id: string, tenantId: string | undefined, extra = {}) => ({ id, name: id, prefix: 'mk', hash: `h-${id}`, scopes: ['*'], createdAt: Date.now(), ...(tenantId ? { tenantId } : {}), ...extra })

  it('baseline: without `rls` the policies hide every row and refuse every write', async () => {
    const plain = prismaTeamsStores(app)
    await prismaTeamsStores(app, { rls: true }).memberships.add({ tenantId: 'acme', userId: 'u1', role: 'owner', createdAt: 1 })
    expect(await plain.memberships.list('acme')).toEqual([])
    await expect(plain.memberships.add({ tenantId: 'acme', userId: 'u2', role: 'member', createdAt: 1 })).rejects.toThrow()
  })

  it('memberships: full life cycle, and one user across tenants', async () => {
    const { memberships } = prismaTeamsStores(app, { rls: true })
    await memberships.add({ tenantId: 'acme', userId: 'u1', role: 'owner', createdAt: 2 })
    await memberships.add({ tenantId: 'globex', userId: 'u1', role: 'member', createdAt: 1 })
    await memberships.add({ tenantId: 'globex', userId: 'u2', role: 'owner', createdAt: 1 })
    await memberships.setRole('globex', 'u1', 'admin')
    expect((await memberships.find('globex', 'u1'))?.role).toBe('admin')
    expect((await memberships.list('acme')).map((m) => m.userId)).toEqual(['u1'])
    expect((await memberships.listForUser('u1')).map((m) => m.tenantId)).toEqual(['globex', 'acme'])
    expect(await memberships.listForUser('constructor')).toEqual([])
    await memberships.remove('acme', 'u1')
    expect(await memberships.find('acme', 'u1')).toBeNull()
  })

  it('invitations: found by token, accepted once under concurrency, through Teams', async () => {
    const stores = prismaTeamsStores(app, { rls: true })
    await stores.invitations.create(invitation('i1', 'acme'))
    expect((await stores.invitations.findByToken('t-i1'))?.tenantId).toBe('acme')
    expect(await stores.invitations.findByToken('nope')).toBeNull()
    const raced = await Promise.all(Array.from({ length: 8 }, () => stores.invitations.markAccepted('i1', Date.now())))
    expect(raced.filter(Boolean)).toHaveLength(1)

    const teams = new Teams({ memberships: stores.memberships, invitations: stores.invitations })
    const { token } = await teams.invite({ tenantId: 'globex', email: 'new@corp.test', role: 'member' })
    expect(await teams.accept(token, 'u9', 'new@corp.test')).toMatchObject({ tenantId: 'globex', userId: 'u9' })
    await stores.invitations.create(invitation('i2', 'acme'))
    await stores.invitations.revoke('i2', Date.now())
    expect(await stores.invitations.listPending('acme')).toEqual([])
  })

  it('API keys: verified by hash, rotated, listed and revoked across the tenants of a user', async () => {
    const { apiKeys } = prismaAuthStores(app, { rls: true })
    await apiKeys.create(key('k1', 'acme', { userId: 'u1' }))
    await apiKeys.create(key('k2', 'globex', { userId: 'u1' }))
    await apiKeys.create(key('k3', 'globex', { serviceId: 's1' }))
    expect((await apiKeys.findByHash('h-k1'))?.tenantId).toBe('acme')
    await apiKeys.update('k1', { hash: 'new', previousHash: 'h-k1' }, { ifHash: 'h-k1' })
    expect((await apiKeys.findByHash('h-k1'))?.id).toBe('k1')
    expect((await apiKeys.findByHash('new'))?.id).toBe('k1')
    expect(await apiKeys.update('k1', { name: 'x' }, { ifHash: 'h-k1' })).toBeNull()
    expect((await apiKeys.list({ userId: 'u1' })).map((k) => k.id).sort()).toEqual(['k1', 'k2'])
    expect((await apiKeys.list({ tenantId: 'globex' })).map((k) => k.id).sort()).toEqual(['k2', 'k3'])
    expect((await apiKeys.list({ serviceId: 's1' })).map((k) => k.id)).toEqual(['k3'])
    await apiKeys.touch('k1', 5)
    expect((await apiKeys.findById('k1'))?.lastUsedAt).toBe(5)
    await apiKeys.revoke('k2', Date.now())
    expect((await apiKeys.list({ userId: 'u1' })).map((k) => k.id)).toEqual(['k1'])

    const service = new ApiKeys({ store: apiKeys })
    const { key: secret } = await service.issue({ name: 'ci', tenantId: 'acme', scopes: ['a:read'] })
    expect(await service.verify(secret)).toMatchObject({ tenantId: 'acme' })
  })

  it('refuses what no tenant could read or what would sweep every tenant', async () => {
    const { apiKeys } = prismaAuthStores(app, { rls: true })
    const refused = { code: 'STORE_RLS_TENANT_REQUIRED' }
    await expect(apiKeys.create(key('k1', undefined))).rejects.toMatchObject(refused)
    await expect(apiKeys.list({})).rejects.toMatchObject(refused)
    // Written before the policies: failing beats reporting that a user has no keys left.
    await prismaAuthStores(admin).apiKeys.create(key('old', undefined, { userId: 'u1' }))
    await expect(apiKeys.list({ userId: 'u1' })).rejects.toMatchObject(refused)
    const access = prismaAccessStore(app, { rls: true })
    await expect(access.temporaryGrants.all()).rejects.toMatchObject(refused)
    await expect(access.delegations.pruneExpired()).rejects.toMatchObject(refused)
  })

  it('permissions: roles, grants, temporary grants and delegations, per scope and globally', async () => {
    const { store, temporaryGrants, delegations } = prismaAccessStore(app, { rls: true })
    for (const scope of ['acme', 'globex', 'global']) {
      await store.assignRole('u1', `r-${scope}`, scope)
      await store.grantToRole(`r-${scope}`, ['a', 'b'], scope)
    }
    expect(await store.getUserRoles('u1', 'acme')).toEqual(['r-acme'])
    expect(await store.getUserRoles('u1', 'global')).toEqual(['r-global'])
    await store.revokeFromRole('r-acme', ['a'], 'acme')
    expect(await store.getRolePermissions('r-acme', 'acme')).toEqual(['b'])
    await store.grantToUser('u2', ['c'], 'acme')
    expect(await store.getUserPermissions('u2', 'acme')).toEqual(['c'])
    expect((await store.listUsers('acme')).sort()).toEqual(['u1', 'u2'])
    await store.removeRole('u1', 'r-acme', 'acme')
    expect(await store.getUserRoles('u1', 'acme')).toEqual([])

    await temporaryGrants.add({ id: 'g1', userId: 'u1', permissions: ['x'], scope: 'acme', expiresAt: later() })
    expect(await temporaryGrants.activeFor('u1', 'acme', Date.now())).toHaveLength(1)
    await temporaryGrants.revoke('g1')
    expect(await temporaryGrants.activeFor('u1', 'acme', Date.now())).toHaveLength(0)
    await delegations.add({ id: 'd1', fromUserId: 'u1', toUserId: 'u2', permissions: ['x'], scope: 'acme', createdAt: 1 })
    expect(await delegations.activeTo('u2', 'acme', Date.now())).toHaveLength(1)
    expect(await delegations.activeFrom('u1', 'globex', Date.now())).toHaveLength(0)
    await delegations.revoke('d1')
    expect(await delegations.activeTo('u2', 'acme', Date.now())).toHaveLength(0)
  })

  it('the database refuses a row written for another tenant, and leaks no setting between operations', async () => {
    const { memberships } = prismaTeamsStores(app, { rls: true })
    await memberships.add({ tenantId: 'acme', userId: 'u1', role: 'owner', createdAt: 1 })
    expect(await app.teamMembership.findMany()).toEqual([])
    await expect(app.$transaction([
      app.$executeRawUnsafe(`select set_config('app.tenant_id', 'globex', true)`),
      app.teamMembership.create({ data: { tenantId: 'acme', userId: 'intruder', role: 'owner', createdAt: new Date() } }),
    ])).rejects.toThrow()
  })

  it('inside an open transaction it puts the previous tenant back', async () => {
    const setting = `select current_setting('app.tenant_id', true) as value`
    await app.$transaction(async (tx: Client) => {
      await tx.$executeRawUnsafe(`select set_config('app.tenant_id', 'acme', true)`)
      await prismaTeamsStores(tx, { rls: true }).memberships.add({ tenantId: 'globex', userId: 'u1', role: 'owner', createdAt: 1 })
      expect((await tx.$queryRawUnsafe(setting))[0].value).toBe('acme')
    })
    expect(await prismaTeamsStores(app, { rls: true }).memberships.list('globex')).toHaveLength(1)
  })

  it('the lookup answers declared keys only, and only to the granted role', async () => {
    await prismaTeamsStores(app, { rls: true }).invitations.create(invitation('i1', 'acme'))
    const ask = (key: string, value: string) => app.$queryRawUnsafe('select * from basalt_tenants_of_team_invitations($1, $2)', key, value)
    expect(await ask('id', 'i1')).toEqual([{ tenant_id: 'acme' }])
    expect(await ask('email', 'x@corp.test')).toEqual([])
    const [{ open }] = await admin.$queryRawUnsafe(`select has_function_privilege('public', 'basalt_tenants_of_team_invitations(text, text)', 'execute') as open`)
    expect(open).toBe(false)
  })
})
