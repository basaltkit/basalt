import { BasaltError } from '@basaltkit/core'

/**
 * Prisma errors a client caused, given the status they deserve.
 *
 * Without a mapper a Prisma error has no `status`, so every adapter answers
 * 500 INTERNAL_ERROR: a duplicate email is a "server bug", an update of a
 * record someone else deleted is a "server bug". The adapters already keep the
 * driver's message out of the body; this gives the client the status and a
 * code it can act on, and still nothing of the driver's text.
 */
export class DbConflictError extends BasaltError {
  readonly status = 409
  constructor(
    code: 'DB_UNIQUE_VIOLATION' | 'DB_FOREIGN_KEY_VIOLATION',
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(code, message, details === undefined ? undefined : { details })
  }
}

/** The record the operation needed does not exist (Prisma `P2025`). */
export class DbRecordNotFoundError extends BasaltError {
  readonly status = 404
  constructor() {
    super('DB_RECORD_NOT_FOUND', 'Record not found.')
  }
}

/** The database cannot be reached right now — retry later. */
export class DbUnreachableError extends BasaltError {
  readonly status = 503
  constructor() {
    super('DB_UNREACHABLE', 'The database is unavailable. Retry shortly.')
  }
}

/** Codes of a Prisma connection failure: can't reach, timed out, closed. */
const UNREACHABLE = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024'])

/**
 * Maps a Prisma client error to a toolkit error with a status, or returns
 * `undefined` for anything else. Duck-typed on `code` (`P2002`…) and the
 * error's class name, so it needs no import of `@prisma/client` and survives
 * a second copy of it.
 *
 * - `P2002` unique constraint → 409 `DB_UNIQUE_VIOLATION`, `details.fields`
 *   naming the columns when Prisma reports them (a form can mark the field);
 * - `P2003` foreign key → 409 `DB_FOREIGN_KEY_VIOLATION`;
 * - `P2025` record not found → 404 `DB_RECORD_NOT_FOUND`;
 * - a connection failure (`P1001`, `P1002`, `P1008`, `P1017`, pool timeout
 *   `P2024`, `PrismaClientInitializationError`) → 503 `DB_UNREACHABLE`.
 *
 * Every other Prisma error stays a 500: a missing table (`P2021`) or a bad
 * query is the server's fault, and saying otherwise would hide it.
 */
export function prismaErrorMapper(error: unknown): BasaltError | undefined {
  return mapPrismaError(error, undefined)
}

/**
 * Looks up the fields of a unique index by its database name, for a P2002 that
 * names only the index (`@prisma/adapter-pg` reports
 * `constraint: { index: 'clients_clientNumber_key' }`). `modelName` is the
 * model the failed query ran on, when Prisma says.
 */
export type UniqueIndexLookup = (index: string, modelName: string | undefined) => readonly string[] | undefined

/**
 * {@link prismaErrorMapper} with a lookup for unique violations reported by
 * index name only. `prismaPlugin` builds one from the data model of every
 * client it hands out ({@link UniqueIndexes}).
 */
export function createPrismaErrorMapper(options: { uniqueIndex?: UniqueIndexLookup } = {}): (error: unknown) => BasaltError | undefined {
  return (error) => mapPrismaError(error, options.uniqueIndex)
}

function mapPrismaError(error: unknown, lookup: UniqueIndexLookup | undefined): BasaltError | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const e = error as { code?: unknown; errorCode?: unknown; name?: unknown; meta?: unknown; constructor?: { name?: unknown } }
  const name = typeof e.name === 'string' ? e.name : typeof e.constructor?.name === 'string' ? e.constructor.name : ''
  if (!name.startsWith('PrismaClient')) return undefined
  const code = typeof e.code === 'string' ? e.code : typeof e.errorCode === 'string' ? e.errorCode : undefined
  if (name === 'PrismaClientInitializationError' || (code !== undefined && UNREACHABLE.has(code))) {
    return new DbUnreachableError()
  }
  switch (code) {
    case 'P2002': {
      const fields = uniqueFields(e.meta, lookup)
      return new DbConflictError(
        'DB_UNIQUE_VIOLATION',
        'A record with these values already exists.',
        fields ? { fields } : undefined,
      )
    }
    case 'P2003':
      return new DbConflictError('DB_FOREIGN_KEY_VIOLATION', 'The operation conflicts with a related record.')
    case 'P2025':
      return new DbRecordNotFoundError()
    default:
      return undefined
  }
}

/**
 * The columns of a unique violation, when Prisma names them: `meta.target` is
 * a list of fields on most providers and the index name (a string) on some.
 * Only a list of plain identifiers is passed on — never an index name or SQL.
 */
