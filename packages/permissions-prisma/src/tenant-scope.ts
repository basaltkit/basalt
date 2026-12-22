/**
 * Row-level security for a store that receives the tenant as an argument.
 *
 * `tenancyExtension({ rls: true })` takes the tenant from the request context.
 * These stores run before there is one (an invitation token or an API key is
 * what identifies the tenant), so each operation names its own tenant: the
 * setting the policies read is set on the connection of that operation only.
 *
 * The same file ships in every `*-prisma` store package that supports it.
 */

export interface StoreRlsOptions {
  /** PostgreSQL setting the policies read — the one given to `rlsPolicySql`. Default: 'app.tenant_id'. */
  setting?: string
}

/** The operation cannot run under RLS: no tenant to set, or the database is not set up for it. */
export class StoreRlsError extends Error {
  readonly code = 'STORE_RLS_TENANT_REQUIRED'

  constructor(pkg: string, detail: string) {
    super(`${pkg}: ${detail}`)
    this.name = 'StoreRlsError'
  }
}

const SETTING = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/
const SET = 'select set_config($1, $2, true)'

/* eslint-disable @typescript-eslint/no-explicit-any */
interface RawClient {
  $connect?: unknown
  $transaction?: (work: any) => Promise<any>
  $executeRawUnsafe?: (sql: string, ...params: unknown[]) => Promise<unknown>
  $queryRawUnsafe?: (sql: string, ...params: unknown[]) => Promise<any>
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export class TenantScope<C> {
  /** Off by default: without it every method below runs the operation on the client as it is. */
  readonly enabled: boolean
  private readonly setting: string

  constructor(
    private readonly pkg: string,
    private readonly source: () => C,
    options: boolean | StoreRlsOptions | undefined,
  ) {
    this.enabled = options !== undefined && options !== false
    this.setting = (typeof options === 'object' ? options.setting : undefined) ?? 'app.tenant_id'
    if (!SETTING.test(this.setting)) {
      throw new TypeError(`${pkg}: invalid \`rls.setting\` "${this.setting}" — must be a namespaced setting like "app.tenant_id".`)
    }
  }

  /**
   * Runs ONE query as `tenantId`. `query` must return the delegate's own
   * promise, not an async wrapper: Prisma only batches its own promises.
   */
  async run<R>(tenantId: string | null | undefined, query: (client: C) => Promise<R>): Promise<R> {
    const client = this.source()
    if (!this.enabled) return query(client)
    if (typeof tenantId !== 'string' || tenantId === '') {
      throw new StoreRlsError(this.pkg, 'with `rls` every row belongs to a tenant, and this operation names none.')
    }
    const raw = this.raw(client)
    // Prisma's transaction client also has a `$transaction`, which would open a
    // second one on another connection. Only a full client can `$connect`.
    if (typeof raw.$transaction === 'function' && typeof raw.$connect === 'function') {
      const results = await raw.$transaction([raw.$executeRawUnsafe(SET, this.setting, tenantId), query(client)])
      return results[1] as R
    }
    // Already inside a transaction, which may belong to another tenant: put its setting back.
    const [before] = (await raw.$queryRawUnsafe('select current_setting($1, true) as value', this.setting)) as { value: string | null }[]
    await raw.$executeRawUnsafe(SET, this.setting, tenantId)
    const result = await query(client)
    await raw.$executeRawUnsafe(SET, this.setting, before?.value ?? '')
    return result
  }

  /**
   * The tenants of the rows whose `key` column equals `value`, from the
   * function `tenantLookupSql` (@basaltkit/prisma) generates for `table`.
   * It returns tenant ids and nothing else; the rows are then read as each tenant.
   */
  async tenantsOf(table: string, key: string, value: string): Promise<string[]> {
    const rows = (await this.raw(this.source()).$queryRawUnsafe(
      `select tenant_id from "basalt_tenants_of_${table}"($1, $2)`,
      key,
      value,
    )) as { tenant_id: string | null }[]
    return rows.map(({ tenant_id }) => {
      if (tenant_id === null) {
        throw new StoreRlsError(this.pkg, `"${table}" has a matching row without a tenant, which no tenant can read.`)
      }
      return tenant_id
    })
  }

  /** Reads or writes by a unique key other than the tenant: finds the tenant, then runs `query` as it. */
  async byKey<R>(table: string, key: string, value: string, query: (client: C) => Promise<R>, missing: R): Promise<R> {
    if (!this.enabled) return query(this.source())
    const [tenantId] = await this.tenantsOf(table, key, value)
    return tenantId === undefined ? missing : this.run(tenantId, query)
  }

  /** For operations that sweep every tenant, which RLS rules out. */
  refuse(operation: string): void {
    if (this.enabled) {
      throw new StoreRlsError(this.pkg, `${operation} reads every tenant and cannot run with \`rls\`. Run it as a maintenance role, with a store built without \`rls\`.`)
    }
  }

  private raw(client: C): Required<Pick<RawClient, '$executeRawUnsafe' | '$queryRawUnsafe'>> & RawClient {
    const raw = client as RawClient
    if (typeof raw.$executeRawUnsafe !== 'function' || typeof raw.$queryRawUnsafe !== 'function') {
      throw new TypeError(`${this.pkg}: \`rls\` needs a real PrismaClient ($executeRawUnsafe and $queryRawUnsafe).`)
    }
    return raw as Required<Pick<RawClient, '$executeRawUnsafe' | '$queryRawUnsafe'>> & RawClient
  }
}
