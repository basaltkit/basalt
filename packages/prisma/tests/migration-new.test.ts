import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoryIo } from '@basaltkit/cli'
import { migrationTimestamp, tenantMigrationNewCommand, type PrismaScriptRunner } from '../src/index.js'

/**
 * BK-U06 · `prisma migrate dev` migrates one database; the tenant plane is a
 * schema per tenant, so there was no tool to WRITE its migrations.
 */
describe('tenant:migration:new', () => {
  const cwd = process.cwd()
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bk-u06-'))
    process.chdir(dir)
    mkdirSync('prisma/tenants', { recursive: true })
    writeFileSync('prisma/tenants/prisma.config.ts', 'export default {}\n')
    writeFileSync('prisma/tenants/schema.prisma', 'model Course { id String @id }\n')
  })
  afterEach(() => process.chdir(cwd))

  const harness = (diff: string) => {
    const sql: string[] = []
    const calls: { args: string[]; url: string | undefined }[] = []
    const admin = { $executeRawUnsafe: async (q: string) => { sql.push(q); return 0 } }
    const run: PrismaScriptRunner = async (args, env) => {
      calls.push({ args, url: env['DATABASE_URL'] })
      return { stdout: args[1] === 'diff' ? diff : '', stderr: 'Loaded Prisma config', exitCode: 0 }
    }
    const command = tenantMigrationNewCommand({
      url: 'postgresql://u:p@localhost:5432/app',
      admin,
      run,
      now: () => new Date('2026-12-12T09:30:00Z'),
    })
    return { sql, calls, command }
  }

  it('replays the history in a scratch schema, writes the diff, drops the scratch', async () => {
    mkdirSync('prisma/tenants/migrations/20261201000000_init', { recursive: true })
    const { sql, calls, command } = harness('CREATE TABLE "Course" ("id" TEXT NOT NULL);\n')
    const io = memoryIo()
    expect(await command.handle({ io, args: ['add_course'], flags: {} } as never)).toBe(0)

    const scratch = /CREATE SCHEMA "(_basalt_authoring_[0-9a-f]+)"/.exec(sql[0] ?? '')?.[1]
    expect(scratch).toBeDefined()
    expect(sql[1]).toBe(`DROP SCHEMA IF EXISTS "${scratch}" CASCADE`)
    expect(calls.map((c) => c.args.slice(0, 2).join(' '))).toEqual(['migrate deploy', 'migrate diff'])
    expect(calls[1]?.args).toEqual(['migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/tenants/schema.prisma', '--script', '--config', 'prisma/tenants/prisma.config.ts'])
    expect(calls.every((c) => c.url?.includes(`schema=${scratch}`))).toBe(true)

    const written = readFileSync('prisma/tenants/migrations/20261212093000_add_course/migration.sql', 'utf8')
    expect(written).toBe('CREATE TABLE "Course" ("id" TEXT NOT NULL);\n') // stdout only, no CLI chatter
    expect(readFileSync('prisma/tenants/migrations/migration_lock.toml', 'utf8')).toContain('postgresql')
  })

  it('no changes: writes nothing; first migration: skips the replay', async () => {
    const { calls, command, sql } = harness('-- This is an empty migration.\n')
    const io = memoryIo()
    expect(await command.handle({ io, args: ['noop'], flags: {} } as never)).toBe(0)
    expect(io.lines.join('\n')).toMatch(/No changes/)
    expect(calls.map((c) => c.args[1])).toEqual(['diff'])
    expect(readdirSync('prisma/tenants')).not.toContain('migrations')
    expect(sql).toHaveLength(2)
  })

  it('refuses a bad name, and drops the scratch schema when Prisma fails', async () => {
    const { command } = harness('')
    expect(await command.handle({ io: memoryIo(), args: ['Bad-Name'], flags: {} } as never)).toBe(1)

    const sql: string[] = []
    const failing = tenantMigrationNewCommand({
      url: 'postgresql://localhost/app',
      admin: { $executeRawUnsafe: async (q: string) => { sql.push(q); return 0 } },
      run: async () => ({ stdout: '', stderr: 'P1001 cannot reach', exitCode: 1 }),
    })
    const io = memoryIo()
    expect(await failing.handle({ io, args: ['x'], flags: {} } as never)).toBe(1)
    expect(io.errors.join('\n')).toMatch(/P1001/)
    expect(sql[1]).toMatch(/^DROP SCHEMA IF EXISTS/)
  })

  it('keeps an existing migration_lock.toml', async () => {
    mkdirSync('prisma/tenants/migrations', { recursive: true })
    writeFileSync('prisma/tenants/migrations/migration_lock.toml', '# mine\nprovider = "postgresql"\n')
    const { command } = harness('CREATE TABLE "X" ("id" TEXT);\n')
    expect(await command.handle({ io: memoryIo(), args: ['x'], flags: {} } as never)).toBe(0)
    expect(readFileSync('prisma/tenants/migrations/migration_lock.toml', 'utf8')).toContain('# mine')
  })

  it('timestamps like Prisma (UTC, 14 digits)', () => {
    expect(migrationTimestamp(new Date('2026-01-02T03:04:05Z'))).toBe('20260102030405')
  })
})
