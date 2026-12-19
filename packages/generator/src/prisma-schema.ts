/**
 * Reads the models of a Prisma schema (`schema.prisma`, or the files of a
 * multi-file schema) as text, at development time — no Prisma package, no
 * engine, no client internals. `make:crud` builds a resource from an existing
 * model with it, `prisma:fields` writes a typed field list for runtime use,
 * and `@basaltkit/ai` grounds its plans in it (BK-014, BK-015).
 *
 * It reads what the Prisma Schema Language states on a field line: type,
 * `?`/`[]`, `@id`, `@default`, `@updatedAt`, `@unique`, `@map` and the owning
 * side of `@relation`. Formatted schemas (`prisma format`) put every field on
 * its own line and every closing brace on its own line, which is what this
 * expects; a block that never closes is ignored rather than half-read.
 */

/** Prisma's built-in scalar types. A type that is none of these, no enum and no model is still read as a scalar (Prisma 8's `TimestamptzString`, a native alias). */
export const PRISMA_SCALAR_TYPES: ReadonlySet<string> = new Set(['String', 'Int', 'BigInt', 'Float', 'Decimal', 'Boolean', 'DateTime', 'Json', 'Bytes'])

export interface SchemaRelation {
  /** The foreign-key scalars on this model. */
  fields: string[]
  /** The columns they point at. */
  references: string[]
}

export interface SchemaField {
  name: string
  /** As declared, without `?` / `[]`: `String`, `DateTime`, an enum's or a model's name. */
  type: string
  kind: 'scalar' | 'enum' | 'object' | 'unsupported'
  isList: boolean
  /** Prisma's sense: not marked `?` (a list is required). */
  isRequired: boolean
  /** `@default(...)` is present. */
  hasDefault: boolean
  isId: boolean
  isUpdatedAt: boolean
  isUnique: boolean
  /** The `@map("…")` column, when the field declares one. */
  column?: string
  /** The owning side of a relation: `@relation(fields: [...], references: [...])`. */
  relation?: SchemaRelation
}

export interface SchemaModel {
  name: string
  /** The `@@map("…")` table, when the model declares one. */
  table?: string
  fields: SchemaField[]
  /** The fields of `@@id([...])`, when the model has a compound id. */
  compoundId?: string[]
}

export interface PrismaSchemaInfo {
  models: SchemaModel[]
  enums: Array<{ name: string; values: string[] }>
}

const FIELD = /^([A-Za-z_][A-Za-z0-9_]*)\s+(Unsupported\("(?:[^"\\]|\\.)*"\)|[A-Za-z_][A-Za-z0-9_.]*)(\[\])?(\?)?(?:\s+(.*))?$/

/**
 * Parses one schema, or the files of a multi-file schema together (a model
 * may name an enum or a model declared in another file).
 */
