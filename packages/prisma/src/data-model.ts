import { BasaltError } from '@basaltkit/core'

/**
 * The one place that reads Prisma's runtime data model
 * (`client._runtimeDataModel`), an internal of the generated client (BK-015).
 *
 * What each supported Prisma version puts there differs, and nothing about it
 * is documented, so this module reads it defensively and reports only what the
 * client actually says:
 *
 * - Prisma 5–7 ship models with their table (`dbName`) and fields with `name`,
 *   `kind` and `type`. Prisma 7's generated client stops there: it does not say
 *   whether a field is required or a list. Where a version does say it
 *   (`isRequired`, `isList`, `hasDefaultValue`, `isId`, `isUpdatedAt` as
 *   booleans), it is passed on; where it does not, the property is left out —
 *   never guessed.
 * - A client without the data model (Prisma 8's contract-based client, a
 *   mock) throws {@link ModelFieldsUnavailableError}.
 *
 * For the full picture without reading internals at all, generate the fields
 * from the schema at development time: `basalt prisma:fields`.
 */

/** One field of a Prisma model, as far as the source knows it. */
export interface ModelField {
  name: string
  /** `scalar`, `enum`, `object` (a relation), or what a newer Prisma reports. */
  kind: string
  /** Prisma's type name: `String`, `DateTime`, an enum's or a model's name. */
  type: string
  /** Absent when the source does not say. */
  isList?: boolean
  /** Absent when the source does not say. */
  isRequired?: boolean
  /** Absent when the source does not say. */
  hasDefault?: boolean
  /** Absent when the source does not say. */
  isId?: boolean
  /** Absent when the source does not say. */
  isUpdatedAt?: boolean
}

/** A model of the runtime data model: its table and its fields. */
export interface RuntimeModel {
  /** The table (`@@map`), or the model's name when the schema maps none. */
  table: string
  fields: ModelField[]
}

/** The client carries no data model this module can read. */
export class ModelFieldsUnavailableError extends BasaltError {
  constructor(reason: string) {
    super(
      'PRISMA_DATA_MODEL_UNAVAILABLE',
      `The Prisma client exposes no data model to read (${reason}). Generate the fields from the schema instead: basalt prisma:fields.`,
    )
  }
}

/** The client's data model has no such model. */
export class UnknownModelError extends BasaltError {
  constructor(model: string, known: readonly string[]) {
    super('PRISMA_UNKNOWN_MODEL', `The Prisma client has no model "${model.slice(0, 64)}". Known: ${known.slice(0, 20).join(', ')}${known.length > 20 ? ', …' : ''}.`)
  }
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const cache = new WeakMap<object, ReadonlyMap<string, RuntimeModel>>()

/**
 * The client's models, or `undefined` when it has no readable data model.
 * Read once per data model object; the result is shared, so treat it as
 * read-only. A malformed entry is skipped, never half-read.
 */
export function runtimeModels(client: unknown): ReadonlyMap<string, RuntimeModel> | undefined {
  const raw = rawDataModel(client)
  if (raw === undefined) return undefined
  const known = cache.get(raw)
  if (known) return known
  const models = new Map<string, RuntimeModel>()
  const entries = (raw as { models?: unknown }).models
  if (entries !== null && typeof entries === 'object') {
    for (const [name, model] of Object.entries(entries as Record<string, unknown>)) {
      if (!NAME.test(name) || model === null || typeof model !== 'object') continue
      const dbName = (model as { dbName?: unknown }).dbName
      const fields = (model as { fields?: unknown }).fields
      if (!Array.isArray(fields)) continue
      models.set(name, {
        table: typeof dbName === 'string' && dbName !== '' ? dbName : name,
        fields: fields.map(readField).filter((f): f is ModelField => f !== undefined),
      })
    }
  }
  cache.set(raw, models)
  return models
}

/**
 * The fields of `model`, as the client's runtime data model describes them
 * (BK-015) — to coerce an untyped payload (a mobile sync push) by each
 * column's type, say.
 *
 * ```ts
 * const fields = modelFields(db(), 'StockBatch')
 * const dates = fields.filter((f) => f.kind === 'scalar' && f.type === 'DateTime')
 * ```
 *
 * Throws {@link ModelFieldsUnavailableError} for a client without a data model
 * and {@link UnknownModelError} for a model it does not have.
 */
export function modelFields(client: unknown, model: string): ModelField[] {
  const models = runtimeModels(client)
  if (models === undefined) throw new ModelFieldsUnavailableError(client === null || typeof client !== 'object' ? 'not a client' : 'no _runtimeDataModel')
  const found = models.get(model)
  if (!found) throw new UnknownModelError(model, [...models.keys()])
  return found.fields.map((f) => ({ ...f }))
}

/** The raw `_runtimeDataModel` object, or `undefined` (a getter that throws counts as none). */
function rawDataModel(client: unknown): object | undefined {
  if (client === null || (typeof client !== 'object' && typeof client !== 'function')) return undefined
  try {
    const raw = (client as { _runtimeDataModel?: unknown })._runtimeDataModel
    return raw !== null && typeof raw === 'object' ? raw : undefined
  } catch {
    return undefined
  }
}

function readField(raw: unknown): ModelField | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const f = raw as Record<string, unknown>
  if (typeof f['name'] !== 'string' || !NAME.test(f['name'])) return undefined
  const field: ModelField = {
    name: f['name'],
    // Prisma 5–7 always say; a field without it is read as a plain scalar.
    kind: typeof f['kind'] === 'string' ? f['kind'] : 'scalar',
    type: typeof f['type'] === 'string' ? f['type'] : 'unknown',
  }
  const flag = (from: string, to: Exclude<keyof ModelField, 'name' | 'kind' | 'type'>) => {
    if (typeof f[from] === 'boolean') field[to] = f[from]
  }
  flag('isList', 'isList')
  flag('isRequired', 'isRequired')
  flag('hasDefaultValue', 'hasDefault')
  flag('isId', 'isId')
  flag('isUpdatedAt', 'isUpdatedAt')
  return field
}
