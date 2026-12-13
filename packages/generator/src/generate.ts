import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { names, type Names } from './names.js'
import {
  pluginFile,
  prismaModelFile,
  repositoryFile,
  routesFile,
  moduleFile,
  schemaFile,
  serviceFile,
  sqliteDatabaseModule,
  sqliteMigrationFile,
  sqliteMigrationStep,
  testFile,
  usesSqlite,
  type GeneratedFile,
  type GeneratorOptions,
} from './templates.js'

export type { GeneratorOptions, PrismaClientRef } from './templates.js'

/** The kinds of artifact the generator can emit individually. */
export const GENERATORS = {
  schema: schemaFile,
  repository: repositoryFile,
  service: serviceFile,
  plugin: pluginFile,
  routes: routesFile,
  test: testFile,
} as const

export type GeneratorKind = keyof typeof GENERATORS

const GENERATOR_FNS = GENERATORS as Record<GeneratorKind, (n: Names, options?: GeneratorOptions) => GeneratedFile>

/** Generates a single artifact for a resource name. */
export function generate(kind: GeneratorKind, name: string, options: GeneratorOptions = {}): GeneratedFile {
  return GENERATOR_FNS[kind](names(name, options.module), options)
}

/** Generates the full resource vertical (schema → repository → service → plugin → routes → test). */
export function generateResource(name: string, options: GeneratorOptions = {}): GeneratedFile[] {
  const n: Names = names(name, options.module)
  return [
    schemaFile(n, options),
    repositoryFile(n, options),
    ...(options.prisma ? [prismaModelFile(n, options)] : []),
    ...(usesSqlite(options) ? [sqliteMigrationFile(n, options)] : []),
    // The vertical always gets the CRUD service: the repository and schema it
    // imports are generated right here, in the same batch. Stated explicitly so
    // it does not ride on the default.
    serviceFile(n, { ...options, crud: true }),
    pluginFile(n, options),
    routesFile(n, options),
    testFile(n, options),
  ]
}

export class FileExistsError extends Error {
  constructor(readonly paths: string[]) {
    super(
      `Refusing to overwrite existing files (use force to replace):\n${paths
        .map((path) => `  ${path}`)
        .join('\n')}`,
    )
    this.name = 'FileExistsError'
  }
}

export interface WriteOptions {
  /** Project root the paths are resolved against. Default: process.cwd(). */
  baseDir?: string
  /** Overwrite existing files instead of refusing. Default: false. */
  force?: boolean
}

/**
 * What each artifact imports from the resource module but does not generate
 * itself. `make:resource` writes them all in one batch; a single `make:<kind>`
 * writes one file, and the ones it refers to have to be there already or the
 * file does not compile (TS2307).
 */
const SIBLINGS: Record<GeneratorKind, (n: Names) => string[]> = {
  schema: () => [],
  repository: (n) => [moduleFile(n, 'schema')],
  service: (n) => [moduleFile(n, 'repository'), moduleFile(n, 'schema')],
  plugin: (n) => [moduleFile(n, 'repository'), moduleFile(n, 'service')],
  routes: (n) => [moduleFile(n, 'service'), moduleFile(n, 'schema')],
  test: (n) => [moduleFile(n, 'plugin'), moduleFile(n, 'routes')],
}

/**
 * The files `kind` will import but not create, as project-relative paths.
 * Pure — it says nothing about what is on disk; see {@link missingSiblings}.
 *
 * A minimal service (`crud: false`) imports nothing, so it expects nothing.
 */
export function expectedSiblings(
  kind: GeneratorKind,
  name: string | Names,
  options: GeneratorOptions = {},
): string[] {
  if (kind === 'service' && options.crud === false) return []
  return SIBLINGS[kind](typeof name === 'string' ? names(name, options.module) : name)
}

