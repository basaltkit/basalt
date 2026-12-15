import { SCIM_SCHEMAS, ScimError } from './types.js'

/** A SCIM comparison operator (RFC 7644 §3.4.2.2). */
export type ScimCompareOp = 'eq' | 'ne' | 'co' | 'sw' | 'ew' | 'gt' | 'ge' | 'lt' | 'le' | 'pr'

/**
 * A parsed SCIM filter. `path` is the attribute path as segments, the core
 * schema URN removed (`userName` → `['userName']`, `name.familyName` →
 * `['name', 'familyName']`); an extension keeps its URN as the first segment.
 */
export type ScimFilter =
  | { kind: 'compare'; path: string[]; op: ScimCompareOp; value?: string | number | boolean | null }
  | { kind: 'and' | 'or'; left: ScimFilter; right: ScimFilter }
  | { kind: 'not'; filter: ScimFilter }
  /** `emails[type eq "work"]` — a multi-valued attribute with an element matching `filter`. */
  | { kind: 'valuePath'; path: string[]; filter: ScimFilter }

const OPS = new Set<ScimCompareOp>(['eq', 'ne', 'co', 'sw', 'ew', 'gt', 'ge', 'lt', 'le', 'pr'])
const CORE_URNS = [SCIM_SCHEMAS.user, SCIM_SCHEMAS.group].map((u) => u.toLowerCase())
const MAX_FILTER_LENGTH = 2048
const MAX_DEPTH = 16

type Token =
  | { t: 'word'; v: string }
  | { t: 'string'; v: string }
  | { t: 'number'; v: number }
  | { t: '(' | ')' | '[' | ']' }

const invalid = (detail: string): ScimError => new ScimError(400, `Invalid filter: ${detail}`, 'invalidFilter')

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']') {
      tokens.push({ t: ch })
      i++
      continue
    }
    if (ch === '"') {
      let j = i + 1
      let escaped = false
      for (; j < input.length; j++) {
        if (escaped) escaped = false
        else if (input[j] === '\\') escaped = true
        else if (input[j] === '"') break
      }
      if (j >= input.length) throw invalid('unterminated string')
      try {
        tokens.push({ t: 'string', v: JSON.parse(input.slice(i, j + 1)) as string })
      } catch {
        throw invalid('bad string escape')
      }
      i = j + 1
      continue
    }
    const m = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(input.slice(i))
    if (m && (i === 0 || /[\s(\[]/.test(input[i - 1]!))) {
      tokens.push({ t: 'number', v: Number(m[0]) })
      i += m[0].length
      continue
    }
    const w = /^[A-Za-z0-9_$:.\-]+/.exec(input.slice(i))
    if (!w) throw invalid(`unexpected "${ch}"`)
    tokens.push({ t: 'word', v: w[0] })
    i += w[0].length
  }
  return tokens
}

/** Splits an attribute path, dropping the core schema URN and keeping an extension's URN as one segment. */
export function attributePath(raw: string): string[] {
  if (raw.toLowerCase().startsWith('urn:')) {
    const lower = raw.toLowerCase()
    for (const urn of CORE_URNS) {
      if (lower.startsWith(urn + ':')) return raw.slice(urn.length + 1).split('.')
    }
    // urn:…:User:employeeNumber.sub → ['urn:…:User', 'employeeNumber', 'sub']
    const cut = raw.lastIndexOf(':')
    if (cut <= 4) throw invalid(`bad attribute "${raw}"`)
    return [raw.slice(0, cut), ...raw.slice(cut + 1).split('.')]
  }
  const segments = raw.split('.')
  if (segments.some((s) => !/^[A-Za-z][A-Za-z0-9_$-]*$/.test(s))) throw invalid(`bad attribute "${raw}"`)
  return segments
}

