import { describe, expect, it } from 'vitest'
import { prismaPushSubscriptionStore, type PrismaPushSubscriptionsClient } from '../src/index.js'

type Row = { id: string; recipientId: string; endpoint: string; p256dh: string; auth: string; createdAt: Date }

function fakeClient(): PrismaPushSubscriptionsClient & { rows: Row[] } {
  const rows: Row[] = []
  return {
    rows,
    pushSubscription: {
      async upsert({ where, create, update }) {
        const found = rows.find((r) => r.id === where.id)
        if (found) return Object.assign(found, update)
        rows.push({ ...create })
        return create
      },
      async findMany({ where }) {
        return rows.filter((r) => r.recipientId === where.recipientId)
      },
      async deleteMany({ where }) {
        const before = rows.length
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.id === where.id) rows.splice(i, 1)
        return { count: before - rows.length }
      },
    },
  }
}

const sub = (endpoint: string) => ({ endpoint, keys: { p256dh: 'P'.repeat(87), auth: 'A'.repeat(22) }, createdAt: 1_700_000_000_000 })

// LexFirma E9: a durable registry of push subscriptions.
describe('PrismaPushSubscriptionStore', () => {
  it('saves, lists per recipient, moves an endpoint to its new owner, removes', async () => {
    const client = fakeClient()
    const store = prismaPushSubscriptionStore(client)
    await store.save('u1', sub('https://fcm.googleapis.com/fcm/send/a'))
    await store.save('u1', sub('https://fcm.googleapis.com/fcm/send/b'))
    expect((await store.list('u1')).map((s) => s.endpoint)).toEqual([
      'https://fcm.googleapis.com/fcm/send/a',
      'https://fcm.googleapis.com/fcm/send/b',
    ])
    expect(client.rows[0]!.id).toMatch(/^[0-9a-f]{64}$/)
    await store.save('u2', sub('https://fcm.googleapis.com/fcm/send/a'))
    expect(await store.list('u1')).toHaveLength(1)
    expect((await store.list('u2'))[0]).toEqual(sub('https://fcm.googleapis.com/fcm/send/a'))
    await store.remove('https://fcm.googleapis.com/fcm/send/a')
    expect(await store.list('u2')).toEqual([])
  })

  it('names the missing model', () => {
    expect(() => prismaPushSubscriptionStore({} as never)).toThrow(/pushSubscription/)
  })
})
