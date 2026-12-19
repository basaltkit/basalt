import type { Names } from './names.js'
import { DEFAULT_RESOURCE_FIELDS, entityLine, inputLine, mappedValue, rowMember, sampleValue, type ResourceField } from './resource-fields.js'

/** A file the generator produces, path relative to the project root. */
export interface GeneratedFile {
  path: string
  content: string
}

/** Which Prisma client a generated repository types itself against. */
export interface PrismaClientRef {
  /** Module specifier, written into the generated file as-is. Relative paths are from `src/modules/<name>/`. */
  import: string
  /** Name of the exported client type. */
  type: string
}

export interface GeneratorOptions {
  /**
   * Module folder under `src/modules/` (`--module=academic`): the resource's
   * files go to `src/modules/academic/<resource>.*.ts`, so one module can hold
   * several resources. Default: the resource's own name.
   */
  module?: string
  /** Generate a Prisma-backed repository (and a schema.prisma model) instead of in-memory. */
  prisma?: boolean
  /**
   * Generate a SQLite-backed repository (`node:sqlite`, no ORM) instead of
   * in-memory, plus the `CREATE TABLE` migration step. The repository takes the
   * app's `DatabaseSync` handle, which the plugin gets from `database()` in
   * `src/db.ts`; the `make:*` commands create that module when the project has
   * none and append the table to its `MIGRATIONS`.
   *
   * Tenant-owned resources are isolated by an indexed `tenant_id` column only
   * (`tenant: 'column'`): one SQLite file has no schemas to split tenants into.
   * Ignored when `prisma` is set.
   */
  sqlite?: boolean
  /**
   * The Prisma client the repository is typed against. Defaults to
   * `PrismaClient` from `@prisma/client`.
   *
   * An application with more than one client — schema-per-tenant,
   * database-per-tenant, a read replica — needs the other one, and against it
   * the default either fails to compile or, worse, compiles and points at the
   * wrong models.
   *
   * ```ts
   * prismaClient: { import: '../../tenant-db.js', type: 'TenantDb' }
   * ```
   */
  prismaClient?: PrismaClientRef
  /**
   * Where the generated test gets the app's Prisma client. Set, a Prisma-backed
   * resource's test registers `prismaPlugin({ client })` with it and runs
   * against the app's database; the import fails without a database URL, and
   * the suite then skips instead of failing. Unset, the test has no client and
   * every request answers 500 (`DbUnavailableError`).
   *
   * ```ts
   * testClient: { import: '../src/db.js', export: 'db' } // relative to tests/
   * ```
   *
   * The `make:*` commands set it when the project has the scaffold's
   * `src/db.ts`.
   */
  testClient?: { import: string; export: string }
  /**
   * Add a soft-delete column (`deletedAt`): `delete` marks the row instead of
   * removing it, `list`/`find` skip soft-deleted rows, and a `restore()` method
   * (+ `POST /…/:id/restore` route) brings it back.
   */
  softDelete?: boolean
  /**
   * The resource's domain fields. Default: one required `name` string — what
   * `make:resource` has always generated. `make:crud` passes the fields of the
   * existing Prisma model.
   */
  fields?: readonly ResourceField[]
  /**
   * Require an authenticated user on every generated route (`meta.auth`,
   * enforced by `@basaltkit/auth`'s `authPlugin`; the adapters refuse to boot
   * when no plugin enforces it). Default: `true` — secure by default. Pass
   * `false` (CLI: `--public`, or `--no-auth`) only for a deliberately public resource.
   */
  auth?: boolean
  /**
   * Treat the resource as tenant-owned, and say how tenants are isolated.
   * Every mode is fail-closed: each repository call starts with
   * `requireTenantId()` from `@basaltkit/tenancy` (no tenant → 400, never
   * unscoped).
   *
   * - `true` / `'column'` — a shared database: the Prisma model gets an indexed
   *   `tenantId` column and every query filters on it.
   * - `'schema'` / `'database'` — schema- or database-per-tenant: isolation is
   *   physical, so the model has **no** `tenantId` column and queries are not
   *   filtered; they run on the tenant's own client from `db()`, which
   *   `prismaPlugin` resolves per tenant. The in-memory repository is
   *   partitioned per tenant in every mode.
   *
   * Default: `false` here; the `make:*` CLI commands turn on `'column'` when
   * the project depends on `@basaltkit/tenancy` (opt out with `--no-tenant`).
   * The isolation mode is never guessed — pass `--tenant=schema` /
   * `--tenant=database`, or set it in `generatorCommands({ tenant: 'schema' })`.
   */
  tenant?: boolean | TenantMode
  /**
   * Shape of the generated service.
   *
   * `true` — the CRUD service delegating to the sibling repository (what
   * `make:resource` emits, and the default of the programmatic API).
   * `false` — a minimal domain service: the class, its injection token and a
   * constructor with no dependencies, importing nothing but `@basaltkit/core`,
   * so the file compiles on its own.
   *
   * Left undefined, `basalt make:service <Name>` decides per invocation: CRUD
   * when the sibling `<name>.repository.ts` and `<name>.schema.ts` are already
   * in the target directory (see {@link expectedSiblings}), minimal when
   * they are not — a service importing files nobody generated does not
   * compile (TS2307). Force either shape with `--crud` / `--no-crud`.
   */
  crud?: boolean
}

