import { describe, expect, it } from 'vitest'
import { tenantLookupName, tenantLookupSql } from '../src/index.js'

const base = { table: 'team_invitations', keys: ['id', 'token'], tenantColumn: 'tenantId', role: 'app', owner: 'migrator' }

describe('tenantLookupSql', () => {
  it('returns tenant ids only, one indexed branch per key', () => {
    const sql = tenantLookupSql(base)
    expect(tenantLookupName('team_invitations')).toBe('basalt_tenants_of_team_invitations')
    expect(sql).toContain('RETURNS TABLE (tenant_id text)')
    expect(sql.match(/SELECT t\./g)).toHaveLength(2)
    expect(sql).toContain(`WHERE p_key = 'token' AND t."token" = p_value`)
  })

  it('is executable by the granted role only, and opens SELECT to the owner only', () => {
    const sql = tenantLookupSql({ ...base, role: ['app', 'worker'] })
    expect(sql).toContain('FROM PUBLIC;')
    expect(sql.match(/GRANT EXECUTE/g)).toHaveLength(2)
    expect(sql).toContain('FOR SELECT TO "migrator" USING (true)')
    expect(sql).toContain('SET search_path = pg_catalog, pg_temp')
  })

  it.each([
    ['table', { table: 'a"; drop table x' }],
    ['key', { keys: ["id' OR true"] }],
    ['role', { role: 'app; x' }],
    ['owner', { owner: 'a b' }],
    ['schema', { schema: 'p.q' }],
  ])('refuses an unsafe %s', (_, patch) => {
    expect(() => tenantLookupSql({ ...base, ...patch })).toThrow(/Invalid/)
  })

  it('refuses no keys, no role, and an owner that is also the caller', () => {
    expect(() => tenantLookupSql({ ...base, keys: [] })).toThrow(/keys/)
    expect(() => tenantLookupSql({ ...base, role: [] })).toThrow(/role/)
    expect(() => tenantLookupSql({ ...base, owner: 'app' })).toThrow(/cannot own/)
  })
})