export function parsePrismaSchema(sources: string | readonly string[]): PrismaSchemaInfo {
  const blocks = (typeof sources === 'string' ? [sources] : sources).flatMap((source) => readBlocks(source))
  const enums = blocks.filter((b) => b.kind === 'enum').map((b) => ({ name: b.name, values: b.lines.map((l) => l.split(/\s+/)[0] as string).filter((v) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) }))
  const enumNames = new Set(enums.map((e) => e.name))
  const modelNames = new Set(blocks.filter((b) => b.kind === 'model' || b.kind === 'view').map((b) => b.name))
  const typeNames = new Set(blocks.filter((b) => b.kind === 'type').map((b) => b.name))
  const models: SchemaModel[] = []
  for (const block of blocks) {
    if (block.kind !== 'model' && block.kind !== 'view') continue
    const fields: SchemaField[] = []
    let table: string | undefined
    let compoundId: string[] | undefined
    for (const line of block.lines) {
      if (line.startsWith('@@')) {
        table ??= /^@@map\(\s*(?:name:\s*)?"([^"]+)"/.exec(line)?.[1]
        const id = /^@@id\(\s*(?:fields:\s*)?\[([^\]]*)\]/.exec(line)?.[1]
        if (id !== undefined) compoundId = id.split(',').map((s) => s.trim()).filter(Boolean)
        continue
      }
      const m = FIELD.exec(line)
      if (!m) continue
      const [, name, rawType, list, optional, attributes = ''] = m as unknown as [string, string, string, string | undefined, string | undefined, string | undefined]
      const type = rawType.startsWith('Unsupported(') ? 'Unsupported' : rawType
      const kind: SchemaField['kind'] = type === 'Unsupported'
        ? 'unsupported'
        : enumNames.has(type) ? 'enum' : modelNames.has(type) || typeNames.has(type) ? 'object' : 'scalar'
      const attrs = withoutStrings(attributes)
      const column = /@map\(\s*(?:name:\s*)?"([^"]+)"/.exec(attributes)?.[1]
      const relation = relationOf(attrs)
      fields.push({
        name,
        type,
        kind,
        isList: list !== undefined,
        isRequired: optional === undefined,
        hasDefault: /@default\(/.test(attrs),
        isId: /@id\b/.test(attrs),
        isUpdatedAt: /@updatedAt\b/.test(attrs),
        isUnique: /@unique\b/.test(attrs),
        ...(column ? { column } : {}),
        ...(relation ? { relation } : {}),
      })
    }
    models.push({ name: block.name, fields, ...(table ? { table } : {}), ...(compoundId ? { compoundId } : {}) })
  }
  return { models, enums }
}

interface Block {
  kind: string
  name: string
  lines: string[]
}

/**
 * The top-level blocks, each with its trimmed, comment-free, non-empty lines.
 * Braces are matched outside string literals and comments, so a formatted
 * schema and a compact one (`model User { id String @id }`) read alike; a
 * `@@` attribute that shares a line with a field gets a line of its own. A
 * block that never closes is dropped, not half-read.
 */
function readBlocks(source: string): Block[] {
  const text = source.split(/\r?\n/).map(stripComment).join('\n')
  const blocks: Block[] = []
  const start = /\b(model|enum|type|view)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g
  let match: RegExpExecArray | null
  while ((match = start.exec(text)) !== null) {
    const open = start.lastIndex
    const closed = closingBrace(text, open)
    const close = closed === -1 ? text.length : closed
    // A block opening inside this one (or a block that never closes) means
    // this one is malformed: drop it and read on from the next block.
    const inner = /\b(?:model|enum|type|view)\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/.exec(withoutStrings(text.slice(open, close)))
    if (closed === -1 && !inner) break
    if (inner) {
      start.lastIndex = open + inner.index
      continue
    }
    const lines = text.slice(open, close)
      .replace(/\s+(@@)/g, '\n$1')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
    blocks.push({ kind: match[1] as string, name: match[2] as string, lines })
    start.lastIndex = close + 1
  }
  return blocks
}

/** The index of the `}` that closes the block opened just before `from`, or -1. */
function closingBrace(text: string, from: number): number {
  let depth = 1
  let inString = false
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i
  }
  return -1
}

/** Drops a `//` comment outside a string literal: `"postgres://…"` survives. */
function stripComment(line: string): string {
  let inString = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '\\' && inString) i++
    else if (c === '"') inString = !inString
    else if (!inString && c === '/' && line[i + 1] === '/') return line.slice(0, i)
  }
  return line
}

/** The attributes with every string literal emptied, so `@default("@id")` reads as no `@id`. */
function withoutStrings(attributes: string): string {
  return attributes.replace(/"(?:[^"\\]|\\.)*"/g, '""')
}

function relationOf(attrs: string): SchemaRelation | undefined {
  const attribute = /@relation\(([^)]*)\)/.exec(attrs)?.[1]
  if (attribute === undefined) return undefined
  const list = (key: string): string[] | undefined => {
    const inner = new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`).exec(attribute)?.[1]
    return inner === undefined ? undefined : inner.split(',').map((name) => name.trim()).filter(Boolean)
  }
  const fields = list('fields')
  const references = list('references')
  return fields && references ? { fields, references } : undefined
}
