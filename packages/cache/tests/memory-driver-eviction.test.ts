import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cache, MemoryCacheDriver } from '../src/index.js'
// The driver as it was before O(1) eviction: the oracle for "same behaviour".
import { MemoryCacheDriver as BaselineDriver } from '../bench/baseline-memory-driver.js'

function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Heap nodes held, read for the memory-bound tests. */
const heapLength = (driver: MemoryCacheDriver): number => (driver as unknown as { heap: unknown[] }).heap.length

describe('MemoryCacheDriver: same behaviour as the original driver', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }))
  afterEach(() => vi.useRealTimers())

  it('agrees on random sequences of every operation (1,000 rounds)', async () => {
    const rounds = Number(process.env.CACHE_DIFF_ROUNDS ?? 1000)
    for (let round = 0; round < rounds; round++) {
      const r = rng(round + 1)
      const cap = [0, 1, 2, 3, 5, 8, Infinity][Math.floor(r() * 7)]!
      const current = new MemoryCacheDriver({ maxEntries: cap })
      const baseline = new BaselineDriver({ maxEntries: cap })
      const log: string[] = [`round ${round} cap ${cap}`]
      const key = () => `k${Math.floor(r() * 10)}`
      for (let step = 0; step < 60; step++) {
        const k = r()
        if (k < 0.4) {
          const [kk, ttl] = [key(), r() < 0.5 ? undefined : Math.floor(r() * 40)]
          const tags = r() < 0.3 ? ['t1'] : r() < 0.5 ? ['t2'] : []
          log.push(`set ${kk} ttl=${ttl} ${tags}`)
          await current.set(kk, step, ttl, tags)
          await baseline.set(kk, step, ttl, tags)
        } else if (k < 0.75) {
          const kk = key()
          log.push(`get ${kk}`)
          // The live entries are identical; which EXPIRED entry was dropped to
          // make room may differ (both were invisible already), so compare
          // only what a caller can see: the value.
          expect(await current.get(kk), log.join('\n')).toEqual(await baseline.get(kk))
        } else if (k < 0.82) {
          const kk = key()
          log.push(`delete ${kk}`)
          await current.delete(kk)
          await baseline.delete(kk)
        } else if (k < 0.86) {
          log.push('flushTags t1')
          await current.flushTags(['t1'])
          await baseline.flushTags(['t1'])
        } else if (k < 0.88) {
          log.push('flushPrefix k1')
          await current.flushPrefix('k1')
          await baseline.flushPrefix('k1')
        } else {
          const ms = Math.floor(r() * 30)
          log.push(`advance ${ms}`)
          vi.advanceTimersByTime(ms)
        }
        expect(current.size, log.join('\n')).toBeLessThanOrEqual(Math.max(cap, 0))
      }
      // Final sweep: every key reads the same.
      for (let i = 0; i < 10; i++) expect(await current.get(`k${i}`), log.join('\n')).toEqual(await baseline.get(`k${i}`))
    }
  })
})