/** How a tenant-owned resource is isolated: a `tenantId` column, or a schema/database per tenant. */
export type TenantMode = 'column' | 'schema' | 'database'

export const TENANT_MODES: readonly TenantMode[] = ['column', 'schema', 'database']

/** The isolation mode `options.tenant` asks for, or `undefined` when the resource is not tenant-owned. */
export function tenantMode(options: GeneratorOptions): TenantMode | undefined {
  if (options.tenant === true) return 'column'
  return options.tenant === false || options.tenant === undefined ? undefined : options.tenant
}

const dir = (n: Names) => `src/modules/${n.module ?? n.kebab}`

/** The artifacts that live inside a resource module (the test lives in `tests/`). */
export type ModuleArtifact = 'schema' | 'repository' | 'service' | 'plugin' | 'routes'

/**
 * Path of one artifact of a resource module — the single place the layout
 * `src/modules/<name>/<name>.<artifact>.ts` is spelled out, so the generators
 * and the sibling check (`expectedSiblings`) cannot drift apart.
 */
export function moduleFile(n: Names, artifact: ModuleArtifact): string {
  return `${dir(n)}/${n.kebab}.${artifact}.ts`
}

export function schemaFile(n: Names, options: GeneratorOptions = {}): GeneratedFile {
  const soft = options.softDelete ? '\n  deletedAt: z.string().nullable(),' : ''
  const fields = options.fields ?? DEFAULT_RESOURCE_FIELDS
  const entity = fields.map(entityLine).join('\n')
  const input = fields.map(inputLine).join('\n')
  return {
    path: `${dir(n)}/${n.kebab}.schema.ts`,
    content: `import { z } from 'zod'

export const ${n.pascal}Schema = z.object({
  id: z.string(),
${entity}
  createdAt: z.string(),
  updatedAt: z.string(),${soft}
})
export type ${n.pascal} = z.infer<typeof ${n.pascal}Schema>

export const Create${n.pascal}Schema = z.object({
${input}
})
export type Create${n.pascal}Input = z.infer<typeof Create${n.pascal}Schema>

export const Update${n.pascal}Schema = Create${n.pascal}Schema.partial()
export type Update${n.pascal}Input = z.infer<typeof Update${n.pascal}Schema>
`,
  }
}

const repositoryInterface = (n: Names, soft: boolean): string => `export interface ${n.pascal}Repository {
  list(): Promise<${n.pascal}[]>
  find(id: string): Promise<${n.pascal} | null>
  create(input: Create${n.pascal}Input): Promise<${n.pascal}>
  update(id: string, input: Update${n.pascal}Input): Promise<${n.pascal} | null>
  delete(id: string): Promise<boolean>${soft ? '\n  restore(id: string): Promise<boolean>' : ''}
}`

function prismaRepository(n: Names, soft: boolean, prismaClient?: PrismaClientRef, tenant?: TenantMode, fields: readonly ResourceField[] = DEFAULT_RESOURCE_FIELDS): string {
  const members = fields.map((f) => `${rowMember(f)}; `).join('')
  const rowType = soft
    ? `{ id: string; ${members}createdAt: Date; updatedAt: Date; deletedAt: Date | null }`
    : `{ id: string; ${members}createdAt: Date; updatedAt: Date }`
  const mapped = fields.map((f) => `  ${f.name}: ${mappedValue(f)},\n`).join('')
  const mapper = soft
    ? `  id: r.id,
${mapped}  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  deletedAt: r.deletedAt ? r.deletedAt.toISOString() : null,`
    : `  id: r.id,
${mapped}  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),`
  if (tenant === 'column') return tenantPrismaRepository(n, soft, rowType, mapper, prismaClient)
  const listCall = soft ? 'findMany({ where: { deletedAt: null } })' : 'findMany()'
  const findCall = soft ? 'findFirst({ where: { id, deletedAt: null } })' : 'findUnique({ where: { id } })'
  const deleteBody = soft
    ? `await this.records.update({ where: { id }, data: { deletedAt: new Date() } })`
    : `await this.records.delete({ where: { id } })`
  const restore = soft
    ? `

  async restore(id: string): Promise<boolean> {
    try {
      await this.records.update({ where: { id }, data: { deletedAt: null } })
      return true
    } catch {
      return false
    }
  }`
    : ''
  const client = prismaClient ?? { import: '@prisma/client', type: 'PrismaClient' }
  const isolated = tenant === 'schema' || tenant === 'database'
  const docs = isolated
    ? `/**
 * Prisma-backed, tenant-owned with ${tenant}-per-tenant isolation: each tenant's
 * rows live in its own ${tenant}, so the model has no \`tenantId\` column and
 * queries carry no tenant filter. Every access first requires a resolved tenant
 * (\`requireTenantId()\` throws TENANT_REQUIRED, 400 — never a query without one)
 * and then runs on that tenant's client from \`db()\`, which prismaPlugin
 * (\`${tenant === 'schema' ? 'schemaPerTenant' : 'forTenant'}\`) resolves per tenant. Requires a \`${n.pascal}\` model in the
 * tenant schema.prisma.
 */`
    : `/** Prisma-backed. Requires prismaPlugin configured and a \`${n.pascal}\` model in schema.prisma. */`
  const records = isolated
    ? `  private get records() {
    requireTenantId() // fail closed: no tenant, no tenant client, no query
    return db<${client.type}>().${n.camel}
  }`
    : `  private get records() {
    return db<${client.type}>().${n.camel}
  }`
  return `import { createToken } from '@basaltkit/core'
import { db } from '@basaltkit/prisma'${isolated ? `\nimport { requireTenantId } from '@basaltkit/tenancy'` : ''}
import type { ${client.type} } from '${client.import}'
import type { ${n.pascal}, Create${n.pascal}Input, Update${n.pascal}Input } from './${n.kebab}.schema.js'

// Map the Prisma row (Date columns) to the API type (ISO-string timestamps).
const to${n.pascal} = (r: ${rowType}): ${n.pascal} => ({
${mapper}
})

${repositoryInterface(n, soft)}

${docs}
export class Prisma${n.pascal}Repository implements ${n.pascal}Repository {
${records}

  async list(): Promise<${n.pascal}[]> {
    return (await this.records.${listCall}).map(to${n.pascal})
  }

  async find(id: string): Promise<${n.pascal} | null> {
    const r = await this.records.${findCall}
    return r ? to${n.pascal}(r) : null
  }

  async create(input: Create${n.pascal}Input): Promise<${n.pascal}> {
    return to${n.pascal}(await this.records.create({ data: input }))
  }

  async update(id: string, input: Update${n.pascal}Input): Promise<${n.pascal} | null> {
    try {
      return to${n.pascal}(await this.records.update({ where: { id }, data: input }))
    } catch {
      return null
    }
  }

  async delete(id: string): Promise<boolean> {
    try {
      ${deleteBody}
      return true
    } catch {
      return false
    }
  }${restore}
}

export const ${n.constant}_REPOSITORY = createToken<${n.pascal}Repository>('${n.kebab}.repository')
`
}

