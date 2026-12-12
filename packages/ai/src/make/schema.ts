import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface ModelBlock {
  name: string
  block: string
}

/** Extract the `model <Name> { … }` block from a generated `.prisma` snippet. */
export function extractModelBlock(snippet: string): ModelBlock | null {
  const match = /model\s+(\w+)\s*\{[\s\S]*?\n\}/.exec(snippet)
  if (!match || !match[1]) return null
  return { name: match[1], block: match[0] }
}

export interface MergeOutcome {
  content: string
  merged: string[]
  skipped: string[]
}

/** Append model blocks to a schema, skipping any model already declared (idempotent). */
export function mergeModelsIntoSchema(schema: string, blocks: ModelBlock[]): MergeOutcome {
  let content = schema.replace(/\s*$/, '')
  const merged: string[] = []
  const skipped: string[] = []
  for (const { name, block } of blocks) {
    if (new RegExp(`\\bmodel\\s+${name}\\s*\\{`).test(content)) {
      skipped.push(name)
      continue
    }
    content += `\n\n${block.trim()}\n`
    merged.push(name)
  }
  return { content: content.endsWith('\n') ? content : `${content}\n`, merged, skipped }
}

export async function readSchema(baseDir: string, schemaPath: string): Promise<string | null> {
  try {
    return await readFile(join(baseDir, schemaPath), 'utf8')
  } catch {
    return null
  }
}

export async function writeSchema(baseDir: string, schemaPath: string, content: string): Promise<void> {
  await writeFile(join(baseDir, schemaPath), content)
}

export interface PrismaPushResult {
  ok: boolean
  /** Tail of stdout/stderr. */
  output: string
}

/**
 * Run the project's own `prisma migrate dev --name <name>`, then `prisma
 * generate` (Prisma 7's `migrate dev` no longer generates the client). Never
 * `db push`: an app that boots with `assertMigrated` refuses a database
 * without migration history, and production has nothing to replay (BK-U04).
 * Best-effort. `--no` keeps npx from downloading a Prisma CLI the project does
 * not have.
 */
export async function runPrismaMigrate(baseDir: string, name: string): Promise<PrismaPushResult> {
  const options = { cwd: baseDir, timeout: 180_000, maxBuffer: 10 * 1024 * 1024 }
  let output = ''
  try {
    const migrate = await run('npx', ['--no', '--', 'prisma', 'migrate', 'dev', '--name', migrationName(name)], options)
    output += migrate.stdout
    const generate = await run('npx', ['--no', '--', 'prisma', 'generate'], options)
    output += generate.stdout
    return { ok: true, output: output.slice(-2000) }
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string }
    const failed = (e.stdout ?? '') + (e.stderr ?? '') || e.message || 'unknown error'
    return { ok: false, output: (output + failed).slice(-3000) }
  }
}

/** A migration name Prisma accepts: lowercase words joined by `_`, at most 60 characters. */
export function migrationName(name: string): string {
  const clean = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60)
    .replace(/_+$/, '')
  return clean || 'ai_make'
}

/**
 * @deprecated Runs `prisma migrate dev` + `prisma generate` now: `db push`
 * leaves no migration history, which `assertMigrated` refuses. Use
 * {@link runPrismaMigrate}, which takes the migration name.
 */
export async function runPrismaPush(baseDir: string): Promise<PrismaPushResult> {
  return runPrismaMigrate(baseDir, 'ai_make')
}
