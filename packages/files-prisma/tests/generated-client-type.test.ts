import { describe, expect, it } from 'vitest'
import { prismaFilesStore, type PrismaFilesClient } from '../src/index.js'

// The shape `prisma generate` emits for `aggregate` (prisma-client-js and
// prisma-client): a generic constrained by the args type, whose result maps
// over the args' keys — so, instantiated with the constraint, every level is
// optional. The fakes in the other tests are typed by hand and cannot catch a
// client that a real app fails to pass; this one is typed like the generated one.
type AggregateArgs = { where?: Record<string, unknown>; _sum?: { size?: true } }
type SumOutput = { size: bigint | null }
type ScalarOf<T, O> = O extends object ? { [P in keyof T]: P extends keyof O ? O[P] : never } : never
type AggregateResult<T extends AggregateArgs> = { [P in keyof T & '_sum']: ScalarOf<T[P], SumOutput | null> }

interface GeneratedLikeClient {
  file: {
    findUnique(args: { where: { id: string } }): Promise<null>
    findMany(args: Record<string, unknown>): Promise<[]>
    create(args: Record<string, unknown>): Promise<never>
    updateMany(args: Record<string, unknown>): Promise<{ count: number }>
    deleteMany(args: Record<string, unknown>): Promise<{ count: number }>
    aggregate<T extends AggregateArgs>(args: T): Promise<AggregateResult<T>>
  }
}

describe('PrismaFilesClient', () => {
  it('accepts a client typed like a generated one, without a cast', async () => {
    const generated: GeneratedLikeClient = {
      file: {
        findUnique: async () => null,
        findMany: async () => [],
        create: async () => {
          throw new Error('unused')
        },
        updateMany: async () => ({ count: 0 }),
        deleteMany: async () => ({ count: 0 }),
        aggregate: async () => ({ _sum: { size: 42n } }) as never,
      },
    }
    // The assertion is the compile: this line failed `tsc` before the fix.
    const client: PrismaFilesClient = generated
    expect(await prismaFilesStore(client).store.totalSize('t1')).toBe(42)
  })

  it('reads a missing _sum as zero', async () => {
    const client = { file: { aggregate: async () => ({}) } } as unknown as PrismaFilesClient
    expect(await prismaFilesStore(client).store.totalSize('t1')).toBe(0)
  })
})
