import { readFile, stat } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { prismaFiles } from './model-fields.js'
import { parsePrismaSchema, type SchemaModel } from './prisma-schema.js'
import { MANAGED_FIELDS, type FieldType, type ResourceField } from './resource-fields.js'
import { tenantMode, type GeneratorOptions } from './templates.js'

/**
 * `basalt make:crud <Model>` (BK-014): the `make:resource` vertical — schema,
 * repository, service, plugin, routes, test — for a Prisma model that already
 * exists, with the model's own fields instead of the default `name`. Same
 * templates, same conventions, editable code; no runtime CRUD layer.
 *
 * The generated code keeps `make:resource`'s contract, so the model must
 * have it: `id String @id`, `createdAt DateTime` and `updatedAt DateTime`;
 * `deletedAt DateTime?` turns soft delete on. Fields the templates cannot
 * express (relations, lists, `Json`, `Decimal`, `BigInt`, `Bytes`,
 * `Unsupported`) are left out and listed, never half-generated.
 */

export class CrudModelError extends Error {}

export interface CrudPlan {
  fields: ResourceField[]
  softDelete: boolean
  /** The model has a `tenantId` column. */
  tenantColumn: boolean
  /** Fields left out, with why. */
  skipped: Array<{ name: string; reason: string; required: boolean }>
  /** Foreign-key scalars (generated as plain values): the test's samples will not satisfy them. */
  foreignKeys: string[]
  /** The schema files read, relative to the project root. */
  schemas: string[]
}

const SCALARS: Record<string, FieldType> = { String: 'string', Int: 'int', Float: 'float', Boolean: 'boolean', DateTime: 'datetime' }

/** Reads the schema and plans the resource for `model`. Throws {@link CrudModelError} with the fix. */
export async function planCrud(model: string, options: { baseDir?: string; schema?: string } = {}): Promise<CrudPlan> {
  const base = resolve(options.baseDir ?? '.')
  const schemaPath = resolve(base, options.schema ?? 'prisma/schema.prisma')
  const kind = await stat(schemaPath).catch(() => undefined)
  if (!kind) throw new CrudModelError(`${relative(base, schemaPath)} not found: point --schema at the schema that declares ${model} (a file, or the folder of a multi-file schema).`)
  const files = kind.isDirectory() ? await prismaFiles(schemaPath) : [schemaPath]
  const info = parsePrismaSchema(await Promise.all(files.map((file) => readFile(file, 'utf8'))))
  const found = info.models.find((m) => m.name === model)
  if (!found) {
    const known = info.models.map((m) => m.name)
    throw new CrudModelError(`No model ${model} in ${files.map((f) => relative(base, f)).join(', ')}.${known.length ? ` Models: ${known.join(', ')}.` : ''}`)
  }
  return { ...crudFields(found, info.enums), schemas: files.map((f) => relative(base, f)) }
}

