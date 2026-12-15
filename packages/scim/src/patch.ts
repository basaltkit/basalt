import { attributePath, getAttribute, matchesScimFilter, parseScimFilter, type ScimFilter } from './filter.js'
import { SCIM_SCHEMAS, ScimError } from './types.js'

export interface ScimPatchOperation {
  op: 'add' | 'replace' | 'remove'
  path?: string
  value?: unknown
}

/** Attributes a PATCH never changes: the server owns them. */
const READ_ONLY = new Set(['id', 'meta', 'schemas', 'groups'])
/** Attributes whose string `"True"` / `"False"` (Entra ID sends them so) are booleans. */
const BOOLEAN_ATTRIBUTES = new Set(['active', 'primary'])
const MAX_OPERATIONS = 1000

const invalidPath = (detail: string): ScimError => new ScimError(400, detail, 'invalidPath')

/**
 * Reads a PatchOp body (RFC 7644 §3.5.2): `{ schemas: [PatchOp], Operations }`.
 * The operation names are matched without case (`"Replace"` is common).
 */
export function readPatchBody(body: unknown): ScimPatchOperation[] {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ScimError(400, 'The body must be a PatchOp object.', 'invalidSyntax')
  const schemas = getAttribute(body, 'schemas')
  if (!Array.isArray(schemas) || !schemas.includes(SCIM_SCHEMAS.patchOp)) {
    throw new ScimError(400, `The body must declare the schema ${SCIM_SCHEMAS.patchOp}.`, 'invalidSyntax')
  }
  const operations = getAttribute(body, 'Operations')
  if (!Array.isArray(operations) || operations.length === 0) throw new ScimError(400, 'Operations must be a non-empty array.', 'invalidSyntax')
  if (operations.length > MAX_OPERATIONS) throw new ScimError(400, `At most ${MAX_OPERATIONS} operations per request.`, 'tooMany')
  return operations.map((raw) => {
    const op = String(getAttribute(raw, 'op') ?? '').toLowerCase()
    if (op !== 'add' && op !== 'replace' && op !== 'remove') throw new ScimError(400, `Unknown operation "${String(getAttribute(raw, 'op'))}".`, 'invalidSyntax')
    const path = getAttribute(raw, 'path')
    if (path !== undefined && typeof path !== 'string') throw invalidPath('path must be a string.')
    const operation: ScimPatchOperation = { op }
    if (typeof path === 'string' && path.trim() !== '') operation.path = path.trim()
    const value = getAttribute(raw, 'value')
    if (value !== undefined) operation.value = value
    return operation
  })
}

interface ParsedPath {
  /** The attribute, then a sub-attribute: `['emails']`, `['name', 'givenName']`, `['urn:…:User', 'manager']`. */
  attribute: string[]
  /** `emails[type eq "work"]`: the element filter. */
  filter?: ScimFilter
  /** `emails[type eq "work"].value`: the sub-attribute of the matching elements. */
  sub?: string
}

function parsePath(path: string): ParsedPath {
  const open = path.indexOf('[')
  if (open < 0) return { attribute: attributePath(path) }
  const close = path.lastIndexOf(']')
  if (close < open) throw invalidPath(`Bad path "${path}".`)
  const attribute = attributePath(path.slice(0, open))
  let filter: ScimFilter
  try {
    filter = parseScimFilter(path.slice(open + 1, close))
  } catch {
    throw invalidPath(`Bad filter in path "${path}".`)
  }
  const rest = path.slice(close + 1)
  if (rest === '') return { attribute, filter }
  if (!/^\.[A-Za-z][A-Za-z0-9_$-]*$/.test(rest)) throw invalidPath(`Bad path "${path}".`)
  return { attribute, filter, sub: rest.slice(1) }
}

/** The key actually used in `object` for `name` (case-insensitive), or `name` itself. */
const keyOf = (object: Record<string, unknown>, name: string): string =>
  Object.keys(object).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

function coerce(name: string, value: unknown): unknown {
  if (BOOLEAN_ATTRIBUTES.has(name.toLowerCase()) && typeof value === 'string') {
    if (value.toLowerCase() === 'true') return true
    if (value.toLowerCase() === 'false') return false
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = coerce(k, v)
    return out
  }
  if (Array.isArray(value)) return value.map((v) => coerce(name, v))
  return value
}

/** The object holding the last segment, created on the way for add/replace. */
function parentOf(resource: Record<string, unknown>, segments: string[], create: boolean): Record<string, unknown> | undefined {
  let current = resource
  for (const segment of segments.slice(0, -1)) {
    const key = keyOf(current, segment)
    let next = current[key]
    if (!isObject(next)) {
      if (!create) return undefined
      next = {}
      current[key] = next
    }
    current = next as Record<string, unknown>
  }
  return current
}

