import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  provisionTenantSchema,
  schemaUrl,
  tenantSchema,
  type SchemaProvisioner,
  assertSchemaPerTenantSupported,
  canInspect,
  countTenantTables,
  EmptyTenantSchemaError,
} from './schema.js'
import { localPrismaArgs } from './npx.js'

const execFileAsync = promisify(execFile)

export interface TenantMigrationResult {
  tenantId: string
  /** The connection URL used (schema- or database-scoped). */
  url: string
  schema?: string
  ok: boolean
  /** Error message when `ok` is false. */
  error?: string
}

/** How each tenant's migration target is derived. */
export type MigrateTarget =
  | {
      mode: 'schema'
      /** Base connection URL; the `schema` param is set per tenant. */
      url: string
      prefix?: string
      /** When set, runs CREATE SCHEMA IF NOT EXISTS before migrating. */
      provision?: SchemaProvisioner
    }
  | {
      mode: 'database'
      urlFor: (tenantId: string) => string
    }

export type MigrateFn = (info: {
  tenantId: string
  url: string
  schema?: string
  /**
   * The caller holds a lock for this tenant's schema for the whole call (see
   * `MigrateTenantsOptions.schemaLock`), so the migrator may skip Prisma's
   * database-wide advisory lock — `prismaMigrator` then does.
   */
  schemaLocked?: boolean
}) => Promise<void>

export interface MigrateTenantsOptions {
  tenants: string[]
  target: MigrateTarget
  /** Runs the migration for one tenant. Default: prismaMigrator(). */
  migrate?: MigrateFn
  /** Max tenants migrated in parallel. Default: 5. */
  concurrency?: number
  /** Called as each tenant finishes (for progress output). */
  onResult?: (result: TenantMigrationResult) => void
  /**
   * After migrating, check that the tenant's schema actually has tables, and
   * report `ok: false` when it does not. Default: true.
   *
   * This exists because a successful exit code is not evidence that anything
   * was applied: `prisma migrate deploy` exits 0 when it finds no migrations,
   * leaving a schema that holds `_prisma_migrations` and nothing else. Without
   * the check that tenant is marked ready, and the damage only surfaces later,
   * as a query against a table that was never created.
   *
   * Only runs in schema mode, and only when `provision` can also read (a
   * `PrismaClient` can). Set to false if a tenant legitimately starts empty.
   */
  verifyTables?: boolean
  /**
   * Schema mode: lock each tenant's SCHEMA, not the whole database (BK-005).
   *
   * `prisma migrate deploy` takes one database-wide advisory lock and waits
   * only ~10 s for it. In schema mode every tenant has its own
   * `_prisma_migrations`, so that lock protects nothing between tenants — it
   * only serializes them, and tenants provisioned or migrated at the same time
   * (concurrency, two replicas, a create during a migrate-all) fail with P1002.
   *
   * With this on, each tenant migrates inside a transaction on `provision`
   * that holds `pg_advisory_xact_lock` on that schema alone: two runs on the
   * SAME schema still wait for each other, different schemas run in parallel,
   * and Prisma's global lock is turned off for that run
   * (`PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK`). The lock is released with the
   * transaction, even if the process dies.
   *
   * Default: on when `provision` can open a transaction (a `PrismaClient`
   * can); otherwise Prisma's database-wide lock stays. `false` keeps Prisma's
   * lock. `{ timeoutMs }` bounds one tenant's migration (default 10 minutes).
   */
  schemaLock?: boolean | { timeoutMs?: number }
}

/** A client that can hold a per-schema lock for the length of a migration. */
interface SchemaLocker {
  $transaction<T>(
    fn: (tx: SchemaProvisioner) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<T>
}

const canLock = (client: unknown): client is SchemaLocker =>
  typeof (client as SchemaLocker | null)?.$transaction === 'function'

/** Advisory-lock namespace (first key) of tenant-schema migrations. */
export const SCHEMA_MIGRATION_LOCK = 'basalt:tenant-migrate'

/**
 * Runs `fn` while holding a transaction-scoped advisory lock on `schema`.
 * Exported for tests and for apps that migrate a schema by their own means.
 */
export async function withSchemaMigrationLock<T>(
  client: SchemaLocker,
  schema: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const timeout = options.timeoutMs ?? 10 * 60_000
  return client.$transaction(
    async (tx) => {
      // Two keys: our namespace and the schema, so the lock can never collide
      // with an app's own single-key advisory locks.
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', SCHEMA_MIGRATION_LOCK, schema)
      return fn()
    },
    { maxWait: 60_000, timeout },
  )
}

/**
 * Runs migrations for every tenant, with bounded concurrency. A failing tenant
 * is reported (`ok: false`) but never aborts the others — the result array is
 * the per-tenant report the RFC calls for.
 */
export async function migrateTenants(
  options: MigrateTenantsOptions,
): Promise<TenantMigrationResult[]> {
  const { tenants, target } = options
  // Checked ONCE, before any worker starts. In schema mode every tenant shares
  // the same base URL, so an unsupported database is a configuration error for
  // the whole run — not a per-tenant failure to be collected N times. This is
  // therefore the one thing that legitimately aborts `migrateTenants`.
  if (target.mode === 'schema') assertSchemaPerTenantSupported(target.url)
  const migrate = options.migrate ?? prismaMigrator()
  const concurrency = Math.max(1, options.concurrency ?? 5)
  const results: TenantMigrationResult[] = new Array(tenants.length)

  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < tenants.length) {
      const index = cursor++
      const tenantId = tenants[index] as string
      const { url, schema } = resolveTarget(target, tenantId)
      const result: TenantMigrationResult = {
        tenantId,
        url,
        ...(schema ? { schema } : {}),
        ok: false,
      }
      try {
        if (target.mode === 'schema' && target.provision && schema) {
          await provisionTenantSchema(target.provision, schema)
        }
        const lockWith =
          target.mode === 'schema' && schema && options.schemaLock !== false && canLock(target.provision)
            ? target.provision
            : undefined
        if (lockWith && schema) {
          const timeoutMs = typeof options.schemaLock === 'object' ? options.schemaLock.timeoutMs : undefined
          await withSchemaMigrationLock(
            lockWith,
            schema,
            () => migrate({ tenantId, url, schema, schemaLocked: true }),
            timeoutMs !== undefined ? { timeoutMs } : {},
          )
        } else {
          await migrate({ tenantId, url, ...(schema ? { schema } : {}) })
        }
        if (
          options.verifyTables !== false &&
          target.mode === 'schema' &&
          schema &&
          canInspect(target.provision)
        ) {
          if ((await countTenantTables(target.provision, schema)) === 0) {
            throw new EmptyTenantSchemaError(schema)
          }
        }
        result.ok = true
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error)
      }
      results[index] = result
      options.onResult?.(result)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tenants.length) }, worker))
  return results
}