/**
 * Tenant-owned Prisma repository: every query carries `tenantId` from the
 * request context (`requireTenantId()` fails closed — no tenant, no query), and
 * by-id writes use `updateMany`/`deleteMany` so a row of another tenant is
 * simply "not found" instead of being modified.
 */
function tenantPrismaRepository(
  n: Names,
  soft: boolean,
  rowType: string,
  mapper: string,
  prismaClient?: PrismaClientRef,
): string {
  const live = soft ? ', deletedAt: null' : ''
  const deleteBody = soft
    ? `const { count } = await this.records.updateMany({
      where: { id, tenantId: requireTenantId(), deletedAt: null },
      data: { deletedAt: new Date() },
    })
    return count > 0`
    : `const { count } = await this.records.deleteMany({ where: { id, tenantId: requireTenantId() } })
    return count > 0`
  const restore = soft
    ? `

  async restore(id: string): Promise<boolean> {
    const { count } = await this.records.updateMany({
      where: { id, tenantId: requireTenantId(), deletedAt: { not: null } },
      data: { deletedAt: null },
    })
    return count > 0
  }`
    : ''
  const client = prismaClient ?? { import: '@prisma/client', type: 'PrismaClient' }
  return `import { createToken } from '@basaltkit/core'
import { db } from '@basaltkit/prisma'
import { requireTenantId } from '@basaltkit/tenancy'
import type { ${client.type} } from '${client.import}'
import type { ${n.pascal}, Create${n.pascal}Input, Update${n.pascal}Input } from './${n.kebab}.schema.js'

// Map the Prisma row (Date columns) to the API type (ISO-string timestamps).
const to${n.pascal} = (r: ${rowType}): ${n.pascal} => ({
${mapper}
})

${repositoryInterface(n, soft)}

/**
 * Prisma-backed, tenant-owned. Requires prismaPlugin configured and a \`${n.pascal}\`
 * model (with \`tenantId\`) in schema.prisma. Every query is scoped to the
 * context tenant; with no tenant resolved it throws TENANT_REQUIRED (400).
 */
export class Prisma${n.pascal}Repository implements ${n.pascal}Repository {
  private get records() {
    return db<${client.type}>().${n.camel}
  }

  async list(): Promise<${n.pascal}[]> {
    return (await this.records.findMany({ where: { tenantId: requireTenantId()${live} } })).map(to${n.pascal})
  }

  async find(id: string): Promise<${n.pascal} | null> {
    const r = await this.records.findFirst({ where: { id, tenantId: requireTenantId()${live} } })
    return r ? to${n.pascal}(r) : null
  }

  async create(input: Create${n.pascal}Input): Promise<${n.pascal}> {
    return to${n.pascal}(await this.records.create({ data: { ...input, tenantId: requireTenantId() } }))
  }

  async update(id: string, input: Update${n.pascal}Input): Promise<${n.pascal} | null> {
    const { count } = await this.records.updateMany({ where: { id, tenantId: requireTenantId()${live} }, data: input })
    return count > 0 ? this.find(id) : null
  }

  async delete(id: string): Promise<boolean> {
    ${deleteBody}
  }${restore}
}

export const ${n.constant}_REPOSITORY = createToken<${n.pascal}Repository>('${n.kebab}.repository')
`
}

