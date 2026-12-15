import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoryIo } from '@basaltkit/cli'
import { addField, FieldSpecError, generateResource, generatorCommands, parseFieldSpec, writeGenerated } from '../src/index.js'

/** C2 (LexFirma): `basalt make:field` — one field, everywhere it has to be, or nowhere. */

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const packages = join(packageDir, '..')
const SCHEMA = `datasource db {\n  provider = "postgresql"\n}\n\nmodel Task {\n  id        String   @id @default(cuid())\n  name      String\n  createdAt DateTime @default(now())\n  updatedAt DateTime @updatedAt\n}\n`

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'basalt-make-field-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const run = async (...args: string[]) => {
  const io = memoryIo()
  const command = generatorCommands().find((c) => c.name === 'make:field')!
  const flags: Record<string, unknown> = { dir: root }
  const code = await command.handle({ args, flags, io } as never)
  return { code, out: io.lines.join('\n'), err: io.errors.join('\n') }
}

/** Real tsc over the generated files, the framework packages linked from the workspace. */
async function typecheck(): Promise<string> {
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'probe-app', type: 'module' }))
  await mkdir(join(root, 'node_modules/@basaltkit'), { recursive: true })
  await symlink(join(packages, 'http/node_modules/zod'), join(root, 'node_modules/zod'), 'dir')
  await symlink(join(packageDir, 'node_modules/@types'), join(root, 'node_modules/@types'), 'dir')
  for (const pkg of ['core', 'prisma', 'tenancy']) await symlink(join(packages, pkg), join(root, 'node_modules/@basaltkit', pkg), 'dir')
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2023'], types: ['node'],
        strict: true, noEmit: true, skipLibCheck: true, verbatimModuleSyntax: true,
      },
      include: ['src/**/*.schema.ts', 'src/**/*.repository.ts', 'src/fake-client.ts'],
    }),
  )
  try {
    execFileSync(join(packageDir, 'node_modules/.bin/tsc'), ['-p', root], { encoding: 'utf8', stdio: 'pipe' })
    return ''
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string }
    return `${e.stdout ?? ''}${e.stderr ?? ''}`
  }
}

const canCompile = existsSync(join(packages, 'core/dist/index.d.ts')) && existsSync(join(packages, 'prisma/dist/index.d.ts'))

describe('make:field', () => {
  it('Prisma resource: schemas, row type, mapper and model — and the result compiles', async () => {
    await mkdir(join(root, 'prisma'))
    await writeFile(join(root, 'prisma/schema.prisma'), SCHEMA)
    await writeGenerated(generateResource('Task', { prisma: true, prismaClient: { import: '../../fake-client.js', type: 'PrismaClient' } }), { baseDir: root })
    await writeFile(join(root, 'src/fake-client.ts'), 'export type PrismaClient = { task: any }\n')

    const a = await run('Task', 'dueDate:datetime?')
    expect(a.code).toBe(0)
    expect(a.out).toContain('prisma migrate dev --name add-due-date')
    const b = await run('Task', 'priority:int')
    expect(b.out).toContain('Required column')

    const schema = await readFile(join(root, 'src/modules/task/task.schema.ts'), 'utf8')
    expect(schema).toContain('  dueDate: z.string().nullable().optional(),')
    expect(schema).toContain('  dueDate: z.iso.datetime().nullable().optional(),')
    expect(schema).toContain('  priority: z.number().int(),')
    const repo = await readFile(join(root, 'src/modules/task/task.repository.ts'), 'utf8')
    expect(repo).toContain('priority: number; dueDate: Date | null; id: string;')
    expect(repo).toContain('  dueDate: r.dueDate ? r.dueDate.toISOString() : null,')
    expect(repo).toContain('  priority: r.priority,')
    const model = await readFile(join(root, 'prisma/schema.prisma'), 'utf8')
    expect(model).toMatch(/id {8}String {3}@id @default\(cuid\(\)\)\n {2}priority Int\n {2}dueDate DateTime\?\n {2}name/)

    if (canCompile) expect(await typecheck()).toBe('')
  }, 60_000)

  it('in-memory resource: only the schemas change, and it compiles', async () => {
    await writeGenerated(generateResource('Note'), { baseDir: root })
    const r = await run('Note', 'pinned:boolean?')
    expect(r.code).toBe(0)
    expect(r.out).not.toContain('prisma migrate')
    expect(await readFile(join(root, 'src/modules/note/note.schema.ts'), 'utf8')).toContain('pinned: z.boolean().nullable().optional(),')
    if (canCompile) {
      await writeFile(join(root, 'src/fake-client.ts'), 'export {}\n')
      expect(await typecheck()).toBe('')
    }
  }, 60_000)

  it('refuses a duplicate, a managed name, an unknown type; writes nothing when a file no longer looks generated', async () => {
    await writeGenerated(generateResource('Note'), { baseDir: root })
    expect((await run('Note', 'name:string')).err).toMatch(/already has a "name"/)
    expect(() => parseFieldSpec('tenantId:string')).toThrow(FieldSpecError)
    expect((await run('Note', 'size:bigint')).err).toMatch(/Unknown field type/)
    expect((await run('Note', 'Size:int')).err).toMatch(/camelCase/)

    const path = join(root, 'src/modules/note/note.schema.ts')
    await writeFile(path, (await readFile(path, 'utf8')).replace('export const CreateNoteSchema = z.object({', 'export const CreateNoteSchema = NoteSchema.pick({'))
    const before = await readFile(path, 'utf8')
    const r = await run('Note', 'pinned:boolean')
    expect(r.code).toBe(1)
    expect(r.err).toContain('Nothing was changed')
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it('a resource that does not exist is a clear error', async () => {
    await expect(addField('Ghost', parseFieldSpec('x:int'), { baseDir: root })).rejects.toThrow(/ghost\.schema\.ts not found/)
  })
})
