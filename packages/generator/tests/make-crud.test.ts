import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoryIo } from '@basaltkit/cli'
import { generatorCommands } from '../src/index.js'

/** BK-014 (SmartLand): `basalt make:crud <Model>` — the make:resource vertical for a model that already exists. */

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const packages = join(packageDir, '..')
const SCHEMA = `datasource db {
  provider = "postgresql"
}

enum BatchStatus {
  OPEN
  CLOSED
}

model Product {
  id      String       @id
  batches StockBatch[]
}

model StockBatch {
  id        String      @id @default(uuid())
  tenantId  String
  quantity  Int
  price     Float?
  label     String
  status    BatchStatus @default(OPEN)
  expiresAt DateTime?
  meta      Json        @default("{}")
  productId String
  product   Product     @relation(fields: [productId], references: [id])
  createdAt DateTime    @default(now())
  updatedAt DateTime    @updatedAt
  deletedAt DateTime?

  @@index([tenantId])
}

model Legacy {
  id   Int    @id
  name String
}
`

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'basalt-make-crud-'))
  await mkdir(join(root, 'prisma'))
  await writeFile(join(root, 'prisma/schema.prisma'), SCHEMA)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const run = async (name: string, args: string[], flags: Record<string, unknown> = {}) => {
  const io = memoryIo()
  const command = generatorCommands().find((c) => c.name === name)!
  const code = await command.handle({ args, flags: { dir: root, ...flags }, io } as never)
  return { code, out: io.lines.join('\n'), err: io.errors.join('\n') }
}

/** Real tsc over the generated schema + repository (+ the model-fields module), the framework packages linked from the workspace. */
async function typecheck(include: string[]): Promise<string> {
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'probe-app', type: 'module' }))
  await mkdir(join(root, 'node_modules/@basaltkit'), { recursive: true })
  await symlink(join(packages, 'http/node_modules/zod'), join(root, 'node_modules/zod'), 'dir')
  await symlink(join(packageDir, 'node_modules/@types'), join(root, 'node_modules/@types'), 'dir')
  for (const pkg of ['core', 'prisma', 'tenancy']) await symlink(join(packages, pkg), join(root, 'node_modules/@basaltkit', pkg), 'dir')
  await writeFile(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2023'], types: ['node'], strict: true, noEmit: true, skipLibCheck: true, verbatimModuleSyntax: true },
    include,
  }))
  try {
    execFileSync(join(packageDir, 'node_modules/.bin/tsc'), ['-p', root], { encoding: 'utf8', stdio: 'pipe' })
    return ''
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string }
    return `${e.stdout ?? ''}${e.stderr ?? ''}`
  }
}
const canCompile = existsSync(join(packages, 'core/dist/index.d.ts')) && existsSync(join(packages, 'prisma/dist/index.d.ts'))

describe('make:crud (BK-014)', () => {
  it("generates the vertical with the model's fields, soft delete from deletedAt, and never touches the schema", async () => {
    const r = await run('make:crud', ['StockBatch'], { tenant: 'column', 'no-register': true })
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    const dir = join(root, 'src/modules/stock-batch')
    const schema = await readFile(join(dir, 'stock-batch.schema.ts'), 'utf8')
    expect(schema).toContain("  quantity: z.number().int(),\n  price: z.number().nullable().optional(),\n  label: z.string(),\n  status: z.enum(['OPEN', 'CLOSED']),")
    expect(schema).toContain("  status: z.enum(['OPEN', 'CLOSED']).optional(),") // a default: optional on create
    expect(schema).toContain('  expiresAt: z.iso.datetime().nullable().optional(),')
    expect(schema).toContain('  productId: z.string().min(1),')
    expect(schema).not.toMatch(/\bname:|\bmeta:|\bproduct:/)
    expect(schema).toContain('deletedAt: z.string().nullable(),')
    const repo = await readFile(join(dir, 'stock-batch.repository.ts'), 'utf8')
    expect(repo).toContain("status: 'OPEN' | 'CLOSED'; ")
    expect(repo).toContain('  expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,')
    expect(repo).toContain('tenantId: requireTenantId(), deletedAt: null')
    const routes = await readFile(join(dir, 'stock-batch.routes.ts'), 'utf8')
    expect(routes).toContain('/stock-batches/:id/restore')
    const test = await readFile(join(root, 'tests/stock-batch.test.ts'), 'utf8')
    expect(test).toContain("{ label: 'First', quantity: 1, productId: 'First' }")
    expect(test).toContain(".json().label).toBe('Renamed')")
    expect(await readFile(join(root, 'prisma/schema.prisma'), 'utf8')).toBe(SCHEMA)
    expect(r.out).toMatch(/Not generated: meta — type Json/)
    expect(r.out).toMatch(/Not generated: product — relation to Product \(its key productId is generated\)/)
    expect(r.out).toMatch(/productId is a foreign key/)
    expect(r.out).toMatch(/tenantId column via requireTenantId|isolation: tenantId column/)

    if (canCompile) {
      await writeFile(join(root, 'src/fake-client.ts'), 'export type PrismaClient = { stockBatch: any }\n')
      const repoWithFake = repo.replace(/from '@prisma\/client'/, "from '../../fake-client.js'")
      await writeFile(join(dir, 'stock-batch.repository.ts'), repoWithFake)
      expect(await typecheck(['src/**/*.schema.ts', 'src/**/*.repository.ts', 'src/fake-client.ts'])).toBe('')
    }
  }, 60_000)

  it('refuses what the templates cannot keep, with the fix', async () => {
    expect((await run('make:crud', ['Nope'])).err).toMatch(/No model Nope .* Models: Product, StockBatch, Legacy/)
    expect((await run('make:crud', ['Legacy'])).err).toMatch(/needs `id String @id`/)
    expect((await run('make:crud', ['Product'], { tenant: false })).err).toMatch(/needs `createdAt DateTime @default\(now\(\)\)`/)
    await writeFile(join(root, 'prisma/schema.prisma'), SCHEMA.replace('  tenantId  String\n', ''))
    expect((await run('make:crud', ['StockBatch'], { tenant: 'column' })).err).toMatch(/no tenantId column.*--tenant=schema/)
    expect((await run('make:crud', ['StockBatch'], { sqlite: true, prisma: false })).err).toMatch(/--sqlite does not apply/)
    expect((await run('make:crud', ['StockBatch'], { schema: 'prisma/none.prisma' })).err).toMatch(/not found: point --schema/)
  })

  it('reads a multi-file schema folder (--schema=prisma/tenant)', async () => {
    await mkdir(join(root, 'prisma/tenant'), { recursive: true })
    await writeFile(join(root, 'prisma/tenant/enums.prisma'), 'enum BatchStatus {\n  OPEN\n}\n')
    await writeFile(join(root, 'prisma/tenant/batch.prisma'), 'model Batch {\n  id String @id\n  status BatchStatus\n  createdAt DateTime @default(now())\n  updatedAt DateTime @updatedAt\n}\n')
    const r = await run('make:crud', ['Batch'], { schema: 'prisma/tenant', tenant: 'schema', 'no-register': true })
    expect(r.code).toBe(0)
    expect(await readFile(join(root, 'src/modules/batch/batch.schema.ts'), 'utf8')).toContain("status: z.enum(['OPEN']),")
    expect(r.out).toContain('prisma/tenant/batch.prisma, prisma/tenant/enums.prisma')
  })
})