/** A tenant's migration URL (and schema, in schema mode). Internal — shared with db:status. */
export function resolveTarget(
  target: MigrateTarget,
  tenantId: string,
): { url: string; schema?: string } {
  if (target.mode === 'schema') {
    const schema = tenantSchema(tenantId, target.prefix ? { prefix: target.prefix } : {})
    return { url: schemaUrl(target.url, schema), schema }
  }
  return { url: target.urlFor(tenantId) }
}

export interface PrismaMigratorOptions {
  /** Path to schema.prisma, if not the default location. */
  schemaPath?: string
  /**
   * Path to a `prisma.config.ts` (`--config`). Use this when the tenant
   * migrations live somewhere other than the central `migrations` directory.
   *
   * `schemaPath` alone cannot express that: `migrations.path` is a property of
   * the *config*, not of the schema, so Prisma keeps reading the central
   * migration history even when `--schema` points at the tenant models. The
   * result is a tenant database that gets `_prisma_migrations` and none of the
   * tables. Point `configPath` at a config that pins both.
   *
   * Two Prisma behaviours worth knowing, because neither is guessable:
   * paths inside a config file resolve against **that file's own directory**,
   * not the project root; and a loaded config makes Prisma skip its usual `.env`
   * loading, so the config must read its URL from the environment (this
   * migrator always sets `DATABASE_URL` for the tenant).
   */
  configPath?: string
  /**
   * The variable the tenant config reads its URL from, when it is not
   * `DATABASE_URL` — e.g. `MY_APP_DATABASE_URL` under an env prefix. The
   * tenant's URL goes into it AND into `DATABASE_URL`, so a config that reads
   * the prefixed name first (the rule that keeps another project's exported
   * `DATABASE_URL` out) still gets the tenant, not the central database the
   * process inherited.
   */
  envKey?: string
  /** Extra env for the child process. */
  env?: Record<string, string>
}

/**
 * Default migrator: shells out to `prisma migrate deploy` with the tenant's
 * URL as DATABASE_URL. Not exercised in unit tests (needs the Prisma CLI and a
 * live database) — the orchestration around it is what's tested.
 */
export function prismaMigrator(options: PrismaMigratorOptions = {}): MigrateFn {
  return async ({ url, schemaLocked }) => {
    const env = prismaMigrateEnv(options, url)
    // The caller holds this schema's lock: Prisma's database-wide one would
    // only serialize unrelated tenants (BK-005). An explicit `env` wins.
    if (schemaLocked && options.env?.['PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK'] === undefined) {
      env['PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK'] = '1'
    }
    await execFileAsync('npx', localPrismaArgs(prismaMigrateArgs(options).slice(1)), { env })
  }
}

/**
 * The environment `prismaMigrator` runs Prisma with: the process env, `env`,
 * and the tenant URL in `DATABASE_URL` and in `envKey` (BK-U05).
 */
export function prismaMigrateEnv(options: PrismaMigratorOptions, url: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (options.envKey !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.envKey)) {
    throw new TypeError(`prismaMigrator: envKey "${options.envKey}" is not an environment variable name`)
  }
  return {
    ...base,
    ...options.env,
    DATABASE_URL: url,
    ...(options.envKey !== undefined ? { [options.envKey]: url } : {}),
  }
}

/**
 * The argv `prismaMigrator` shells out with. Split out so the flag wiring is
 * unit-testable without a Prisma CLI or a live database.
 */
export function prismaMigrateArgs(options: PrismaMigratorOptions = {}): string[] {
  const args = ['prisma', 'migrate', 'deploy']
  if (options.configPath) args.push('--config', options.configPath)
  if (options.schemaPath) args.push('--schema', options.schemaPath)
  return args
}