function memoryRepository(n: Names, soft: boolean, tenant = false): string {
  const createFields = soft ? 'createdAt: now, updatedAt: now, deletedAt: null' : 'createdAt: now, updatedAt: now'
  const listBody = soft
    ? 'return [...this.items.values()].filter((i) => i.deletedAt === null)'
    : 'return [...this.items.values()]'
  const findBody = soft
    ? `const item = this.items.get(id)
    return item && item.deletedAt === null ? item : null`
    : 'return this.items.get(id) ?? null'
  const updateGuard = soft ? ' || existing.deletedAt !== null' : ''
  const deleteBody = soft
    ? `const existing = this.items.get(id)
    if (!existing || existing.deletedAt !== null) return false
    this.items.set(id, { ...existing, deletedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
    return true`
    : 'return this.items.delete(id)'
  const restore = soft
    ? `

  async restore(id: string): Promise<boolean> {
    const existing = this.items.get(id)
    if (!existing || existing.deletedAt === null) return false
    this.items.set(id, { ...existing, deletedAt: null, updatedAt: new Date().toISOString() })
    return true
  }`
    : ''
  const tenancyImport = tenant ? `\nimport { requireTenantId } from '@basaltkit/tenancy'` : ''
  const storage = tenant
    ? `  // Tenant-owned: one partition per tenant. \`requireTenantId()\` fails closed
  // (TENANT_REQUIRED, 400) when no tenant is resolved — never a shared view.
  private readonly byTenant = new Map<string, Map<string, ${n.pascal}>>()

  private get items(): Map<string, ${n.pascal}> {
    const tenantId = requireTenantId()
    let items = this.byTenant.get(tenantId)
    if (!items) {
      items = new Map()
      this.byTenant.set(tenantId, items)
    }
    return items
  }`
    : `  private readonly items = new Map<string, ${n.pascal}>()`
  return `import { randomUUID } from 'node:crypto'
import { createToken } from '@basaltkit/core'${tenancyImport}
import type { ${n.pascal}, Create${n.pascal}Input, Update${n.pascal}Input } from './${n.kebab}.schema.js'

${repositoryInterface(n, soft)}

/** In-memory implementation — pass --sqlite or --prisma to generate one backed by a database. */
export class InMemory${n.pascal}Repository implements ${n.pascal}Repository {
${storage}

  async list(): Promise<${n.pascal}[]> {
    ${listBody}
  }

  async find(id: string): Promise<${n.pascal} | null> {
    ${findBody}
  }

  async create(input: Create${n.pascal}Input): Promise<${n.pascal}> {
    const now = new Date().toISOString()
    const item: ${n.pascal} = { id: randomUUID(), ...input, ${createFields} }
    this.items.set(item.id, item)
    return item
  }

  async update(id: string, input: Update${n.pascal}Input): Promise<${n.pascal} | null> {
    const existing = this.items.get(id)
    if (!existing${updateGuard}) return null
    const updated: ${n.pascal} = { ...existing, ...input, updatedAt: new Date().toISOString() }
    this.items.set(id, updated)
    return updated
  }

  async delete(id: string): Promise<boolean> {
    ${deleteBody}
  }${restore}
}

export const ${n.constant}_REPOSITORY = createToken<${n.pascal}Repository>('${n.kebab}.repository')
`
}

/** The SQLite repository is asked for (and the Prisma one, which wins, is not). */
export const usesSqlite = (options: GeneratorOptions): boolean => options.sqlite === true && options.prisma !== true

/** `projects`, `blog_posts`: the resource's SQLite table. */
export const sqliteTable = (n: Names): string => n.pluralKebab.replace(/-/g, '_')

/** Refuses a tenant isolation SQLite cannot give: one file has no schema or database per tenant. */
function sqliteTenant(options: GeneratorOptions): boolean {
  const mode = tenantMode(options)
  if (mode === 'schema' || mode === 'database') {
    throw new Error(`SQLite isolates tenants by a tenant_id column only; ${mode}-per-tenant needs Prisma (--prisma).`)
  }
  return mode === 'column'
}

/**
 * SQLite-backed repository over `node:sqlite`. Every statement uses `?`
 * placeholders; a tenant-owned one carries `requireTenantId()` in every WHERE,
 * so a row of another tenant is simply "not found".
 */