describe('MemoryCacheDriver: TTL, eviction and capacity', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }))
  afterEach(() => vi.useRealTimers())

  it('expires an entry exactly at its TTL', async () => {
    const d = new MemoryCacheDriver()
    await d.set('a', 1, 100)
    vi.advanceTimersByTime(99)
    expect(await d.get('a')).toBe(1)
    vi.advanceTimersByTime(1)
    expect(await d.get('a')).toBeUndefined()
  })

  it('evicts an expired entry before any live one, wherever it sits in LRU order', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 3 })
    await d.set('live-old', 1)
    await d.set('live-mid', 2)
    await d.set('short', 3, 10) // most recently used, but expires first
    vi.advanceTimersByTime(20)
    await d.set('new', 4)
    expect(await d.get('live-old')).toBe(1)
    expect(await d.get('live-mid')).toBe(2)
    expect(await d.get('new')).toBe(4)
    expect(d.size).toBe(3)
  })

  it('among expired entries any may go, but no live entry goes while one is expired', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 4 })
    await d.set('e1', 1, 50)
    await d.set('e2', 2, 10)
    await d.set('live', 3)
    await d.set('e3', 4, 30)
    vi.advanceTimersByTime(100)
    await d.set('n1', 5)
    await d.set('n2', 6)
    await d.set('n3', 7)
    expect(await d.get('live')).toBe(3)
    expect([await d.get('n1'), await d.get('n2'), await d.get('n3')]).toEqual([5, 6, 7])
  })

  it('evicts the least recently used live entry when nothing has expired', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 3 })
    await d.set('a', 1, 10_000)
    await d.set('b', 2)
    await d.set('c', 3, 10_000)
    await d.get('a')
    await d.set('d', 4)
    expect(await d.get('b')).toBeUndefined()
    expect(await d.get('a')).toBe(1)
  })

  it('a rewritten key keeps only its new TTL (the old expiry no longer applies)', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 2 })
    await d.set('a', 1, 10)
    await d.set('a', 2) // no TTL now
    await d.set('b', 3)
    vi.advanceTimersByTime(50)
    await d.set('c', 4) // the stale 10 ms expiry must not make 'a' look expired
    expect(await d.get('a')).toBeUndefined() // evicted as LRU, like before
    expect(await d.get('b')).toBe(3)
    expect(await d.get('c')).toBe(4)
  })

  it('maxEntries 0 keeps nothing, Infinity never evicts', async () => {
    const zero = new MemoryCacheDriver({ maxEntries: 0 })
    await zero.set('a', 1)
    expect(zero.size).toBe(0)
    const unbounded = new MemoryCacheDriver({ maxEntries: Infinity })
    for (let i = 0; i < 20_000; i++) await unbounded.set(`k${i}`, i, 1)
    expect(unbounded.size).toBe(20_000)
  })

  it('a NaN TTL behaves as before (never expires) and does not break the heap order', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 2 })
    const baseline = new BaselineDriver({ maxEntries: 2 })
    for (const driver of [d, baseline] as MemoryCacheDriver[]) {
      await driver.set('nan', 1, Number.NaN)
      await driver.set('short', 2, 5)
      vi.advanceTimersByTime(10)
      await driver.set('new', 3)
    }
    for (const k of ['nan', 'short', 'new']) expect(await d.get(k)).toEqual(await baseline.get(k))
  })
})

describe('MemoryCacheDriver: memory stays bounded', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }))
  afterEach(() => vi.useRealTimers())

  it('rewriting the same keys with TTLs does not grow the expiry heap', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 100 })
    for (let i = 0; i < 100_000; i++) await d.set(`k${i % 50}`, i, 60_000)
    expect(d.size).toBe(50)
    expect(heapLength(d)).toBeLessThanOrEqual(2 * 50 + 64 + 1)
  })

  it('deletes and flushes leave no heap growth behind', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 1_000 })
    for (let round = 0; round < 50; round++) {
      for (let i = 0; i < 200; i++) await d.set(`r${round}:${i}`, i, 60_000, [`round${round}`])
      await d.flushTags([`round${round}`])
    }
    expect(d.size).toBe(0)
    expect(heapLength(d)).toBeLessThanOrEqual(64 + 1)
    await d.disconnect()
    expect(heapLength(d)).toBe(0)
  })

  it('a full cache under churn stays at its cap', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 1_000 })
    for (let i = 0; i < 50_000; i++) await d.set(`k${i}`, i, i % 3 === 0 ? 5 : undefined)
    expect(d.size).toBe(1_000)
    expect(heapLength(d)).toBeLessThanOrEqual(2 * 1_000 + 64 + 1)
  })
})

describe('MemoryCacheDriver: concurrency and tenant isolation through Cache', () => {
  it('concurrent writers at capacity never exceed the cap and never lose the newest writes', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 500 })
    await Promise.all(Array.from({ length: 5_000 }, (_, i) => d.set(`k${i}`, i, i % 2 ? 1_000 : undefined)))
    expect(d.size).toBe(500)
    expect(await d.get('k4999')).toBe(4999)
  })

  it('eviction pressure from one tenant never lets another tenant read its keys', async () => {
    const d = new MemoryCacheDriver({ maxEntries: 50 })
    const a = new Cache(d, { scope: () => 'tenant-a' })
    const b = new Cache(d, { scope: () => 'tenant-b' })
    await a.put('secret', 'a-value', '1m')
    for (let i = 0; i < 200; i++) await b.put(`k${i}`, i, '1m')
    // A's entry may be evicted by the shared cap (same as before), but B can never see it.
    expect(await b.get('secret')).toBeUndefined()
    await a.put('secret', 'a-value', '1m')
    expect(await a.get('secret')).toBe('a-value')
    expect(await b.get('secret')).toBeUndefined()
  })
})