/**
 * Parses a SCIM filter: comparisons (`eq ne co sw ew gt ge lt le pr`), `and`,
 * `or`, `not (…)`, parentheses and value paths (`emails[type eq "work"]`).
 * Throws a 400 `invalidFilter` {@link ScimError} for anything else.
 */
export function parseScimFilter(input: string): ScimFilter {
  if (typeof input !== 'string' || input.trim() === '') throw invalid('empty')
  if (input.length > MAX_FILTER_LENGTH) throw invalid(`longer than ${MAX_FILTER_LENGTH} characters`)
  const tokens = tokenize(input)
  let pos = 0
  const peekWord = (): string | undefined => {
    const tok = tokens[pos]
    return tok?.t === 'word' ? tok.v.toLowerCase() : undefined
  }
  const expect = (t: '(' | ')' | '[' | ']'): void => {
    if (tokens[pos]?.t !== t) throw invalid(`expected "${t}"`)
    pos++
  }

  const parseOr = (depth: number): ScimFilter => {
    if (depth > MAX_DEPTH) throw invalid('nested too deeply')
    let left = parseAnd(depth)
    while (peekWord() === 'or') {
      pos++
      left = { kind: 'or', left, right: parseAnd(depth) }
    }
    return left
  }
  const parseAnd = (depth: number): ScimFilter => {
    let left = parseFactor(depth)
    while (peekWord() === 'and') {
      pos++
      left = { kind: 'and', left, right: parseFactor(depth) }
    }
    return left
  }
  const parseFactor = (depth: number): ScimFilter => {
    const tok = tokens[pos]
    if (!tok) throw invalid('unexpected end')
    if (tok.t === '(') {
      pos++
      const inner = parseOr(depth + 1)
      expect(')')
      return inner
    }
    if (tok.t === 'word' && tok.v.toLowerCase() === 'not' && tokens[pos + 1]?.t === '(') {
      pos += 2
      const inner = parseOr(depth + 1)
      expect(')')
      return { kind: 'not', filter: inner }
    }
    if (tok.t !== 'word') throw invalid('expected an attribute')
    pos++
    const path = attributePath(tok.v)
    if (tokens[pos]?.t === '[') {
      pos++
      const inner = parseOr(depth + 1)
      expect(']')
      return { kind: 'valuePath', path, filter: inner }
    }
    const op = peekWord() as ScimCompareOp | undefined
    if (!op || !OPS.has(op)) throw invalid(`expected an operator after "${tok.v}"`)
    pos++
    if (op === 'pr') return { kind: 'compare', path, op }
    const valueTok = tokens[pos]
    if (!valueTok) throw invalid(`"${op}" needs a value`)
    pos++
    if (valueTok.t === 'string' || valueTok.t === 'number') return { kind: 'compare', path, op, value: valueTok.v }
    if (valueTok.t === 'word') {
      const w = valueTok.v.toLowerCase()
      if (w === 'true' || w === 'false') return { kind: 'compare', path, op, value: w === 'true' }
      if (w === 'null') return { kind: 'compare', path, op, value: null }
    }
    throw invalid(`bad value for "${op}"`)
  }

  const filter = parseOr(0)
  if (pos !== tokens.length) throw invalid('unexpected trailing input')
  return filter
}

/** Case-insensitive own-property lookup (SCIM attribute names are case-insensitive). */
export function getAttribute(object: unknown, name: string): unknown {
  if (object === null || typeof object !== 'object') return undefined
  const record = object as Record<string, unknown>
  if (Object.hasOwn(record, name)) return record[name]
  const lower = name.toLowerCase()
  for (const key of Object.keys(record)) if (key.toLowerCase() === lower) return record[key]
  return undefined
}

/** Every value at `path`, flattening multi-valued attributes on the way. */
function valuesAt(resource: unknown, path: readonly string[]): unknown[] {
  let current: unknown[] = [resource]
  for (const segment of path) {
    const next: unknown[] = []
    for (const item of current) {
      const value = getAttribute(item, segment)
      if (Array.isArray(value)) next.push(...value)
      else if (value !== undefined) next.push(value)
    }
    current = next
  }
  return current
}

