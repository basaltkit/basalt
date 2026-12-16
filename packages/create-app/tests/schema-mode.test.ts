import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseArgs } from '../src/args.js'
import { createProject, resolveProjectOptions, SchemaModeConflictError } from '../src/index.js'
import { read } from './helpers/project.js'

/** `--tenancy=schema` (BK-U07): the two-plane scaffold of the multi-tenant pattern. */
const packagesDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'basalt-schema-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('--tenancy=schema reaches the options', () => {
  it('parses both spellings and implies prisma', () => {
    for (const argv of [['app', '--tenancy=schema'], ['app', '--tenancy', 'schema']]) {
      const flags = parseArgs(argv)
      expect(flags).toMatchObject({ name: 'app', tenancy: true, tenancyMode: 'schema', prisma: true })
    }
    expect(parseArgs(['app']).tenancyMode).toBeUndefined()
  })

  it('turns tenancy, auth, prisma and cli on, and refuses what it does not wire', () => {
    expect(resolveProjectOptions({ name: 'a', tenancyMode: 'schema', cli: false })).toMatchObject({
      tenancy: true,
      auth: true,
      prisma: true,
      cli: true,
      tenancyMode: 'schema',
    })
    expect(() => resolveProjectOptions({ name: 'a', tenancyMode: 'schema', billing: true, ui: true })).toThrow(SchemaModeConflictError)
    expect(() => resolveProjectOptions({ name: 'a', tenancyMode: 'schema', auth: false })).toThrow(/--no-auth/)
  })
})

describe('the two-plane scaffold', () => {
  it('writes both planes, the two doors, the platform module and the isolation tests', async () => {
    const result = await createProject({ name: 'acme', dir: join(root, 'acme'), tenancyMode: 'schema' })
    expect(result.files).toEqual(
      expect.arrayContaining([
        'prisma/schema.prisma',
        'prisma.config.ts',
        'prisma/tenants/schema.prisma',
        'prisma/tenants/prisma.config.ts',
        'src/db.ts',
        'src/platform.ts',
        'src/tenancy/reserved.ts',
        'tests/isolation.test.ts',
        'bin/basalt.ts',
      ]),
    )
    expect(result.files).not.toContain('prisma/seed.ts')
    const pkg = JSON.parse(await read(result.dir, 'package.json'))
    expect(pkg.imports).toEqual({ '#central/*': './generated/central/*', '#tenant/*': './generated/tenant/*' })
    expect(pkg.scripts['db:generate']).toBe('prisma generate && prisma generate --config prisma/tenants/prisma.config.ts')
    expect(pkg.scripts['db:seed']).toBeUndefined()
    expect(Object.keys(pkg.dependencies)).toEqual(expect.arrayContaining(['@basaltkit/permissions', '@basaltkit/permissions-prisma']))
    expect(pkg.dependencies['@basaltkit/teams']).toBeUndefined()

    const central = await read(result.dir, 'prisma/schema.prisma')
    const tenant = await read(result.dir, 'prisma/tenants/schema.prisma')
    expect(central).toContain('output   = "../generated/central"')
    expect(central).toContain('model Tenant {')
    expect(central).not.toContain('model Note')
    expect(tenant).toContain('output   = "../../generated/tenant"')
    expect(tenant).toContain('model Note {')
    expect(tenant).not.toContain('model Tenant {')

    const app = await read(result.dir, 'src/app.ts')
    expect(app).toContain("forbiddenTables: ['notes']")
    expect(app).toContain('...tenantBoundTokens()')
    expect(app).toContain("envKey: 'ACME_DATABASE_URL'")
    expect(app).toContain("env.NODE_ENV === 'test' ? [headerResolver()] : []")
    expect(await read(result.dir, 'src/platform.ts')).toContain("tenant: 'never'")
    expect(await read(result.dir, 'src/db.ts')).toContain("envKey: 'ACME_DATABASE_URL'")
    expect(await read(result.dir, '.env.example')).toContain('ACME_APP_BASE_HOST=localhost')
    const deploy = await read(result.dir, 'deploy.config.ts')
    expect(deploy).toContain("tenants: 'subdomain'")
    expect(deploy).toContain('migrate: { central: true, tenants: true }')
    expect(deploy).toContain("prisma: ['prisma.config.ts', 'prisma/tenants/prisma.config.ts']")
    // No leftover of the prototype's name in another project's files.
    const other = await createProject({ name: 'globex', dir: join(root, 'globex'), tenancyMode: 'schema' })
    for (const file of other.files) {
      if (file === '.env') continue
      expect(await read(other.dir, file), file).not.toMatch(/\bacme\b|\bACME_/)
    }
  })

  it('copies the permissions models verbatim from @basaltkit/permissions-prisma (into both planes)', async () => {
    const reference = readFileSync(join(packagesDir, 'permissions-prisma', 'prisma', 'schema.prisma'), 'utf8')
    const result = await createProject({ name: 'acme', dir: join(root, 'perm'), tenancyMode: 'schema' })
    for (const plane of ['prisma/schema.prisma', 'prisma/tenants/schema.prisma']) {
      const schema = await read(result.dir, plane)
      for (const name of ['PermUserRole', 'PermUserPermission', 'PermRolePermission']) {
        const start = reference.indexOf(`model ${name} {`)
        const block = reference.slice(start, reference.indexOf('\n}', start) + 2)
        expect(schema, `${plane}: ${name}`).toContain(block)
      }
    }
  })
})

describe('project commands on a two-plane app', () => {
  it('recognises it from the tree, and `add ui` / `add mcp` refuse instead of wiring the shared mode', async () => {
    const { loadProject } = await import('../src/project/context.js')
    const { planAdd } = await import('../src/project/add.js')
    const result = await createProject({ name: 'acme', dir: join(root, 'cmd'), tenancyMode: 'schema' })
    const ctx = await loadProject(result.dir, 'pnpm')
    expect(ctx.options.tenancyMode).toBe('schema')
    await expect(planAdd(ctx, 'ui', { resolveLatest: false })).rejects.toThrow(/schema-per-tenant/)
    await expect(planAdd(ctx, 'mcp', { resolveLatest: false })).rejects.toThrow(/schema-per-tenant/)
  })

  it('doctor reports exactly what it reports on a fresh --prisma scaffold (install, generate, migrate), no more', async () => {
    const { loadProject } = await import('../src/project/context.js')
    const { runDoctor } = await import('../src/project/doctor.js')
    const problems = async (dir: string) =>
      (await runDoctor(await loadProject(dir, 'pnpm')))
        .filter((f) => f.level === 'warn' || f.level === 'error')
        .map((f) => `${f.level}:${f.area}:${f.message.replace('generated/central', 'generated/prisma')}`)
    const schema = await createProject({ name: 'acme', dir: join(root, 'doc-schema'), tenancyMode: 'schema' })
    const shared = await createProject({ name: 'acme', dir: join(root, 'doc-shared'), prisma: true })
    expect(await problems(schema.dir)).toEqual(await problems(shared.dir))
  })
})