/**
 * The subset of {@link expectedSiblings} that is not under `write.baseDir`
 * (default `process.cwd()`) — the files the generated artifact will import and
 * nobody has written. Empty for every kind once `make:resource` has run.
 *
 * The CLI prints these as a warning and generates the file anyway; tooling that
 * calls the generator programmatically (the dev-only `@basaltkit/ai` `make`
 * path, an MCP client, an editor extension) should surface them the same way —
 * {@link missingSiblingsWarning} renders the exact lines the CLI prints.
 */
export async function missingSiblings(
  kind: GeneratorKind,
  name: string,
  options: GeneratorOptions = {},
  write: WriteOptions = {},
): Promise<string[]> {
  const baseDir = resolve(write.baseDir ?? process.cwd())
  const missing: string[] = []
  for (const path of expectedSiblings(kind, name, options)) {
    const exists = await access(join(baseDir, path)).then(
      () => true,
      () => false,
    )
    if (!exists) missing.push(path)
  }
  return missing
}

/**
 * The warning the CLI prints when a generated artifact refers to files that do
 * not exist yet: what is missing, and the command that creates them. Empty
 * array when nothing is missing.
 */
export function missingSiblingsWarning(name: string, generatedPath: string, missing: string[]): string[] {
  if (missing.length === 0) return []
  const n = names(name)
  return [
    `Warning: ${generatedPath} imports ${missing.length} file(s) that do not exist yet:`,
    ...missing.map((path) => `  ${path}`),
    `  Generate the whole vertical with \`basalt make:resource ${n.pascal}\`, or write them yourself — until then this file does not compile.`,
  ]
}

/**
 * Whether the sibling files a CRUD service imports — `<name>.repository.ts`
 * and `<name>.schema.ts` in the module directory — are already under
 * `baseDir`. Both, or none: a service importing a file nobody generated does
 * not compile.
 *
 * This is what `basalt make:service <Name>` consults when neither `--crud` nor
 * `--no-crud` was given, and what a programmatic caller should consult before
 * calling `generate('service', …)` on its own — `generateResource` does not
 * need it (it writes the siblings itself).
 */
export async function serviceSiblingsExist(name: string, options: WriteOptions = {}, module?: string): Promise<boolean> {
  return (await missingSiblings('service', name, { crud: true, ...(module ? { module } : {}) }, options)).length === 0
}

/** Writes generated files to disk. Refuses to clobber unless `force`. */
export async function writeGenerated(
  files: GeneratedFile[],
  options: WriteOptions = {},
): Promise<string[]> {
  const baseDir = resolve(options.baseDir ?? process.cwd())

  if (!options.force) {
    const clashes: string[] = []
    for (const file of files) {
      const exists = await readFile(join(baseDir, file.path)).then(
        () => true,
        () => false,
      )
      if (exists) clashes.push(file.path)
    }
    if (clashes.length > 0) throw new FileExistsError(clashes)
  }

  const written: string[] = []
  for (const file of files) {
    const target = join(baseDir, file.path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.content)
    written.push(file.path)
  }
  return written.sort()
}

/** Where `make:resource --prisma` puts the model when the project has one schema file. */
export const PRISMA_SCHEMA = 'prisma/schema.prisma'

/**
 * Appends a generated model (the `.prisma` file of `make:resource --prisma`)
 * to `prisma/schema.prisma` under `write.baseDir`.
 *
 * - `'appended'` — the model is now at the end of the schema;
 * - `'present'` — the schema already declares a model of that name, and is
 *   left untouched (even with `force`: a model may hold hand-written fields);
 * - `'no schema'` — there is no `prisma/schema.prisma` (a multi-file schema, a
 *   custom path): the caller writes the `.prisma` file for the developer to paste.
 */