function sqliteRepository(n: Names, soft: boolean, tenant: boolean): string {
  const table = sqliteTable(n)
  const scope = tenant ? ['tenant_id = ?'] : []
  const scopeArgs = tenant ? ['requireTenantId()'] : []
  const live = soft ? ['deleted_at IS NULL'] : []
  const where = (conds: string[]) => (conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '')
  const byId = ['id = ?', ...scope]
  const byIdArgs = ['id', ...scopeArgs].join(', ')
  const insertColumns = ['id', ...(tenant ? ['tenant_id'] : []), 'name', 'created_at', 'updated_at']
  const insertArgs = ['item.id', ...scopeArgs, 'item.name', 'now', 'now'].join(', ')
  const deleteBody = soft
    ? `const { changes } = this.db
      .prepare('UPDATE ${table} SET deleted_at = ?, updated_at = ?${where([...byId, ...live])}')
      .run(now, now, ${byIdArgs})
    return Number(changes) > 0`
    : `const { changes } = this.db.prepare('DELETE FROM ${table}${where(byId)}').run(${byIdArgs})
    return Number(changes) > 0`
  const restore = soft
    ? `

  async restore(id: string): Promise<boolean> {
    const { changes } = this.db
      .prepare('UPDATE ${table} SET deleted_at = NULL, updated_at = ?${where([...byId, 'deleted_at IS NOT NULL'])}')
      .run(new Date().toISOString(), ${byIdArgs})
    return Number(changes) > 0
  }`
    : ''
  const docs = tenant
    ? `/**
 * SQLite-backed, tenant-owned: every statement filters on the context tenant
 * (\`requireTenantId()\` — no tenant resolved, no query: TENANT_REQUIRED, 400), so
 * a row of another tenant is "not found". The table is created by its step in
 * \`MIGRATIONS\` (src/db.ts).
 */`
    : `/** SQLite-backed. The table is created by its step in \`MIGRATIONS\` (src/db.ts). */`
  return `import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { createToken } from '@basaltkit/core'${tenant ? `\nimport { requireTenantId } from '@basaltkit/tenancy'` : ''}
import type { ${n.pascal}, Create${n.pascal}Input, Update${n.pascal}Input } from './${n.kebab}.schema.js'

// The row as SQLite stores it (snake_case columns), mapped to the API type.
interface ${n.pascal}Row {
  id: string
  name: string
  created_at: string
  updated_at: string${soft ? '\n  deleted_at: string | null' : ''}
}

const to${n.pascal} = (r: ${n.pascal}Row): ${n.pascal} => ({
  id: r.id,
  name: r.name,
  createdAt: r.created_at,
  updatedAt: r.updated_at,${soft ? '\n  deletedAt: r.deleted_at,' : ''}
})

${repositoryInterface(n, soft)}

${docs}
export class Sqlite${n.pascal}Repository implements ${n.pascal}Repository {
  constructor(private readonly db: DatabaseSync) {}

  async list(): Promise<${n.pascal}[]> {
    const rows = this.db.prepare('SELECT * FROM ${table}${where([...scope, ...live])} ORDER BY created_at').all(${scopeArgs.join(', ')})
    return (rows as unknown as ${n.pascal}Row[]).map(to${n.pascal})
  }

  async find(id: string): Promise<${n.pascal} | null> {
    const row = this.db.prepare('SELECT * FROM ${table}${where([...byId, ...live])}').get(${byIdArgs})
    return row ? to${n.pascal}(row as unknown as ${n.pascal}Row) : null
  }

  async create(input: Create${n.pascal}Input): Promise<${n.pascal}> {
    const now = new Date().toISOString()
    const item: ${n.pascal} = { id: randomUUID(), ...input, createdAt: now, updatedAt: now${soft ? ', deletedAt: null' : ''} }
    this.db
      .prepare('INSERT INTO ${table} (${insertColumns.join(', ')}) VALUES (${insertColumns.map(() => '?').join(', ')})')
      .run(${insertArgs})
    return item
  }

  async update(id: string, input: Update${n.pascal}Input): Promise<${n.pascal} | null> {
    const existing = await this.find(id)
    if (!existing) return null
    const updated: ${n.pascal} = { ...existing, ...input, updatedAt: new Date().toISOString() }
    this.db
      .prepare('UPDATE ${table} SET name = ?, updated_at = ?${where([...byId, ...live])}')
      .run(updated.name, updated.updatedAt, ${byIdArgs})
    return updated
  }

  async delete(id: string): Promise<boolean> {${soft ? '\n    const now = new Date().toISOString()' : ''}
    ${deleteBody}
  }${restore}
}

export const ${n.constant}_REPOSITORY = createToken<${n.pascal}Repository>('${n.kebab}.repository')
`
}

export function repositoryFile(n: Names, options: GeneratorOptions = {}): GeneratedFile {
  const soft = options.softDelete === true
  return {
    path: `${dir(n)}/${n.kebab}.repository.ts`,
    content: options.prisma
      ? prismaRepository(n, soft, options.prismaClient, tenantMode(options), options.fields)
      : usesSqlite(options)
        ? sqliteRepository(n, soft, sqliteTenant(options))
        : memoryRepository(n, soft, tenantMode(options) !== undefined),
  }
}

/** The `CREATE TABLE` step for the resource, as SQL (no comments). */
export function sqliteMigration(n: Names, options: GeneratorOptions = {}): string {
  const table = sqliteTable(n)
  const tenant = sqliteTenant(options)
  const columns = [
    'id         TEXT PRIMARY KEY',
    ...(tenant ? ['tenant_id  TEXT NOT NULL'] : []),
    'name       TEXT NOT NULL',
    'created_at TEXT NOT NULL',
    'updated_at TEXT NOT NULL',
    ...(options.softDelete ? ['deleted_at TEXT'] : []),
  ]
  const index = tenant ? `\nCREATE INDEX ${table}_tenant ON ${table} (tenant_id);` : ''
  return `CREATE TABLE ${table} (\n${columns.map((c) => `  ${c}`).join(',\n')}\n);${index}`
}

/** The migration step as a file (emitted with --sqlite), for a project whose src/db.ts the generator cannot extend. */
export function sqliteMigrationFile(n: Names, options: GeneratorOptions = {}): GeneratedFile {
  return {
    path: `${dir(n)}/${n.kebab}.sql`,
    content: `-- Add this step to the END of the MIGRATIONS array in src/db.ts — never edit a
-- step that has already run somewhere.
${sqliteMigration(n, options)}
`,
  }
}

/** One `MIGRATIONS` element: the SQL in a template literal, indented like the array. */
export const sqliteMigrationStep = (sql: string): string => `  \`${sql.split('\n').join('\n   ')}\`,`