/** The `attr eq "x"` pairs of a filter made only of equalities joined by `and` — to build a missing element. */
function equalities(filter: ScimFilter): Record<string, unknown> | undefined {
  if (filter.kind === 'compare' && filter.op === 'eq' && filter.path.length === 1) return { [filter.path[0]!]: filter.value }
  if (filter.kind === 'and') {
    const left = equalities(filter.left)
    const right = equalities(filter.right)
    return left && right ? { ...left, ...right } : undefined
  }
  return undefined
}

function applyOne(resource: Record<string, unknown>, operation: ScimPatchOperation): void {
  const { op } = operation
  if (operation.path === undefined) {
    if (op === 'remove') throw new ScimError(400, 'remove needs a path.', 'noTarget')
    if (!isObject(operation.value)) throw ScimError.invalidValue(`${op} without a path needs an object value.`)
    for (const [name, value] of Object.entries(operation.value)) {
      if (name.toLowerCase().startsWith('urn:') && isObject(value)) {
        // An extension object: merge it attribute by attribute.
        for (const [sub, subValue] of Object.entries(value)) applyOne(resource, { op, path: `${name}:${sub}`, value: subValue })
      } else applyOne(resource, { op, path: name, value })
    }
    return
  }

  const path = parsePath(operation.path)
  const top = path.attribute[0]!.toLowerCase()
  if (READ_ONLY.has(top)) return // RFC 7644 §3.5.2: read-only attributes are left as they are
  const last = path.attribute[path.attribute.length - 1]!

  if (path.filter === undefined) {
    const parent = parentOf(resource, path.attribute, op !== 'remove')
    if (!parent) return
    const key = keyOf(parent, last)
    if (op === 'remove') {
      const current = parent[key]
      if (Array.isArray(current) && Array.isArray(operation.value)) {
        // Entra ID removes group members this way: `{ path: 'members', value: [{ value: id }] }`.
        const drop = new Set(operation.value.map((v) => String(getAttribute(v, 'value'))))
        parent[key] = current.filter((element) => !drop.has(String(getAttribute(element, 'value'))))
      } else delete parent[key]
      return
    }
    if (operation.value === undefined) throw ScimError.invalidValue(`${op} "${operation.path}" needs a value.`)
    const value = coerce(last, operation.value)
    const current = parent[key]
    if (op === 'add' && Array.isArray(current)) {
      const additions = Array.isArray(value) ? value : [value]
      const seen = new Set(current.map((element) => JSON.stringify(element)))
      parent[key] = [...current, ...additions.filter((element) => !seen.has(JSON.stringify(element)))]
    } else if (op === 'add' && isObject(current) && isObject(value)) parent[key] = { ...current, ...value }
    else parent[key] = value
    return
  }

  // attr[filter] or attr[filter].sub
  const parent = parentOf(resource, path.attribute, op !== 'remove')
  if (!parent) return
  const key = keyOf(parent, last)
  const list = Array.isArray(parent[key]) ? (parent[key] as unknown[]) : []
  const matches = list.filter((element) => matchesScimFilter(element, path.filter!))
  if (op === 'remove') {
    if (path.sub === undefined) parent[key] = list.filter((element) => !matches.includes(element))
    else for (const element of matches) if (isObject(element)) delete element[keyOf(element, path.sub)]
    return
  }
  if (operation.value === undefined) throw ScimError.invalidValue(`${op} "${operation.path}" needs a value.`)
  if (matches.length === 0) {
    // Entra ID replaces `emails[type eq "work"].value` on a user with no work
    // email yet: build the element from the filter's equalities.
    const seed = equalities(path.filter)
    if (!seed) throw new ScimError(400, `No value matches "${operation.path}".`, 'noTarget')
    const element = path.sub === undefined ? { ...seed, ...(isObject(operation.value) ? operation.value : {}) } : { ...seed, [path.sub]: coerce(path.sub, operation.value) }
    parent[key] = [...list, element]
    return
  }
  for (const element of matches) {
    if (!isObject(element)) continue
    if (path.sub !== undefined) element[keyOf(element, path.sub)] = coerce(path.sub, operation.value)
    else if (isObject(operation.value)) Object.assign(element, coerce(last, operation.value) as Record<string, unknown>)
    else throw ScimError.invalidValue(`${op} "${operation.path}" needs an object value.`)
  }
}

/**
 * Applies PATCH operations to a copy of a resource and returns it. Handles
 * what identity providers actually send: operations without a path (an object
 * of attributes), sub-attributes (`name.givenName`), extension URNs, value
 * filters (`emails[type eq "work"].value`, `members[value eq "…"]`), `"True"`
 * / `"False"` strings for booleans, and member removal by value. `id`, `meta`
 * and `groups` are never changed.
 */
export function applyScimPatch<T extends Record<string, unknown>>(resource: T, operations: readonly ScimPatchOperation[]): T {
  const copy = structuredClone(resource) as Record<string, unknown>
  for (const operation of operations) applyOne(copy, operation)
  return copy as T
}