export async function appendPrismaModel(
  model: GeneratedFile,
  write: WriteOptions = {},
): Promise<{ result: 'appended' | 'present' | 'no schema'; path: string }> {
  const path = join(resolve(write.baseDir ?? process.cwd()), PRISMA_SCHEMA)
  let schema: string
  try {
    schema = await readFile(path, 'utf8')
  } catch {
    return { result: 'no schema', path }
  }
  // The block without its "paste this" comment lines.
  const block = model.content
    .split('\n')
    .filter((line) => !line.startsWith('//'))
    .join('\n')
    .trim()
  const name = /^model\s+(\w+)/m.exec(block)?.[1]
  if (name && new RegExp(`^model\\s+${name}\\s*\\{`, 'm').test(schema)) return { result: 'present', path }
  await writeFile(path, `${schema.trimEnd()}\n\n${block}\n`)
  return { result: 'appended', path }
}

/** The module `make:resource --sqlite` keeps the app's database and migrations in. */
export const SQLITE_DATABASE = 'src/db.ts'

/** What {@link addSqliteMigration} did with the table's migration step. */
export interface SqliteMigrationResult {
  /**
   * - `'created'` — the project had no `src/db.ts`: it now has one, opening a
   *   SQLite file and running this step first;
   * - `'appended'` — the step is now the last one in `MIGRATIONS`;
   * - `'present'` — a step already creates the table, and the file is left
   *   untouched (even with `force`: the table may hold hand-written columns);
   * - `'unrecognized'` — `src/db.ts` is not the SQLite module (no `MIGRATIONS`
   *   array, e.g. a Prisma app's): the caller writes the `.sql` file for the
   *   developer to place.
   */
  result: 'created' | 'appended' | 'present' | 'unrecognized'
  path: string
  /** With `'created'`: whether `DATABASE_PATH` is now in src/env.ts (or already was). */
  env?: boolean
}

/**
 * Puts a generated migration step (the `.sql` file of `make:resource --sqlite`)
 * into `src/db.ts` under `write.baseDir`, creating that module — and its
 * `DATABASE_PATH` in `src/env.ts`, and `data/` in `.gitignore` — when the
 * project has none.
 */
export async function addSqliteMigration(
  migration: GeneratedFile,
  write: WriteOptions = {},
): Promise<SqliteMigrationResult> {
  const baseDir = resolve(write.baseDir ?? process.cwd())
  const path = join(baseDir, SQLITE_DATABASE)
  // The SQL without its "add this step" comment lines.
  const sql = migration.content
    .split('\n')
    .filter((line) => !line.startsWith('--'))
    .join('\n')
    .trim()
  const step = sqliteMigrationStep(sql)
  let source: string
  try {
    source = await readFile(path, 'utf8')
  } catch {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, sqliteDatabaseModule([step]))
    await ignoreDataDir(baseDir)
    return { result: 'created', path, env: await addDatabasePathToEnv(baseDir) }
  }
  const anchor = /^const MIGRATIONS\b[^=\n]*=\s*\[/m.exec(source)
  if (!anchor) return { result: 'unrecognized', path }
  const table = /^CREATE TABLE\s+(\w+)/.exec(sql)?.[1]
  if (table && new RegExp(`CREATE TABLE\\s+(?:IF NOT EXISTS\\s+)?${table}\\b`, 'i').test(source)) {
    return { result: 'present', path }
  }
  // The array closes on the first line that is just `]` after it opens.
  const close = /^\]/m.exec(source.slice(anchor.index))
  if (!close) return { result: 'unrecognized', path }
  const at = anchor.index + close.index
  await writeFile(path, `${source.slice(0, at)}${step}\n${source.slice(at)}`)
  return { result: 'appended', path }
}

/**
 * Declares `DATABASE_PATH` in the scaffold's `src/env.ts`, right after
 * `NODE_ENV`. False when there is no such file or no `NODE_ENV:` line to
 * anchor on — the developer adds it.
 */