/** `src/db.ts` for a project with no database yet: one SQLite file, migrated on first use. */
export function sqliteDatabaseModule(steps: string[]): string {
  return `import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { env } from './env.js'

/**
 * The app's tables, in order. Each step runs once and is recorded in
 * \`app_migrations\`; to change the schema, append a step — never edit one that
 * has already run somewhere. \`basalt make:resource\` appends its table here.
 */
const MIGRATIONS: string[] = [
${steps.join('\n')}
]

let shared: DatabaseSync | undefined

/** The app's database, opened and migrated on first use. Tests get a fresh in-memory one. */
export function database(): DatabaseSync {
  shared ??= openDatabase(env.NODE_ENV === 'test' ? ':memory:' : env.DATABASE_PATH)
  return shared
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
  db.exec('CREATE TABLE IF NOT EXISTS app_migrations (step INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
  const done = new Set(
    (db.prepare('SELECT step FROM app_migrations').all() as { step: number }[]).map((row) => row.step),
  )
  MIGRATIONS.forEach((sql, step) => {
    if (done.has(step)) return
    // A step that fails is undone whole: the file is never half-migrated.
    db.exec('BEGIN')
    try {
      db.exec(sql)
      db.prepare('INSERT INTO app_migrations (step, applied_at) VALUES (?, ?)').run(step, new Date().toISOString())
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })
  return db
}
`
}

/**
 * A service with no repository behind it: orchestration, rules, transactions —
 * whatever the domain needs. It imports nothing it does not have, so it
 * compiles the moment it is written.
 */
function minimalService(n: Names): string {
  return `import { createToken } from '@basaltkit/core'

/**
 * ${n.pascal} domain service.
 *
 * Generated in its minimal shape: no \`${n.kebab}.repository.ts\` / \`${n.kebab}.schema.ts\`
 * was found next to it, so this service owns its own logic and imports nothing
 * it does not have.
 *
 * TODO: add the methods this service owns, and take what they need through the
 * constructor. For a CRUD service over a generated repository + schema, run
 * \`basalt make:resource ${n.pascal}\` (the whole vertical) or, next to existing
 * sibling files, \`basalt make:service ${n.pascal} --crud\`.
 */
export class ${n.pascal}Service {
  // Inject dependencies here, e.g. \`constructor(private readonly clock: Clock) {}\`,
  // and resolve them where the plugin registers the service.
  constructor() {}
}

export const ${n.constant}_SERVICE = createToken<${n.pascal}Service>('${n.kebab}.service')
`
}

export function serviceFile(n: Names, options: GeneratorOptions = {}): GeneratedFile {
  if (options.crud === false) return { path: `${dir(n)}/${n.kebab}.service.ts`, content: minimalService(n) }
  const restore = options.softDelete
    ? `

  restore(id: string) {
    return this.repository.restore(id)
  }`
    : ''
  return {
    path: `${dir(n)}/${n.kebab}.service.ts`,
    content: `import { createToken } from '@basaltkit/core'
import type { ${n.pascal}Repository } from './${n.kebab}.repository.js'
import type { Create${n.pascal}Input, Update${n.pascal}Input } from './${n.kebab}.schema.js'

export class ${n.pascal}Service {
  constructor(private readonly repository: ${n.pascal}Repository) {}

  list() {
    return this.repository.list()
  }

  get(id: string) {
    return this.repository.find(id)
  }

  create(input: Create${n.pascal}Input) {
    return this.repository.create(input)
  }

  update(id: string, input: Update${n.pascal}Input) {
    return this.repository.update(id, input)
  }

  remove(id: string) {
    return this.repository.delete(id)
  }${restore}
}

export const ${n.constant}_SERVICE = createToken<${n.pascal}Service>('${n.kebab}.service')
`,
  }
}

export function pluginFile(n: Names, options: GeneratorOptions = {}): GeneratedFile {
  const sqlite = usesSqlite(options)
  const repoClass = options.prisma
    ? `Prisma${n.pascal}Repository`
    : sqlite
      ? `Sqlite${n.pascal}Repository`
      : `InMemory${n.pascal}Repository`
  return {
    path: `${dir(n)}/${n.kebab}.plugin.ts`,
    content: `import { definePlugin } from '@basaltkit/core'${sqlite ? `\nimport { database } from '../../db.js'` : ''}
import { ${n.constant}_REPOSITORY, ${repoClass} } from './${n.kebab}.repository.js'
import { ${n.constant}_SERVICE, ${n.pascal}Service } from './${n.kebab}.service.js'

export const ${n.camel}Plugin = definePlugin({
  name: 'app:${n.kebab}',
  register({ container }) {
    container.singleton(${n.constant}_REPOSITORY, () => new ${repoClass}(${sqlite ? 'database()' : ''}))
    container.singleton(
      ${n.constant}_SERVICE,
      (c) => new ${n.pascal}Service(c.get(${n.constant}_REPOSITORY)),
    )
  },
})
`,
  }
}

