/**
 * Finding the tenant of a row from something other than the tenant: the hash of
 * an API key, an invitation token, a user id. Under RLS that query returns
 * nothing, because the tenant it would be scoped to is what it is looking for.
 *
 * {@link tenantLookupSql} generates a `SECURITY DEFINER` function that answers
 * exactly that and returns **tenant ids only**. The `rls` option of the
 * `*-prisma` stores calls it, then reads the row as that tenant, with the
 * policies in force. Same shape as `crossTenantScanSql`, without paging: the
 * caller already holds the key.
 */
import { quoteIdentifier } from './rls.js'

export interface TenantLookupSqlOptions {
  /** Table to look in (unqualified). The function is called `basalt_tenants_of_<table>`. */
  table: string
  /** Columns a caller may look up by. Index each one. Anything else finds nothing. */
  keys: string[]
  /** Column holding the tenant id. Default: 'tenant_id'. */
  tenantColumn?: string
  /** Schema of the table and of the function. Default: 'public'. */
  schema?: string
  /** Role(s) granted EXECUTE — the role the stores connect as. */
  role: string | string[]
  /**
   * Role the function is owned by and runs as: normally the owner of the
   * table. It gets a SELECT policy on the table, because `rlsPolicySql` forces
   * RLS on the owner too; an owner can already lift RLS, so this gives it
   * nothing new. Must not be the role the application connects as.
   */
  owner: string
}

/** Name of the function {@link tenantLookupSql} generates for a table. */
export const tenantLookupName = (table: string): string => `basalt_tenants_of_${table}`

/** Idempotent migration SQL for one tenant lookup. PostgreSQL only. */
export function tenantLookupSql(options: TenantLookupSqlOptions): string {
  if (options.keys.length === 0) throw new Error('tenantLookupSql: `keys` must name at least one column.')
  const roles = (Array.isArray(options.role) ? options.role : [options.role]).map((role) => quoteIdentifier(role, 'role'))
  if (roles.length === 0) throw new Error('tenantLookupSql: `role` must name at least one role.')
  const owner = quoteIdentifier(options.owner, 'owner role')
  if (roles.includes(owner)) {
    throw new Error(`tenantLookupSql: ${owner} cannot own the function and call it — it would read every tenant's rows directly.`)
  }
  const schema = quoteIdentifier(options.schema ?? 'public', 'schema')
  const table = `${schema}.${quoteIdentifier(options.table, 'table')}`
  const fn = `${schema}.${quoteIdentifier(tenantLookupName(options.table), 'function name')}`
  const tenant = quoteIdentifier(options.tenantColumn ?? 'tenant_id', 'tenant column')
  // One branch per column, so each uses its own index.
  const branches = options.keys.map((key) => {
    const column = quoteIdentifier(key, 'key column')
    return `  SELECT t.${tenant}::text FROM ${table} AS t WHERE p_key = '${key}' AND t.${column} = p_value`
  })
  return `-- Returns tenant ids and nothing else. It bypasses row-level security on purpose:
-- keep EXECUTE restricted to the role the stores connect as. See tenantLookupSql().
DROP POLICY IF EXISTS "basalt_tenant_lookup" ON ${table};
CREATE POLICY "basalt_tenant_lookup" ON ${table} FOR SELECT TO ${owner} USING (true);

CREATE OR REPLACE FUNCTION ${fn}(p_key text, p_value text)
RETURNS TABLE (tenant_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $basalt_tenant_lookup$
${branches.join('\n  UNION\n')}
$basalt_tenant_lookup$;

ALTER FUNCTION ${fn}(text, text) OWNER TO ${owner};
REVOKE ALL ON FUNCTION ${fn}(text, text) FROM PUBLIC;
${roles.map((role) => `GRANT EXECUTE ON FUNCTION ${fn}(text, text) TO ${role};`).join('\n')}
`
}