async function addDatabasePathToEnv(baseDir: string): Promise<boolean> {
  const path = join(baseDir, 'src', 'env.ts')
  let source: string
  try {
    source = await readFile(path, 'utf8')
  } catch {
    return false
  }
  if (/\bDATABASE_PATH\b/.test(source)) return true
  const anchor = /^([ \t]*)NODE_ENV:.*$/m.exec(source)
  if (!anchor) return false
  const indent = anchor[1] ?? ''
  const at = anchor.index + anchor[0].length
  const line = `\n${indent}// The SQLite file (src/db.ts). Tests use an in-memory database instead.\n${indent}DATABASE_PATH: z.string().default('./data/app.db'),`
  await writeFile(path, `${source.slice(0, at)}${line}${source.slice(at)}`)
  return true
}

/** Keeps the default database directory out of git, when the project has a .gitignore. */
async function ignoreDataDir(baseDir: string): Promise<void> {
  const path = join(baseDir, '.gitignore')
  let source: string
  try {
    source = await readFile(path, 'utf8')
  } catch {
    return
  }
  if (/^\/?data\/?$/m.test(source)) return
  await writeFile(path, `${source.trimEnd()}\ndata/\n`)
}

export interface AppRegistration {
  registered: boolean
  /** When not registered, why: 'src/app.ts not found', 'already registered', or 'shape'. */
  reason?: string
  appPath: string
}

/**
 * Wires a generated resource into `src/app.ts`: imports the plugin + routes,
 * adds the plugin to the `plugins` array and spreads the routes into
 * `fastifyPlugin({ routes: [...] })`.
 *
 * Best-effort and idempotent: if app.ts is missing, already wired, or does not
 * match the expected shape, it changes nothing and reports why — so the caller
 * can fall back to printing manual instructions. Never throws on shape.
 */
export async function registerResourceInApp(
  name: string,
  options: WriteOptions = {},
  module?: string,
): Promise<AppRegistration> {
  const baseDir = resolve(options.baseDir ?? process.cwd())
  const appPath = join(baseDir, 'src', 'app.ts')

  let source: string
  try {
    source = await readFile(appPath, 'utf8')
  } catch {
    return { registered: false, reason: 'src/app.ts not found', appPath }
  }

  const n = names(name, module)
  const pluginId = `${n.camel}Plugin`
  const routesId = `${n.camel}Routes`
  const folder = n.module ?? n.kebab
  const pluginImport = `import { ${pluginId} } from './modules/${folder}/${n.kebab}.plugin.js'`
  const routesImport = `import { ${routesId} } from './modules/${folder}/${n.kebab}.routes.js'`

  // Idempotent: if the plugin identifier already appears, do nothing.
  if (new RegExp(`\\b${pluginId}\\b`).test(source)) {
    return { registered: false, reason: 'already registered', appPath }
  }

  // Both anchors must be present, or we make no change (all-or-nothing).
  // Tolerate other options before `routes:` (e.g. `fastifyPlugin({ fastify: {...}, routes: [...] })`).
  const routesAnchor = /fastifyPlugin\(\s*\{[\s\S]*?\broutes:\s*\[/
  const pluginAnchor = /^([ \t]*)fastifyPlugin\(/m
  const imports = [...source.matchAll(/^import .*$/gm)]
  const lastImport = imports.at(-1)
  if (!lastImport || lastImport.index === undefined || !routesAnchor.test(source) || !pluginAnchor.test(source)) {
    return { registered: false, reason: 'app.ts does not use fastifyPlugin({ routes: [...] })', appPath }
  }

  let out = source
  // 1) imports — after the last top-level import line
  const insertAt = lastImport.index + lastImport[0].length
  out = `${out.slice(0, insertAt)}\n${pluginImport}\n${routesImport}${out.slice(insertAt)}`
  // 2) plugin — before the fastifyPlugin( line, matching its indentation
  out = out.replace(pluginAnchor, (_match, indent: string) => `${indent}${pluginId},\n${indent}fastifyPlugin(`)
  // 3) routes — spread into the front of the routes array
  out = out.replace(routesAnchor, (match) => `${match}...${routesId}, `)

  await writeFile(appPath, out)
  return { registered: true, appPath }
}