describe('prisma:fields (BK-015)', () => {
  it('writes a typed module from the schema, stable, and --check catches drift', async () => {
    const r = await run('prisma:fields', [])
    expect(r.code).toBe(0)
    const out = join(root, 'src/generated/model-fields.ts')
    const module = await readFile(out, 'utf8')
    expect(module).toContain("{ name: \"expiresAt\", kind: 'scalar', type: \"DateTime\", isList: false, isRequired: false, hasDefault: false, isId: false, isUpdatedAt: false },")
    expect(module).toContain("{ name: \"batches\", kind: 'object', type: \"StockBatch\", isList: true, isRequired: true")
    expect((await run('prisma:fields', [])).out).toContain('Unchanged:')
    expect((await run('prisma:fields', [], { check: true })).code).toBe(0)
    await writeFile(join(root, 'prisma/schema.prisma'), SCHEMA.replace('  price     Float?\n', ''))
    const stale = await run('prisma:fields', [], { check: true })
    expect(stale.code).toBe(1)
    expect(stale.err).toMatch(/is stale: run basalt prisma:fields/)
    expect(await readFile(out, 'utf8')).toBe(module) // --check writes nothing

    await writeFile(join(root, 'src/use.ts'), "import { MODEL_FIELDS, type ModelName } from './generated/model-fields.js'\nconst m: ModelName = 'StockBatch'\nexport const required = MODEL_FIELDS[m].filter((f) => f.isRequired && !f.hasDefault).map((f) => f.name)\n")
    if (canCompile) expect(await typecheck(['src/generated/model-fields.ts', 'src/use.ts'])).toBe('')
  }, 60_000)

  it('--out, a schema folder, and a clear error without a schema', async () => {
    await mkdir(join(root, 'prisma/tenant'))
    await writeFile(join(root, 'prisma/tenant/a.prisma'), 'model A {\n  id String @id\n}\n')
    const r = await run('prisma:fields', [], { schema: 'prisma/tenant', out: 'src/db/tenant-fields.ts' })
    expect(r.out).toContain('src/db/tenant-fields.ts — 1 models from prisma/tenant/a.prisma')
    expect((await run('prisma:fields', [], { schema: 'nope' })).err).toMatch(/prisma:fields: .*nope/)
  })
})

describe('basalt-generate (BK-023)', () => {
  it('runs prisma:fields without the app — a clean checkout whose app imports the module it writes', async () => {
    const { runGenerateBin } = await import('../src/generate-bin.js')
    // The app imports the generated module: loading it would fail before the command ran.
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src/app.ts'), "import { MODEL_FIELDS } from './generated/model-fields.js'\nexport default MODEL_FIELDS\n")
    const io = memoryIo()
    expect(await runGenerateBin(['prisma:fields', `--dir=${root}`, '--check'], io)).toBe(1)
    expect(await runGenerateBin(['prisma:fields', `--dir=${root}`], io)).toBe(0)
    expect(await readFile(join(root, 'src/generated/model-fields.ts'), 'utf8')).toContain('export const MODEL_FIELDS')
    expect(await runGenerateBin(['prisma:fields', `--dir=${root}`, '--check'], io)).toBe(0)
    const help = memoryIo()
    expect(await runGenerateBin(['make:resource', 'X'], help)).toBe(1)
    expect(help.errors.join()).toMatch(/unknown command "make:resource"/)
    expect(help.lines.join('\n')).toMatch(/prisma:fields/)
  })
})