/** The plan for one parsed model. */
export function crudFields(model: SchemaModel, enums: ReadonlyArray<{ name: string; values: string[] }>): Omit<CrudPlan, 'schemas'> {
  const field = (name: string) => model.fields.find((f) => f.name === name)
  const id = field('id')
  if (!id || !id.isId || id.type !== 'String' || id.isList) {
    throw new CrudModelError(`make:crud needs \`id String @id\` on ${model.name}: the generated routes and repository take the id as a string.${model.compoundId ? ' A compound @@id is not supported.' : ''}`)
  }
  for (const stamp of ['createdAt', 'updatedAt']) {
    const f = field(stamp)
    if (!f || f.type !== 'DateTime' || !f.isRequired || f.isList) {
      throw new CrudModelError(`make:crud needs \`${stamp} DateTime${stamp === 'createdAt' ? ' @default(now())' : ' @updatedAt'}\` on ${model.name}: the generated entity reports it. Add it to the model (and migrate), then run make:crud again.`)
    }
  }
  const deletedAt = field('deletedAt')
  if (deletedAt && (deletedAt.type !== 'DateTime' || deletedAt.isRequired || deletedAt.isList)) {
    throw new CrudModelError(`${model.name}.deletedAt must be \`DateTime?\` for soft delete.`)
  }
  const tenantId = field('tenantId')
  const fields: ResourceField[] = []
  const skipped: CrudPlan['skipped'] = []
  const foreignKeys = model.fields.flatMap((f) => f.relation?.fields ?? [])
  for (const f of model.fields) {
    if (MANAGED_FIELDS.includes(f.name)) continue
    const skip = (reason: string) => skipped.push({ name: f.name, reason, required: f.isRequired && !f.hasDefault && !f.isList })
    if (f.kind === 'object') {
      skip(`relation to ${f.type}${f.relation ? ` (its key ${f.relation.fields.join(', ')} is generated)` : ''}`)
      continue
    }
    if (f.isList) {
      skip(`list of ${f.type}`)
      continue
    }
    if (f.kind === 'unsupported') {
      skip('Unsupported(…) type')
      continue
    }
    const optional = !f.isRequired
    const hasDefault = f.hasDefault || f.isUpdatedAt
    if (f.kind === 'enum') {
      const values = enums.find((e) => e.name === f.type)?.values ?? []
      if (values.length === 0) {
        skip(`enum ${f.type} not found in the schema`)
        continue
      }
      fields.push({ name: f.name, type: 'enum', values, optional, ...(hasDefault ? { hasDefault } : {}) })
      continue
    }
    const type = SCALARS[f.type]
    if (!type) {
      skip(`type ${f.type} is not generated (string, int, float, boolean, datetime and enums are)`)
      continue
    }
    fields.push({ name: f.name, type, optional, ...(hasDefault ? { hasDefault } : {}) })
  }
  return { fields, softDelete: deletedAt !== undefined, tenantColumn: tenantId !== undefined, skipped, foreignKeys: foreignKeys.filter((k) => fields.some((f) => f.name === k)) }
}

/** Generator options for the plan, checked against the tenant isolation the invocation asked for. */
export function crudOptions(model: string, plan: CrudPlan, options: GeneratorOptions, softDeleteFlag: boolean | undefined): GeneratorOptions {
  if (options.sqlite) throw new CrudModelError('make:crud generates a Prisma repository for an existing Prisma model: --sqlite does not apply.')
  if (softDeleteFlag === true && !plan.softDelete) throw new CrudModelError(`--soft-delete needs \`deletedAt DateTime?\` on ${model}; it has none.`)
  const mode = tenantMode(options)
  if (mode === 'column' && !plan.tenantColumn) {
    throw new CrudModelError(`${model} has no tenantId column, so --tenant=column cannot scope it. A model in a tenant schema or database: --tenant=schema (or --tenant=database). A shared model: --no-tenant.`)
  }
  return { ...options, prisma: true, sqlite: false, softDelete: plan.softDelete, fields: plan.fields }
}

/** What to tell the developer after generating. */
export function crudNote(model: string, plan: CrudPlan, options: GeneratorOptions): string {
  const lines = [`Fields of ${model} (${plan.schemas.join(', ')}): ${plan.fields.map((f) => `${f.name}${f.optional ? '?' : ''}`).join(', ') || 'none besides the managed ones'}.`]
  if (plan.softDelete) lines.push('  deletedAt found: soft delete with a restore route.')
  if (plan.tenantColumn && tenantMode(options) !== 'column') lines.push(`  ${model} has a tenantId column, but the routes are not scoped by it (${tenantMode(options) ?? 'no tenant'}). Pass --tenant=column if that column is what isolates tenants.`)
  for (const s of plan.skipped) {
    lines.push(`  Not generated: ${s.name} — ${s.reason}.${s.required ? ' It is REQUIRED with no default: a create fails until you add it to the create schema and the repository by hand.' : ''}`)
  }
  if (plan.foreignKeys.length) lines.push(`  ${plan.foreignKeys.join(', ')} ${plan.foreignKeys.length === 1 ? 'is a foreign key' : 'are foreign keys'}: the generated test sends sample values — point them at real rows before running it against a database.`)
  return lines.join('\n')
}
