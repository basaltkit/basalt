import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { tryCtx } from '@basaltkit/core'
import type { CommandDefinition } from './command.js'
import { prismaMigrateEnv } from './migrate.js'
import { schemaUrl, type SchemaProvisioner } from './schema.js'
import { localPrismaArgs } from './npx.js'

/** Runs the Prisma CLI; `stdout` alone is what `migrate diff --script` prints. Never rejects on a non-zero exit. */
export type PrismaScriptRunner = (
  args: string[],
  env: Record<string, string | undefined>,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>

const npxScriptRunner: PrismaScriptRunner = (args, env) =>
  new Promise((resolve) => {
    execFile('npx', localPrismaArgs(args), { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code
      resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: error ? (typeof code === 'number' ? code : 1) : 0 })
    })
  })

export interface TenantMigrationNewCommandConfig {
  /** The tenant plane's Prisma config. Default `prisma/tenants/prisma.config.ts`. */
  configPath?: string
  /** The tenant schema the migration is written towards. Default `prisma/tenants/schema.prisma`. */
  schemaPath?: string
  /** Where the tenant migrations live. Default `prisma/tenants/migrations`. */
  migrationsDir?: string
  /**
   * A PostgreSQL URL where a scratch schema may be created and dropped.
   * Default: `process.env[envKey]`, then `process.env.DATABASE_URL`.
   */
  url?: string
  /** The variable the tenant config reads its URL from, besides `DATABASE_URL` (see `prismaMigrator`). */
  envKey?: string
  /**
   * Runs `CREATE SCHEMA` / `DROP SCHEMA` for the scratch schema. Default: the
   * command context's client (`ctx().db`, which `prismaPlugin` puts there).
   */
  admin?: SchemaProvisioner
  /** Runs the Prisma CLI. Default: the project's own (`npx --no -- prisma`). */
  run?: PrismaScriptRunner
  /** Clock for the migration folder's timestamp (tests). */
  now?: () => Date
}

const MIGRATION_NAME = /^[a-z0-9_]{1,64}$/

/** `20261212093000` — Prisma's own migration folder prefix, in UTC. */
export function migrationTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:T]/g, '').slice(0, 14)
}

/**
 * Builds `basalt tenant:migration:new <name>`: writes the next migration of the
 * TENANT plane of a schema-per-tenant app.
 *
 * `prisma migrate dev` migrates one database, and this plane is one schema per
 * tenant, so the command replays the existing tenant history into a scratch
 * schema, diffs it against the tenant schema file, writes the SQL as
 * `<migrationsDir>/<timestamp>_<name>/migration.sql`, and drops the scratch
 * schema — whatever happens. No tenant's schema is touched: applying the new
 * migration to every tenant is still `basalt tenant:migrate`.
 */
export function tenantMigrationNewCommand(config: TenantMigrationNewCommandConfig = {}): CommandDefinition {
  const configPath = config.configPath ?? 'prisma/tenants/prisma.config.ts'
  const schemaPath = config.schemaPath ?? 'prisma/tenants/schema.prisma'
  const migrationsDir = config.migrationsDir ?? 'prisma/tenants/migrations'
  const run = config.run ?? npxScriptRunner
  return {
    name: 'tenant:migration:new',
    description: 'Write the next tenant-plane migration from the tenant schema',
    usage: '<name>',
    async handle({ io, args }) {
      const name = args[0]
      if (name === undefined || !MIGRATION_NAME.test(name)) {
        io.error('Usage: basalt tenant:migration:new <name>   (lowercase letters, digits and _, at most 64)')
        return 1
      }
      const url = config.url ?? (config.envKey !== undefined ? process.env[config.envKey] : undefined) ?? process.env['DATABASE_URL']
      if (!url || !/^postgres(ql)?:\/\//.test(url)) {
        io.error('tenant:migration:new needs a PostgreSQL URL (config.url, the envKey variable or DATABASE_URL) to replay the history in a scratch schema.')
        return 1
      }
      const admin = config.admin ?? (tryCtx()?.['db'] as SchemaProvisioner | undefined)
      if (typeof admin?.$executeRawUnsafe !== 'function') {
        io.error('tenant:migration:new needs a client to create the scratch schema: pass `admin`, or register prismaPlugin({ client }).')
        return 1
      }
      for (const file of [configPath, schemaPath]) {
        if (!existsSync(file)) {
          io.error(`${file} does not exist.`)
          return 1
        }
      }

      const scratch = `_basalt_authoring_${randomBytes(6).toString('hex')}`
      const env = prismaMigrateEnv(config.envKey !== undefined ? { envKey: config.envKey } : {}, schemaUrl(url, scratch), {})
      const prisma = async (args: string[]) => {
        const result = await run([...args, '--config', configPath], env)
        if (result.exitCode !== 0) throw new Error(`prisma ${args.slice(0, 2).join(' ')} failed:\n${`${result.stdout}\n${result.stderr}`.trim()}`)
        return result.stdout
      }

      await admin.$executeRawUnsafe(`CREATE SCHEMA "${scratch}"`)
      try {
        const history = existsSync(migrationsDir) ? readdirSync(migrationsDir).filter((entry) => /^\d/.test(entry)) : []
        if (history.length > 0) await prisma(['migrate', 'deploy'])
        const sql = await prisma(['migrate', 'diff', '--from-config-datasource', '--to-schema', schemaPath, '--script'])
        if (!/\b(CREATE|ALTER|DROP)\b/.test(sql)) {
          io.log(`No changes: ${schemaPath} matches the tenant migration history.`)
          return 0
        }
        const folder = join(migrationsDir, `${migrationTimestamp(config.now?.() ?? new Date())}_${name}`)
        mkdirSync(folder, { recursive: true })
        writeFileSync(join(folder, 'migration.sql'), `${sql.trim()}\n`)
        const lock = join(migrationsDir, 'migration_lock.toml')
        // Created only when absent, in one step: 'wx' fails on an existing file
        // instead of checking first and writing after (a race).
        try {
          writeFileSync(lock, 'provider = "postgresql"\n', { flag: 'wx' })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        io.log(`Wrote ${join(folder, 'migration.sql')} — review it, then \`basalt tenant:migrate\`.`)
        return 0
      } catch (error) {
        io.error(error instanceof Error ? error.message : String(error))
        return 1
      } finally {
        await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${scratch}" CASCADE`)
      }
    },
  }
}