/** Prisma model block to paste into schema.prisma (emitted with --prisma). */
export function prismaModelFile(n: Names, options: GeneratorOptions = {}): GeneratedFile {
  const soft = options.softDelete ? '\n  deletedAt DateTime?' : ''
  const mode = tenantMode(options)
  const tenantColumn = mode === 'column' ? '\n  tenantId  String' : ''
  // `@@unique([tenantId, id])` is what another tenant-scoped model's composite
  // foreign key, `(tenantId, <fk>) → (tenantId, id)`, references: with it the
  // database refuses a link to another tenant's row (ai:doctor's
  // tenant-fk-not-composite rule asks for that key).
  const tenantIndex = mode === 'column' ? '\n\n  @@index([tenantId])\n  @@unique([tenantId, id])' : ''
  const header =
    mode === 'schema' || mode === 'database'
      ? `// Add this model to the TENANT schema.prisma (${mode}-per-tenant: no tenantId column —
// each tenant has its own ${mode}), then migrate every tenant.`
      : '// Add this model to your schema.prisma, then run `prisma migrate dev`.'
  return {
    path: `${dir(n)}/${n.kebab}.prisma`,
    content: `${header}
model ${n.pascal} {
  id        String   @id @default(cuid())${tenantColumn}
  name      String
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt${soft}${tenantIndex}
}
`,
  }
}

export function routesFile(n: Names, options: GeneratorOptions = {}): GeneratedFile {
  const restoreRoute = options.softDelete
    ? `
  route({
    method: 'POST',
    url: '/${n.pluralKebab}/:id/restore',
    params: z.object({ id: z.string() }),
    async handler({ params, reply }) {
      const restored = await service().restore(params.id)
      if (!restored) throw notFound()
      return reply.code(204).send()
    },
  }),
`
    : ''
  const auth = options.auth !== false
  // Applied to the exported array (not written per route) so every route —
  // including ones added later to the array — is covered.
  const authHelper = auth
    ? `
// Secure by default: every route below requires an authenticated user
// (\`meta.auth\`, enforced by authPlugin — the app refuses to boot without it).
// To make ONE route public, give it \`meta: { auth: false }\` deliberately.
const requireAuth = <R extends { meta?: Record<string, unknown> | undefined }>(r: R): R => ({
  ...r,
  meta: { auth: true, ...r.meta },
})
`
    : `
// PUBLIC: generated with --public — these routes accept anonymous callers.
`
  const authApply = auth ? '.map(requireAuth)' : ''
  return {
    path: `${dir(n)}/${n.kebab}.routes.ts`,
    content: `import { ctx, type Container } from '@basaltkit/core'
import { HttpError, route } from '@basaltkit/fastify'
import { z } from 'zod'
import { ${n.constant}_SERVICE } from './${n.kebab}.service.js'
import { Create${n.pascal}Schema, Update${n.pascal}Schema, ${n.pascal}Schema } from './${n.kebab}.schema.js'

const service = () => (ctx().container as Container).get(${n.constant}_SERVICE)
const notFound = () => new HttpError(404, '${n.constant}_NOT_FOUND', '${n.pascal} not found')
${authHelper}
export const ${n.camel}Routes = [
  route({
    method: 'GET',
    url: '/${n.pluralKebab}',
    response: { 200: z.array(${n.pascal}Schema) },
    async handler() {
      return service().list()
    },
  }),

  route({
    method: 'GET',
    url: '/${n.pluralKebab}/:id',
    params: z.object({ id: z.string() }),
    async handler({ params }) {
      const item = await service().get(params.id)
      if (!item) throw notFound()
      return item
    },
  }),

  route({
    method: 'POST',
    url: '/${n.pluralKebab}',
    body: Create${n.pascal}Schema,
    response: { 201: ${n.pascal}Schema },
    async handler({ body, reply }) {
      return reply.code(201).send(await service().create(body))
    },
  }),

  route({
    method: 'PATCH',
    url: '/${n.pluralKebab}/:id',
    params: z.object({ id: z.string() }),
    body: Update${n.pascal}Schema,
    async handler({ params, body }) {
      const item = await service().update(params.id, body)
      if (!item) throw notFound()
      return item
    },
  }),

  route({
    method: 'DELETE',
    url: '/${n.pluralKebab}/:id',
    params: z.object({ id: z.string() }),
    async handler({ params, reply }) {
      const removed = await service().remove(params.id)
      if (!removed) throw notFound()
      return reply.code(204).send()
    },
  }),
${restoreRoute}]${authApply}
`,
  }
}