function uniqueFields(meta: unknown, lookup?: UniqueIndexLookup): string[] | undefined {
  const m = meta as
    | {
        target?: unknown
        modelName?: unknown
        driverAdapterError?: { cause?: { constraint?: { fields?: unknown; index?: unknown } } }
      }
    | null
    | undefined
  const constraint = m?.driverAdapterError?.cause?.constraint
  // Driver adapters (`@prisma/adapter-pg`, …) leave `target` empty and report
  // the columns under `driverAdapterError.cause.constraint.fields` — or, on
  // PostgreSQL, only the index under `constraint.index`.
  let target: unknown = Array.isArray(m?.target) && m.target.length > 0 ? m.target : constraint?.fields
  if (!Array.isArray(target) || target.length === 0) {
    const index = typeof constraint?.index === 'string' ? constraint.index : typeof m?.target === 'string' ? m.target : undefined
    const modelName = typeof m?.modelName === 'string' ? m.modelName : undefined
    if (index !== undefined && lookup) target = lookup(index, modelName)
  }
  if (!Array.isArray(target) || target.length === 0 || target.length > 16) return undefined
  const fields = target.filter((f): f is string => typeof f === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(f))
  return fields.length === target.length ? fields : undefined
}

/**
 * The part of Prisma's runtime data model read here (`client._runtimeDataModel`,
 * Prisma 5–7). The generated client ships a slim one: models with their table
 * (`dbName`) and fields with their names — no unique indexes, no column names.
 */
interface DataModelShape {
  models?: Record<string, { dbName?: string | null; fields?: ReadonlyArray<{ name: string; kind?: string }> }>
}

/** PostgreSQL's identifier limit: a longer name was cut, and its fields can no longer be read from it. */
const MAX_IDENTIFIER = 63

/**
 * Reads the fields of a unique index from its name, for a P2002 that names
 * only the index. Prisma names a unique constraint `<table>_<columns>_key`
 * (columns joined by `_`) unless the schema renames it with `map:`; the table
 * comes from the client's data model, and the columns are read back as the
 * model's field names. So it resolves `@unique` and `@@unique` on fields whose
 * column is the field's own name (no `@map`) — which is what the client can
 * know without asking the database. Anything else (a `map:` name, a mapped
 * column, a name cut at 63 characters, two readings of the same name) stays
 * unresolved: the error keeps no `details.fields`, never a wrong one.
 *
 * `learn()` reads a client's data model once; a client without one is
 * ignored. Clients with different schemas (a central one and the tenants'
 * one) are learned side by side: the error's `modelName` picks the model, and
 * without it the name must read the same in every model it could belong to.
 */
export class UniqueIndexes {
  private readonly models = new Map<string, { table: string; fields: ReadonlySet<string> }[]>()
  private readonly seen = new WeakSet<object>()

  learn(client: unknown): void {
    if (client === null || typeof client !== 'object') return
    let dataModel: DataModelShape | undefined
    try {
      dataModel = (client as { _runtimeDataModel?: DataModelShape })._runtimeDataModel
    } catch {
      return
    }
    if (!dataModel || typeof dataModel !== 'object' || this.seen.has(dataModel)) return
    this.seen.add(dataModel)
    for (const [modelName, model] of Object.entries(dataModel.models ?? {})) {
      const fields = new Set((model.fields ?? []).filter((f) => f.kind === undefined || f.kind === 'scalar' || f.kind === 'enum').map((f) => f.name))
      const list = this.models.get(modelName) ?? []
      list.push({ table: model.dbName ?? modelName, fields })
      this.models.set(modelName, list)
    }
  }

  /** The fields of `index`, or `undefined` when it cannot be read with certainty. */
  readonly lookup: UniqueIndexLookup = (index, modelName) => {
    if (index.length >= MAX_IDENTIFIER || !index.endsWith('_key')) return undefined
    const candidates = modelName !== undefined ? (this.models.get(modelName) ?? []) : [...this.models.values()].flat()
    const readings = new Set<string>()
    let found: readonly string[] | undefined
    for (const { table, fields } of candidates) {
      if (!index.startsWith(`${table}_`)) continue
      for (const reading of splitColumns(index.slice(table.length + 1, -'_key'.length), fields)) {
        readings.add(reading.join('\0'))
        found = reading
      }
    }
    return readings.size === 1 ? found : undefined
  }
}

/** Every way `joined` reads as field names joined by `_` (at most two: more is as ambiguous as two). */
function splitColumns(joined: string, fields: ReadonlySet<string>): string[][] {
  const out: string[][] = []
  const walk = (rest: string, taken: string[]) => {
    if (out.length > 1) return
    for (const field of fields) {
      if (rest === field) out.push([...taken, field])
      else if (rest.startsWith(`${field}_`)) walk(rest.slice(field.length + 1), [...taken, field])
    }
  }
  if (joined.length > 0) walk(joined, [])
  return out
}
