import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { redisScheduleLock, scheduleLockTableSql, sqlScheduleLock, type RedisLockClient } from '../src/index.js'

/** A tiny in-memory stand-in for the two ioredis calls the lock makes. */
function fakeRedis(clock: () => number): RedisLockClient & { keys: Map<string, { value: string; until: number }> } {
  const keys = new Map<string, { value: string; until: number }>()
  const live = (key: string) => {
    const entry = keys.get(key)
    if (entry && entry.until <= clock()) keys.delete(key)
    return keys.get(key)
  }
  return {
    keys,
    async set(key, value, _px, ttl, _nx) {
      if (live(key)) return null
      keys.set(key, { value, until: clock() + ttl })
      return 'OK'
    },
    async eval(_script, _n, key, owner) {
      if (live(key!)?.value !== owner) return 0
      keys.delete(key!)
      return 1
    },
  }
}

describe('redisScheduleLock', () => {
  it('one replica wins until the TTL lapses; release frees only its own key', async () => {
    let now = 0
    const redis = fakeRedis(() => now)
    const a = redisScheduleLock(redis)
    const b = redisScheduleLock(redis)
    expect(await a.acquire('report:2026-12-15T03:00', 60_000)).toBe(true)
    expect(await b.acquire('report:2026-12-15T03:00', 60_000)).toBe(false)
    await b.release('report:2026-12-15T03:00') // not b's: no effect
    expect(await b.acquire('report:2026-12-15T03:00', 60_000)).toBe(false)
    now += 60_001
    expect(await b.acquire('report:2026-12-15T03:00', 60_000)).toBe(true)
    await a.release('report:2026-12-15T03:00') // a's lock expired and b holds it now
    expect(redis.keys.get('report:2026-12-15T03:00')).toBeDefined()
    await b.release('report:2026-12-15T03:00')
    expect(await a.acquire('report:2026-12-15T03:00', 1)).toBe(true)
  })

  it('refuses a client without set/eval', () => {
    expect(() => redisScheduleLock({} as never)).toThrow(/ioredis/)
  })
})

describe('sqlScheduleLock (SQLite)', () => {
  it('takes a free or expired key atomically and releases only its own', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(scheduleLockTableSql({ dialect: 'sqlite' }))
    let now = 1_000
    const execute = (sql: string, params: unknown[]) => Number(db.prepare(sql).run(...(params as never[])).changes)
    const a = sqlScheduleLock({ execute, dialect: 'sqlite', now: () => now })
    const b = sqlScheduleLock({ execute, dialect: 'sqlite', now: () => now })
    const results = await Promise.all([a.acquire('k', 60_000), b.acquire('k', 60_000)])
    expect(results.filter(Boolean)).toHaveLength(1)
    const [winner, loser] = results[0] ? [a, b] : [b, a]
    await loser.release('k')
    expect(await loser.acquire('k', 60_000)).toBe(false)
    now += 60_000
    expect(await loser.acquire('k', 60_000)).toBe(true)
    await winner.release('k') // expired and taken over: untouched
    expect(db.prepare('SELECT count(*) AS n FROM basalt_schedule_locks').get()).toEqual({ n: 1 })
  })

  it('writes Postgres placeholders and refuses unsafe table names', async () => {
    const seen: string[] = []
    const lock = sqlScheduleLock({ execute: (sql) => (seen.push(sql), 1), table: 'locks' })
    expect(await lock.acquire('k', 10)).toBe(true)
    expect(seen[0]).toContain('VALUES ($1, $2, $3)')
    expect(seen[0]).toContain('WHERE locks.expires_at <= $4')
    expect(() => sqlScheduleLock({ execute: () => 0, table: 'x; drop table y' })).toThrow(/invalid table/)
    expect(scheduleLockTableSql()).toContain('expires_at BIGINT')
  })
})
