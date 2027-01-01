// One measurement in a fresh process:
//   node --expose-gc bench/worker.mjs <scenario> <baseline|current> <entries>
// Prints one JSON line. Run by bench/run.mjs. Needs `pnpm build` first.
import { performance } from 'node:perf_hooks'
import { MemoryCacheDriver } from '../dist/index.js'
import { MemoryCacheDriver as BaselineDriver } from './baseline-memory-driver.js'

const [scenario, engine, entriesArg] = process.argv.slice(2)
const N = Number(entriesArg)
const make = () => (engine === 'baseline' ? new BaselineDriver({ maxEntries: N }) : new MemoryCacheDriver({ maxEntries: N }))
// Operations per sample: 20,000, fewer for the largest caches so the old
// driver's O(n) writes finish in seconds. Both drivers always run the same count.
const OPS = Math.min(20_000, Math.max(200, Math.floor(2e7 / N)))
const SAMPLES = 20

const percentiles = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))]
  return { p50: at(0.5), p99: at(0.99) }
}

async function fill(d, ttl) {
  for (let i = 0; i < N; i++) await d.set(`fill:${i}`, { id: i, name: `value ${i}` }, ttl?.(i), i % 10 === 0 ? ['group'] : [])
}

// TTL mix for the "realistic" scenario: 70% of writes carry a TTL (1–10 min), 30% don't.
const realisticTtl = (i) => (i % 10 < 7 ? 60_000 * (1 + (i % 10)) : undefined)

async function run() {
  const d = make()
  let write = 0
  let nextKey
  let op
  switch (scenario) {
    case 'set-below-cap':
      // Writes that fit: the cap is never reached (the cache is filled to half).
      for (let i = 0; i < N / 2; i++) await d.set(`fill:${i}`, i)
      nextKey = () => `fill:${write++ % (N / 2)}`
      op = (k) => d.set(k, 1)
      break
    case 'set-at-cap':
      // Full cache, new keys, no TTL: every write evicts the LRU entry.
      await fill(d)
      nextKey = () => `new:${write++}`
      op = (k) => d.set(k, 1)
      break
    case 'set-at-cap-ttl':
      // Full cache, 70% of entries with a TTL that has not expired, new keys.
      await fill(d, realisticTtl)
      nextKey = () => `new:${write++}`
      op = (k) => d.set(k, 1, realisticTtl(write))
      break
    case 'get-hit':
      await fill(d, realisticTtl)
      nextKey = () => `fill:${(write++ * 7919) % N}`
      op = (k) => d.get(k)
      break
    case 'mixed':
      // 90% reads of a hot set, 10% writes of new keys, cache full: a typical read-through cache.
      await fill(d, realisticTtl)
      nextKey = () => (write++ % 10 === 0 ? `new:${write}` : `fill:${(write * 7919) % N}`)
      op = (k) => (k.startsWith('new:') ? d.set(k, 1, realisticTtl(write)) : d.get(k))
      break
    default:
      throw new Error(`unknown scenario ${scenario}`)
  }
  // Warm-up: one sample's worth of operations, discarded.
  for (let i = 0; i < OPS; i++) await op(nextKey())
  globalThis.gc?.()
  const perOpUs = []
  const t0 = performance.now()
  for (let s = 0; s < SAMPLES; s++) {
    const start = performance.now()
    for (let i = 0; i < OPS; i++) await op(nextKey())
    perOpUs.push(((performance.now() - start) * 1000) / OPS)
  }
  const wall = performance.now() - t0
  globalThis.gc?.()
  const m = process.memoryUsage()
  return {
    meanUs: perOpUs.reduce((a, b) => a + b, 0) / perOpUs.length,
    ...Object.fromEntries(Object.entries(percentiles(perOpUs)).map(([k, v]) => [`${k}Us`, v])),
    opsPerSec: (SAMPLES * OPS * 1000) / wall,
    heapUsedMb: m.heapUsed / 2 ** 20,
    size: d.size,
  }
}

process.stdout.write(`${JSON.stringify(await run())}\n`)
