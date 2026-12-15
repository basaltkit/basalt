import type { z } from 'zod'
import { fieldsFromSchema, humanize, type Field, type FieldConfig } from './fields.js'

export interface ResourceConfig {
  /** Plural machine name, e.g. 'projects'. */
  name: string
  label?: string
  /** Entity schema — drives table columns. */
  schema: z.ZodObject<z.ZodRawShape>
  /** Input schema for creation — drives the create form and validation. */
  createSchema?: z.ZodObject<z.ZodRawShape>
  /** Input schema for edits. Defaults to createSchema. */
  updateSchema?: z.ZodObject<z.ZodRawShape>
  /** Ordered subset of fields shown in the table. Defaults to all. */
  columns?: string[]
  /** Identifier field. Default: 'id'. */
  idField?: string
  /**
   * Display overrides keyed by field name, for every schema of the resource.
   *
   * Labels otherwise come from the field name through `humanize()`, which is an
   * English transformation of an identifier — `taxId` reads 'Tax Id' — and enum
   * options come out as the stored values. Neither is presentable in an
   * application written in another language, or wherever the field name is a
   * developer's name for the thing rather than the reader's.
   *
   * ```ts
   * fields: { taxId: { label: 'NIF' }, kind: { options: { person: 'Pessoa' } } }
   * ```
   */
  fields?: Record<string, FieldConfig>
  /**
   * Master-detail: the collections that belong to one record of this
   * resource, keyed by name — a team's members, a note's shares.
   *
   * ```ts
   * const members = defineResource({ name: 'members', schema: MemberSchema, createSchema: CreateMemberSchema })
   * const teams = defineResource({
   *   name: 'teams', schema: TeamSchema,
   *   relations: { members: { resource: members, foreignKey: 'teamId', label: 'Membros' } },
   * })
   * ```
   *
   * Render one with `RelatedList` (`@basaltkit/admin-react` /
   * `@basaltkit/admin-shadcn`), or drive your own UI with
   * {@link Resource.relation} and `scopedDataSource`.
   */
  relations?: Record<string, RelationConfig>
}

export interface RelationConfig {
  /** The child resource. */
  resource: Resource
  /** The child's field that holds the parent's id (`teamId`). */
  foreignKey: string
  /** Heading of the detail. Default: the child resource's label. */
  label?: string
}

/** A resolved relation: the config plus its name and label. */
export interface Relation {
  name: string
  label: string
  resource: Resource
  foreignKey: string
}

export class UnknownRelationError extends Error {
  constructor(resource: string, relation: string) {
    super(`Resource "${resource}" has no relation "${relation}".`)
    this.name = 'UnknownRelationError'
  }
}

export type FormMode = 'create' | 'update'

export interface ValidationResult {
  success: boolean
  data?: unknown
  /** One message per field, keyed by field name. */
  errors?: Record<string, string>
}

export class Resource {
  readonly name: string
  readonly label: string
  readonly idField: string

  constructor(private readonly config: ResourceConfig) {
    this.name = config.name
    this.label = config.label ?? humanize(config.name)
    this.idField = config.idField ?? 'id'
  }

  /** All entity fields. */
  fields(): Field[] {
    return fieldsFromSchema(this.config.schema, this.config.fields)
  }

  /** Table columns, honoring the configured order/subset. */
  columns(): Field[] {
    const all = this.fields()
    if (!this.config.columns) return all
    return this.config.columns
      .map((name) => all.find((field) => field.name === name))
      .filter((field): field is Field => field !== undefined)
  }

  /** Form fields for the given mode (falls back to entity fields minus the id). */
  formFields(mode: FormMode = 'create'): Field[] {
    const schema = this.schemaFor(mode)
    return schema
      ? fieldsFromSchema(schema, this.config.fields)
      : this.fields().filter((f) => f.name !== this.idField)
  }

  /** Validates input against the mode's schema, mapping errors to field names. */
  validate(input: unknown, mode: FormMode = 'create'): ValidationResult {
    const schema = this.schemaFor(mode)
    if (!schema) return { success: true, data: input }
    const result = schema.safeParse(input)
    if (result.success) return { success: true, data: result.data }

    const errors: Record<string, string> = {}
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? '_')
      if (!(key in errors)) errors[key] = issue.message
    }
    return { success: false, errors }
  }

  /** Every master-detail relation, in declaration order. */
  relations(): Relation[] {
    return Object.keys(this.config.relations ?? {}).map((name) => this.relation(name))
  }

  /** One relation by name; {@link UnknownRelationError} when there is none. */
  relation(name: string): Relation {
    const config = this.config.relations?.[name]
    if (!config) throw new UnknownRelationError(this.name, name)
    return { name, label: config.label ?? config.resource.label, resource: config.resource, foreignKey: config.foreignKey }
  }

  /**
   * The child rows' scope for one parent record: `{ [foreignKey]: parent id }`.
   * Throws when the parent has no id (an unsaved record has no detail yet).
   */
  relationScope(name: string, parent: Record<string, unknown>): Record<string, string | number> {
    const relation = this.relation(name)
    const id = parent[this.idField]
    if (typeof id !== 'string' && typeof id !== 'number') {
      throw new TypeError(`relationScope("${name}"): the parent record has no ${this.idField}`)
    }
    return { [relation.foreignKey]: id }
  }

  private schemaFor(mode: FormMode): z.ZodObject<z.ZodRawShape> | undefined {
    if (mode === 'update') return this.config.updateSchema ?? this.config.createSchema
    return this.config.createSchema
  }
}

export function defineResource(config: ResourceConfig): Resource {
  return new Resource(config)
}

// --- view models (headless — the React layer renders these) --------------

export interface TableView {
  columns: Field[]
  rows: Record<string, unknown>[]
}

export function tableView(resource: Resource, rows: Record<string, unknown>[]): TableView {
  return { columns: resource.columns(), rows }
}

export interface FormView {
  fields: Field[]
  values: Record<string, unknown>
  mode: FormMode
}

export function formView(
  resource: Resource,
  values: Record<string, unknown> = {},
  mode: FormMode = 'create',
): FormView {
  return { fields: resource.formFields(mode), values, mode }
}
