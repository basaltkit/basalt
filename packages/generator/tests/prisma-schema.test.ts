import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parsePrismaSchema } from '../src/resource.js'

const SCHEMA = `
generator client {
  provider = "prisma-client-js" // a comment
}

datasource db {
  provider = "postgresql"
  url      = "https://example.com/db" // not a comment start: the // above is inside a string
}

enum BatchStatus {
  OPEN
  CLOSED // closed batches
}

/// A batch of stock.
model StockBatch {
  id        String      @id @default(uuid())
  quantity  Int         @default(0)
  label     String?     @map("batch_label")
  meta      Json        @default("{}")
  note      String      @default("@id { }")
  tags      String[]
  status    BatchStatus @default(OPEN)
  expiresAt DateTime?
  productId String
  product   Product     @relation(fields: [productId], references: [id], onDelete: Cascade)
  geom      Unsupported("geometry(Point, 4326)")?
  updatedAt DateTime    @updatedAt

  @@index([productId])
  @@map("stock_batches")
}

model Product {
  id      String       @id
  sku     String       @unique
  batches StockBatch[]
}
`

describe('parsePrismaSchema (BK-014/BK-015)', () => {
  const { models, enums } = parsePrismaSchema(SCHEMA)
  const batch = models.find((m) => m.name === 'StockBatch')!
  const field = (name: string) => batch.fields.find((f) => f.name === name)

  it('reads models, tables and enums', () => {
    expect(models.map((m) => m.name)).toEqual(['StockBatch', 'Product'])
    expect(batch.table).toBe('stock_batches')
    expect(enums).toEqual([{ name: 'BatchStatus', values: ['OPEN', 'CLOSED'] }])
  })

  it('reads each field: type, kind, list, required, default, id, updatedAt, map, relation', () => {
    expect(field('id')).toMatchObject({ type: 'String', kind: 'scalar', isId: true, hasDefault: true, isRequired: true })
    expect(field('label')).toMatchObject({ isRequired: false, column: 'batch_label', hasDefault: false })
    expect(field('tags')).toMatchObject({ isList: true, isRequired: true })
    expect(field('status')).toMatchObject({ kind: 'enum', type: 'BatchStatus', hasDefault: true })
    expect(field('product')).toMatchObject({ kind: 'object', type: 'Product', relation: { fields: ['productId'], references: ['id'] } })
    expect(field('geom')).toMatchObject({ kind: 'unsupported', isRequired: false })
    expect(field('updatedAt')).toMatchObject({ isUpdatedAt: true, hasDefault: false })
    expect(models[1]!.fields.find((f) => f.name === 'sku')?.isUnique).toBe(true)
  })

  it('braces and attributes inside strings do not end the model or count', () => {
    expect(field('meta')).toMatchObject({ type: 'Json', hasDefault: true })
    expect(field('note')).toMatchObject({ isId: false, hasDefault: true })
    expect(batch.fields.map((f) => f.name)).toContain('updatedAt') // read past `@default("{}")`
  })

  it('a multi-file schema resolves enums and models across files', () => {
    const { models: split } = parsePrismaSchema(['model A {\n  s S\n  b B?\n}\n', 'enum S {\n  X\n}\n', 'model B {\n  id Int @id\n}\n'])
    expect(split[0]!.fields.map((f) => [f.name, f.kind])).toEqual([['s', 'enum'], ['b', 'object']])
  })

  it('an unclosed block is dropped, not half-read; compound ids are read', () => {
    const { models: odd } = parsePrismaSchema('model Broken {\n  id Int @id\nmodel Ok {\n  a Int\n  b Int\n  @@id([a, b])\n}\n')
    expect(odd.map((m) => m.name)).toEqual(['Ok'])
    expect(odd[0]!.compoundId).toEqual(['a', 'b'])
  })

  it("reads a Prisma 8 contract schema's own types as scalars", () => {
    const contract = readFileSync(fileURLToPath(new URL('../../../apps/prisma8-integration/prisma/contract.prisma', import.meta.url)), 'utf8')
    const project = parsePrismaSchema(contract).models.find((m) => m.name === 'Project')!
    expect(project.fields.find((f) => f.name === 'createdAt')).toMatchObject({ type: 'TimestamptzString', kind: 'scalar', hasDefault: true })
  })
})