/** `id` and `externalId` compare exactly (RFC 7643 caseExact); every other string without case. */
const CASE_EXACT = new Set(['id', 'externalid'])

function compare(actual: unknown, op: ScimCompareOp, expected: unknown, caseExact: boolean): boolean {
  if (op === 'pr') return actual !== null && actual !== undefined && actual !== '' && !(Array.isArray(actual) && actual.length === 0)
  if (expected === null) return op === 'eq' ? actual === null || actual === undefined : op === 'ne' ? actual !== null && actual !== undefined : false
  if (typeof actual === 'string' && typeof expected === 'string') {
    const a = caseExact ? actual : actual.toLowerCase()
    const e = caseExact ? expected : expected.toLowerCase()
    switch (op) {
      case 'eq':
        return a === e
      case 'ne':
        return a !== e
      case 'co':
        return a.includes(e)
      case 'sw':
        return a.startsWith(e)
      case 'ew':
        return a.endsWith(e)
      case 'gt':
        return a > e
      case 'ge':
        return a >= e
      case 'lt':
        return a < e
      case 'le':
        return a <= e
    }
  }
  if (typeof actual === 'number' && typeof expected === 'number') {
    switch (op) {
      case 'eq':
        return actual === expected
      case 'ne':
        return actual !== expected
      case 'gt':
        return actual > expected
      case 'ge':
        return actual >= expected
      case 'lt':
        return actual < expected
      case 'le':
        return actual <= expected
      default:
        return false
    }
  }
  if (typeof actual === 'boolean' && typeof expected === 'boolean') {
    return op === 'eq' ? actual === expected : op === 'ne' ? actual !== expected : false
  }
  return op === 'ne'
}

/**
 * Whether a resource matches a filter — for a directory that filters in
 * memory (`MemoryScimDirectory` does). A directory backed by a database
 * translates the filter into its query instead, or answers 400 for what it
 * cannot (`ScimError` with `invalidFilter`).
 */
export function matchesScimFilter(resource: unknown, filter: ScimFilter): boolean {
  switch (filter.kind) {
    case 'and':
      return matchesScimFilter(resource, filter.left) && matchesScimFilter(resource, filter.right)
    case 'or':
      return matchesScimFilter(resource, filter.left) || matchesScimFilter(resource, filter.right)
    case 'not':
      return !matchesScimFilter(resource, filter.filter)
    case 'valuePath':
      return valuesAt(resource, filter.path).some((element) => matchesScimFilter(element, filter.filter))
    case 'compare': {
      const values = valuesAt(resource, filter.path)
      const caseExact = CASE_EXACT.has(filter.path[filter.path.length - 1]!.toLowerCase())
      if (filter.op === 'ne') return values.length === 0 || values.every((v) => compare(v, 'ne', filter.value, caseExact))
      if (filter.op === 'eq' && filter.value === null) return values.length === 0
      return values.some((v) => compare(v, filter.op, filter.value, caseExact))
    }
  }
}

/**
 * The value of a simple `attr eq "value"` filter on one of `attributes`, or
 * `undefined` when the filter is anything else — what identity providers send
 * before a create (`userName eq "ana@firm.ao"`, `externalId eq "…"`), and what a
 * database-backed directory can turn into an indexed lookup.
 */
export function equalityOf(filter: ScimFilter | undefined, attributes: readonly string[]): { attribute: string; value: string } | undefined {
  if (filter?.kind !== 'compare' || filter.op !== 'eq' || typeof filter.value !== 'string' || filter.path.length !== 1) return undefined
  const name = filter.path[0]!.toLowerCase()
  const attribute = attributes.find((a) => a.toLowerCase() === name)
  return attribute === undefined ? undefined : { attribute, value: filter.value }
}
