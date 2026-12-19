import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoryIo } from '@basaltkit/cli'
import {
  AUTHORING_SCHEMA_PATTERN,
  AUTHORING_SCHEMA_PREFIX,
  filterDroppedIndexes,
  tenantMigrationNewCommand,
  type PrismaScriptRunner,
} from '../src/index.js'

const DIFF = [
  '-- DropIndex',
  'DROP INDEX "plots_owner_coalesce_key";',
  '',
  '-- DropIndex',
  'DROP INDEX "tenant_x"."old_idx";',
  '',
  '-- AlterTable',
  'ALTER TABLE "Plot" ADD COLUMN "area" DOUBLE PRECISION;',
  '',
].join('\n')

describe('filterDroppedIndexes (SmartLand obs. 3)', () => {
  it('removes kept indexes with their comment and reports the rest', () => {
    const { sql, kept, dropped } = filterDroppedIndexes(DIFF, ['plots_owner_coalesce_key'])
    expect(kept).toEqual(['plots_owner_coalesce_key'])
    expect(dropped).toEqual(['old_idx'])
    expect(sql).not.toContain('plots_owner_coalesce_key')
    expect(sql).toContain('DROP INDEX "tenant_x"."old_idx";')
    expect(sql.split('\n').filter((l) => l === '-- DropIndex')).toHaveLength(1)
  })
})

describe('authoring schema name (SmartLand obs. 2)', () => {
  it('the exported prefix and pattern describe the scratch schema', () => {
    expect(AUTHORING_SCHEMA_PREFIX).toBe('_basalt_authoring_')
    expect(AUTHORING_SCHEMA_PATTERN.test('_basalt_authoring_0123456789ab')).toBe(true)
    expect(AUTHORING_SCHEMA_PATTERN.test('tenant_acme')).toBe(false)
  })
})

describe('tenant:migration:new keepIndexes', () => {
  const cwd = process.cwd()
  beforeEach(() => {
    process.chdir(mkdtempSync(join(tmpdir(), 'keep-idx-')))
    mkdirSync('prisma/tenants', { recursive: true })
    writeFileSync('prisma/tenants/prisma.config.ts', 'export default {}\n')
    writeFileSync('prisma/tenants/schema.prisma', 'model Plot { id String @id }\n')
  })
  afterEach(() => process.chdir(cwd))

  const command = (diff: string, keepIndexes?: string[]) => {
    const sql: string[] = []
    const run: PrismaScriptRunner = async (args) => ({ stdout: args[1] === 'diff' ? diff : '', stderr: '', exitCode: 0 })
    return {
      sql,
      command: tenantMigrationNewCommand({
        url: 'postgresql://u:p@localhost:5432/app',
        admin: { $executeRawUnsafe: async (q: string) => { sql.push(q); return 0 } },
        run,
        now: () => new Date('2026-12-19T09:00:00Z'),
        ...(keepIndexes ? { keepIndexes } : {}),
      }),
    }
  }

  it('leaves kept indexes out and warns about the others', async () => {
    const { command: c, sql } = command(DIFF, ['plots_owner_coalesce_key'])
    const io = memoryIo()
    expect(await c.handle({ io, args: ['add_area'], flags: {} } as never)).toBe(0)
    const written = readFileSync('prisma/tenants/migrations/20261219090000_add_area/migration.sql', 'utf8')
    expect(written).not.toContain('plots_owner_coalesce_key')
    expect(written).toContain('ADD COLUMN "area"')
    expect(io.errors.join('\n')).toContain('drops index "old_idx"')
    expect(io.lines.join('\n')).toContain('Kept hand-written index: plots_owner_coalesce_key')
    const scratch = /^CREATE SCHEMA "([^"]+)"$/.exec(sql[0] ?? '')?.[1] ?? ''
    expect(AUTHORING_SCHEMA_PATTERN.test(scratch)).toBe(true)
  })

  it('a diff that only dropped kept indexes writes nothing', async () => {
    const { command: c } = command('-- DropIndex\nDROP INDEX "plots_owner_coalesce_key";\n', ['plots_owner_coalesce_key'])
    const io = memoryIo()
    expect(await c.handle({ io, args: ['noop'], flags: {} } as never)).toBe(0)
    expect(existsSync('prisma/tenants/migrations')).toBe(false)
    expect(io.lines.join('\n')).toContain('No changes')
  })
})
