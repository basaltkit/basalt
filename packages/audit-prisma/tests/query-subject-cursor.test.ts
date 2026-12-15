import { describe, it } from 'vitest'
import { exerciseTrailQueries } from '../../audit/tests/trail-queries.js'
import { PrismaAuditStore, type PrismaAuditClient } from '../src/index.js'
import { cmp, matches, type Where } from './prisma-where.js'

type Row = Record<string, unknown> & { id: string; at: Date; seq?: number | null }

/** A stand-in client that honours where (incl. OR), orderBy (at/id or seq), take and skip. */
function fakeClient(): PrismaAuditClient {
  const rows: Row[] = []
  return {
    auditEntry: {
      async create({ data }: { data: Row }) {
        rows.push({ ...data })
        return data
      },
      async findMany(args: { where?: Where; orderBy?: Array<Record<string, 'asc' | 'desc'>>; take?: number; skip?: number }) {
        let out = rows.filter((r) => matches(r, args.where))
        const order = args.orderBy ?? []
        out = [...out].sort((a, b) => {
          for (const o of order) {
            const [key, dir] = Object.entries(o)[0]!
            const c = cmp(a[key], b[key])
            if (c !== 0) return dir === 'desc' ? -c : c
          }
          return 0
        })
        const start = args.skip ?? 0
        return args.take === undefined ? out.slice(start) : out.slice(start, start + args.take)
      },
      async count({ where }: { where?: Where }) {
        return rows.filter((r) => matches(r, where)).length
      },
    },
  } as unknown as PrismaAuditClient
}

describe('PrismaAuditStore: subject, until and a keyset cursor (LexFirma E7)', () => {
  it('filters, pages and verifies like the memory store', async () => {
    await exerciseTrailQueries(new PrismaAuditStore(fakeClient()))
  })
})
