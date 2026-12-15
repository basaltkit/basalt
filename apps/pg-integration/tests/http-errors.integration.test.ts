import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, ensureMetadata } from '@basaltkit/core'
import { PrismaPg } from '@prisma/adapter-pg'
import { prismaErrorMapper, prismaPlugin } from '@basaltkit/prisma'

// A unique violation through @prisma/adapter-pg: PostgreSQL reports only the
// index (`constraint: { index }`), and prismaPlugin reads the fields back from
// the index name and the client's data model. Gated on TEST_DATABASE_URL.
const url = process.env['TEST_DATABASE_URL']

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = any

describe.skipIf(!url)('P2002 through a driver adapter, against real PostgreSQL', () => {
  let client: Client
  const id = `e24-${Date.now()}`

  beforeAll(async () => {
    const clientModule: string = '../generated/client/index.js'
    const { PrismaClient } = (await import(clientModule)) as { PrismaClient: new (opts?: unknown) => Client }
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) })
  })
  afterAll(async () => {
    await client.authUser.deleteMany({ where: { id: { startsWith: id } } })
    await client.$disconnect()
  })
  // The plugin's shutdown disconnects its client: hand it a wrapper that keeps ours.
  const pluginClient = () => new Proxy(client, { get: (t, k) => (k === '$disconnect' ? async () => {} : t[k]) })

  const violation = async (): Promise<unknown> => {
    await client.authUser.create({ data: { id: `${id}-a`, email: `${id}@example.test`, passwordHash: 'x' } })
    try {
      await client.authUser.create({ data: { id: `${id}-b`, email: `${id}@example.test`, passwordHash: 'x' } })
    } catch (e) {
      return e
    }
    throw new Error('expected a unique violation')
  }

  it('the plugin maps it to 409 with the field the index covers', async () => {
    const error = await violation()
    // What the adapter reports: the index, not the columns.
    expect((error as { code?: string }).code).toBe('P2002')
    expect(prismaErrorMapper(error)!.details).toBeUndefined()

    const app = createApp({ plugins: [prismaPlugin({ client: pluginClient() })] })
    await app.boot()
    const mappers = ensureMetadata(app.container).get('http:error-mappers') as Array<(e: unknown) => { status: number; code: string; details?: unknown } | undefined>
    const mapped = mappers.map((m) => m(error)).find((r) => r !== undefined)!
    expect(mapped).toMatchObject({ status: 409, code: 'DB_UNIQUE_VIOLATION', details: { fields: ['email'] } })
    await app.shutdown()
  })
})
