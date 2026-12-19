import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PrismaPg } from '@prisma/adapter-pg'
import { modelFields, runtimeModels } from '@basaltkit/prisma'

// BK-015: the data-model adapter against the Prisma 7 client this repo
// generates — the shape the adapter claims to read, not a hand-made copy.
// Needs only the generated client: the client is built, never connected.
const generated = fileURLToPath(new URL('../generated/client/index.js', import.meta.url))

describe.skipIf(!existsSync(generated))('modelFields on a real Prisma 7 client', () => {
  const client = async () => {
    const { PrismaClient } = (await import(generated)) as { PrismaClient: new (opts: unknown) => unknown }
    return new PrismaClient({ adapter: new PrismaPg({ connectionString: 'postgresql://never:never@127.0.0.1:1/never' }) })
  }

  it('reads every model, its table and its fields with their types', async () => {
    const db = await client()
    const models = runtimeModels(db)
    expect(models?.get('AuthUser')?.table).toBe('auth_users')
    expect(modelFields(db, 'AuthUser').map((f) => [f.name, f.kind, f.type])).toEqual([
      ['id', 'scalar', 'String'],
      ['email', 'scalar', 'String'],
      ['passwordHash', 'scalar', 'String'],
      ['emailVerified', 'scalar', 'Boolean'],
    ])
    expect(modelFields(db, 'AuthSession').find((f) => f.name === 'expiresAt')?.type).toBe('DateTime')
  })

  it('records what this Prisma version leaves out: required and list are not in its data model', async () => {
    // If this starts failing, the client now carries them: the adapter passes
    // them on as they are, and the docs can say so.
    for (const field of modelFields(await client(), 'AuthUser')) {
      expect(field.isRequired).toBeUndefined()
      expect(field.isList).toBeUndefined()
    }
  })
})
