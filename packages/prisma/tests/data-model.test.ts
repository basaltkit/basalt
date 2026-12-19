import { describe, expect, it } from 'vitest'
import { ModelFieldsUnavailableError, UnknownModelError, UniqueIndexes, modelFields, runtimeModels } from '../src/index.js'

// BK-015 (SmartLand): one adapter reads `_runtimeDataModel`, whatever shape the
// installed Prisma gives it. These are the shapes the generated clients ship.

// Prisma 7's generated client: name, kind, type — nothing about required or list.
const prisma7 = {
  _runtimeDataModel: {
    models: {
      StockBatch: {
        dbName: 'stock_batches',
        schema: null,
        fields: [
          { name: 'id', kind: 'scalar', type: 'String' },
          { name: 'quantity', kind: 'scalar', type: 'Int' },
          { name: 'expiresAt', kind: 'scalar', type: 'DateTime' },
          { name: 'status', kind: 'enum', type: 'BatchStatus' },
          { name: 'product', kind: 'object', type: 'Product', relationName: 'ProductToStockBatch' },
        ],
      },
      Product: { dbName: null, fields: [{ name: 'id', kind: 'scalar', type: 'String' }] },
    },
  },
}

// The fuller shape (as earlier clients carried it): the flags are passed on.
const withFlags = {
  _runtimeDataModel: {
    models: {
      Product: {
        dbName: null,
        fields: [
          { name: 'id', kind: 'scalar', type: 'String', isList: false, isRequired: true, hasDefaultValue: true, isId: true, isUpdatedAt: false },
          { name: 'tags', kind: 'scalar', type: 'String', isList: true, isRequired: true, hasDefaultValue: false, isId: false, isUpdatedAt: false },
          { name: 'notes', kind: 'scalar', type: 'String', isList: false, isRequired: false, hasDefaultValue: false, isId: false, isUpdatedAt: false },
        ],
      },
    },
  },
}

describe('modelFields (BK-015)', () => {
  it('Prisma 7: types only — isRequired and isList are left out, never guessed', () => {
    const fields = modelFields(prisma7, 'StockBatch')
    expect(fields.map((f) => [f.name, f.kind, f.type])).toEqual([
      ['id', 'scalar', 'String'],
      ['quantity', 'scalar', 'Int'],
      ['expiresAt', 'scalar', 'DateTime'],
      ['status', 'enum', 'BatchStatus'],
      ['product', 'object', 'Product'],
    ])
    for (const field of fields) {
      expect(field).not.toHaveProperty('isRequired')
      expect(field).not.toHaveProperty('isList')
    }
    expect(runtimeModels(prisma7)?.get('StockBatch')?.table).toBe('stock_batches')
    expect(runtimeModels(prisma7)?.get('Product')?.table).toBe('Product')
  })

  it('passes on the flags a client does carry', () => {
    expect(modelFields(withFlags, 'Product')).toEqual([
      { name: 'id', kind: 'scalar', type: 'String', isList: false, isRequired: true, hasDefault: true, isId: true, isUpdatedAt: false },
      { name: 'tags', kind: 'scalar', type: 'String', isList: true, isRequired: true, hasDefault: false, isId: false, isUpdatedAt: false },
      { name: 'notes', kind: 'scalar', type: 'String', isList: false, isRequired: false, hasDefault: false, isId: false, isUpdatedAt: false },
    ])
  })

  it('a client without a data model (Prisma 8 contract client, a mock) is refused with the way out', () => {
    for (const client of [{}, { orm: {} }, null, 'x', { _runtimeDataModel: null }]) {
      expect(() => modelFields(client, 'Product')).toThrow(ModelFieldsUnavailableError)
    }
    expect(() => modelFields({}, 'Product')).toThrow(/basalt prisma:fields/)
    const throwing = Object.defineProperty({}, '_runtimeDataModel', { get() { throw new Error('engine gone') } })
    expect(runtimeModels(throwing)).toBeUndefined()
  })

  it('an unknown model names the known ones', () => {
    expect(() => modelFields(prisma7, 'Nope')).toThrow(UnknownModelError)
    expect(() => modelFields(prisma7, 'Nope')).toThrow(/StockBatch, Product/)
  })

  it('skips malformed entries instead of half-reading them, and hands out copies', () => {
    const odd = { _runtimeDataModel: { models: { 'bad name': { fields: [] }, A: { fields: 'x' }, B: { fields: [null, { name: 1 }, { name: 'ok', type: 'Int' }, { name: 'x y' }] } } } }
    const models = runtimeModels(odd)
    expect([...(models?.keys() ?? [])]).toEqual(['B'])
    expect(modelFields(odd, 'B')).toEqual([{ name: 'ok', kind: 'scalar', type: 'Int' }])
    const first = modelFields(odd, 'B')
    first[0]!.type = 'changed'
    expect(modelFields(odd, 'B')[0]!.type).toBe('Int')
  })

  it('UniqueIndexes reads through the same adapter', () => {
    const indexes = new UniqueIndexes()
    indexes.learn(prisma7)
    indexes.learn(prisma7) // learned once
    expect(indexes.lookup('stock_batches_quantity_key', 'StockBatch')).toEqual(['quantity'])
    expect(indexes.lookup('stock_batches_product_key', 'StockBatch')).toBeUndefined() // a relation is no column
  })
})