export function testFile(n: Names, options: GeneratorOptions = {}): GeneratedFile {
  const auth = options.auth !== false
  // The bodies the test sends: a string field it can follow through create and
  // update (\`name\` by default), plus a sample of every other required field.
  const fields = options.fields ?? DEFAULT_RESOURCE_FIELDS
  const probe = fields.find((f) => f.type === 'string' || f.type === 'text')
  const others = fields.filter((f) => f !== probe && !f.optional && !f.hasDefault)
  const literal = (members: string[]) => (members.length ? `{ ${members.join(', ')} }` : '{}')
  const body = (label: string) => literal([...(probe ? [probe] : []), ...others].map((f) => `${f.name}: ${sampleValue(f, label)}`))
  const patch = (label: string) => literal(probe ? [`${probe.name}: ${sampleValue(probe, label)}`] : [])
  const reads = (subject: string, label: string) => (probe ? `expect(${subject}.json().${probe.name}).toBe('${label}')` : `expect(${subject}.json().id).toBe(id)`)
  const tenant = tenantMode(options) !== undefined
  // A Prisma-backed resource is tested against the app's database: rows
  // outlive the run, so tenants are unique per run and counts are relative.
  const database = options.prisma === true && options.testClient !== undefined ? options.testClient : undefined
  const coreImport = auth ? `\nimport { definePlugin, ensureMetadata } from '@basaltkit/core'` : ''
  const fastifyImport = auth ? 'fastifyPlugin, HttpError, type RouteGuard' : 'fastifyPlugin'
  const authStub = auth
    ? `
// Stand-in for authPlugin: enforces \`meta.auth\` against the user impersonated
// by actingAs(), so the test proves the routes reject anonymous callers.
const testAuth = definePlugin({
  name: 'test:auth',
  register({ container }) {
    const metadata = ensureMetadata(container)
    const guard: RouteGuard = ({ route, context }) => {
      if (route.meta?.['auth'] === true && !context.user) throw new HttpError(401, 'AUTH_REQUIRED', 'Authentication required')
    }
    metadata.add('http:guards', guard)
    metadata.add('http:guarded-meta', 'auth')
  },
})
`
    : ''
  const resource = `${n.camel}Plugin, fastifyPlugin({ routes: ${n.camel}Routes })`
  const plugins = [database ? 'prismaPlugin({ client: client! })' : '', auth ? 'testAuth' : '', resource]
    .filter(Boolean)
    .join(', ')
  const acme = database ? 'acme' : "'acme'"
  const globex = database ? 'globex' : "'globex'"
  const actor = [auth ? `.actingAs({ id: 'user-1' })` : '', tenant ? `.asTenant(${acme})` : ''].join('')
  const anonymous = auth
    ? `

  it('rejects anonymous callers', async () => {
    const app = await boot()
    expect((await app.get('/${n.pluralKebab}'${tenant ? `, { tenant: ${acme} }` : ''})).statusCode).toBe(401)
    expect((await app.post('/${n.pluralKebab}', ${body('x')}${tenant ? `, { tenant: ${acme} }` : ''})).statusCode).toBe(401)
    await app.shutdown()
  })`
    : ''
  const isolation = tenant
    ? `

  it('keeps each tenant\\'s rows invisible to other tenants', async () => {
    const app = (await boot())${actor}
    const created = await app.post('/${n.pluralKebab}', ${body('Acme only')})
    const id = created.json().id

    const other = { ${auth ? "user: { id: 'user-2' }, " : ''}tenant: ${globex} }
    expect((await app.get('/${n.pluralKebab}', other)).json()).toHaveLength(0)
    expect((await app.get(\`/${n.pluralKebab}/\${id}\`, other)).statusCode).toBe(404)
    expect((await app.patch(\`/${n.pluralKebab}/\${id}\`, ${patch('Hijacked')}, other)).statusCode).toBe(404)
    expect((await app.delete(\`/${n.pluralKebab}/\${id}\`, other)).statusCode).toBe(404)
    ${reads(`(await app.get(\`/${n.pluralKebab}/\${id}\`))`, 'Acme only')}

    await app.shutdown()
  })`
    : ''
  const databaseSetup = database
    ? `
// Runs against the app's database: it needs a migrated one (the database URL
// set, as in .env.example, and \`pnpm db:migrate\` run). Without a URL the
// client cannot be imported and the suite skips instead of failing.
const client = await import('${database.import}').then((m) => m.${database.export}).catch(() => undefined)
${tenant ? '\n// The rows stay in the database: fresh tenants per run keep runs apart.\nconst acme = `acme-${randomUUID()}`\nconst globex = `globex-${randomUUID()}`\n' : ''}`
    : ''
  const imports = [
    `import { describe, expect, it } from 'vitest'`,
    ...(database && tenant ? [`import { randomUUID } from 'node:crypto'`] : []),
  ]
  const before = database ? `    const before = (await app.get('/${n.pluralKebab}')).json().length\n` : ''
  const count = (delta: string) => (database ? `before${delta}` : delta === '' ? '0' : '1')
  return {
    path: `tests/${n.kebab}.test.ts`,
    content: `${imports.join('\n')}${coreImport}
import { ${fastifyImport} } from '@basaltkit/fastify'${database ? "\nimport { prismaPlugin } from '@basaltkit/prisma'" : ''}
import { createTestApp } from '@basaltkit/testing'
import { ${n.camel}Plugin } from '../src/modules/${n.module ?? n.kebab}/${n.kebab}.plugin.js'
import { ${n.camel}Routes } from '../src/modules/${n.module ?? n.kebab}/${n.kebab}.routes.js'
${authStub}${databaseSetup}
const boot = () =>
  createTestApp({
    plugins: [${plugins}],
  })

describe${database ? '.skipIf(!client)' : ''}('${n.kebab} resource', () => {
  it('creates, lists, fetches, updates and deletes', async () => {
    const app = (await boot())${actor}
${before}
    const created = await app.post('/${n.pluralKebab}', ${body('First')})
    expect(created.statusCode).toBe(201)
    const id = created.json().id

    expect((await app.get('/${n.pluralKebab}')).json()).toHaveLength(${count(' + 1')})
    ${reads(`(await app.get(\`/${n.pluralKebab}/\${id}\`))`, 'First')}

    const updated = await app.patch(\`/${n.pluralKebab}/\${id}\`, ${patch('Renamed')})
    ${probe ? reads('updated', 'Renamed') : 'expect(updated.statusCode).toBe(200)'}

    expect((await app.delete(\`/${n.pluralKebab}/\${id}\`)).statusCode).toBe(204)
    expect((await app.get('/${n.pluralKebab}')).json()).toHaveLength(${count('')})

    await app.shutdown()
  })${anonymous}${isolation}
})
`,
  }
}
