/**
 * The domain fields of a generated resource, and how each one is rendered in
 * the files the generator writes — shared by `make:resource` (its one `name`
 * field), `make:field` (one field added later) and `make:crud` (the fields of
 * an existing Prisma model), so the three always write a field the same way.
 */

export const FIELD_TYPES = ['string', 'text', 'int', 'float', 'boolean', 'datetime'] as const
export type FieldType = (typeof FIELD_TYPES)[number]

export interface ResourceField {
  name: string
  /** A {@link FieldType}, or `enum` with its `values`. */
  type: FieldType | 'enum'
  /** The enum's members, for `type: 'enum'`. */
  values?: readonly string[]
  /** Nullable column (`?` in Prisma): `null` from the database, may be left out of a create. */
  optional: boolean
  /** The column has a default (`@default`): a create may leave it out, the entity always has it. */
  hasDefault?: boolean
}

/** What `make:resource` generates when no fields are given. */
export const DEFAULT_RESOURCE_FIELDS: readonly ResourceField[] = [{ name: 'name', type: 'string', optional: false }]

/** Names the generated code manages itself; never a domain field. */
export const MANAGED_FIELDS: readonly string[] = ['id', 'tenantId', 'createdAt', 'updatedAt', 'deletedAt']

export const ZOD: Record<FieldType, string> = {
  string: 'z.string()',
  text: 'z.string()',
  int: 'z.number().int()',
  float: 'z.number()',
  boolean: 'z.boolean()',
  datetime: 'z.string()',
}
export const ZOD_INPUT: Record<FieldType, string> = { ...ZOD, string: 'z.string().min(1)', datetime: 'z.iso.datetime()' }
export const PRISMA: Record<FieldType, string> = {
  string: 'String',
  text: 'String',
  int: 'Int',
  float: 'Float',
  boolean: 'Boolean',
  datetime: 'DateTime',
}
export const TS_ROW: Record<FieldType, string> = {
  string: 'string',
  text: 'string',
  int: 'number',
  float: 'number',
  boolean: 'boolean',
  datetime: 'Date',
}

const enumZod = (f: ResourceField) => `z.enum([${(f.values ?? []).map((v) => `'${v}'`).join(', ')}])`
const enumTs = (f: ResourceField) => (f.values ?? []).map((v) => `'${v}'`).join(' | ') || 'string'

/** The entity schema's line: `  name: z.string(),`. */
export function entityLine(f: ResourceField): string {
  const base = f.type === 'enum' ? enumZod(f) : ZOD[f.type]
  // Optional: `null` from the database, absent from an in-memory record created without it.
  return `  ${f.name}: ${base}${f.optional ? '.nullable().optional()' : ''},`
}

/** The create schema's line: `  name: z.string().min(1),`. Update is `.partial()` of create. */
export function inputLine(f: ResourceField): string {
  const base = f.type === 'enum' ? enumZod(f) : ZOD_INPUT[f.type]
  const suffix = f.optional ? '.nullable().optional()' : f.hasDefault ? '.optional()' : ''
  return `  ${f.name}: ${base}${suffix},`
}

/** The Prisma row type's member: `name: string`. */
export function rowMember(f: ResourceField): string {
  return `${f.name}: ${f.type === 'enum' ? enumTs(f) : TS_ROW[f.type]}${f.optional ? ' | null' : ''}`
}

/** The mapper's value: Dates become ISO strings. */
export function mappedValue(f: ResourceField): string {
  if (f.type !== 'datetime') return `r.${f.name}`
  return f.optional ? `r.${f.name} ? r.${f.name}.toISOString() : null` : `r.${f.name}.toISOString()`
}

/** A literal the generated test can send for the field. */
export function sampleValue(f: ResourceField, label: string): string {
  switch (f.type) {
    case 'string':
    case 'text':
      return JSON.stringify(label).replaceAll('"', "'")
    case 'int':
      return '1'
    case 'float':
      return '1.5'
    case 'boolean':
      return 'true'
    case 'datetime':
      return "'2026-01-01T00:00:00.000Z'"
    case 'enum':
      return `'${f.values?.[0] ?? ''}'`
  }
}
