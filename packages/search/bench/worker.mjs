// One measurement in a fresh process, through the public `Search` API:
//   node --expose-gc bench/worker.mjs <scenario> <baseline|current> '<json params>'
// Prints one JSON line. Run by bench/run.mjs. Needs `pnpm build` first.
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { Search, MemorySearchDriver } from '../dist/index.js'
import { MemorySearchDriver as BaselineDriver } from './baseline-memory-driver.js'
import { corpus, queries, TENANTS } from './data.mjs'

const [scenario, engine, rawParams] = process.argv.slice(2)
const p = JSON.parse(rawParams ?? '{}')
const INDEX = { name: 'records', fields: ['title', 'body'], filterable: ['status'] }

const percentiles = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))]
  return { mean: s.reduce((a, b) => a + b, 0) / s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: s.at(-1) }
}
const mem = () => {
  const m = process.memoryUsage()
  return { rssMb: m.rss / 2 ** 20, heapUsedMb: m.heapUsed / 2 ** 20 }
}
const cpuMs = (start) => {
  const d = process.cpuUsage(start)
  return (d.user + d.system) / 1000
}

async function setup(docs) {
  const driver = engine === 'baseline' ? new BaselineDriver() : new MemorySearchDriver()
  const search = new Search({ driver, indexes: [INDEX] })
  await search.bulk(INDEX.name, docs)
  return search
}

function optionsFor(q) {
  const options = { tenantId: q.tenantId, limit: q.limit }
  if (scenario === 'filtered') options.filters = { status: q.status }
  // An authorize hook that hides every other document: the Search layer then
  // pages through the driver until it has enough visible hits.
  if (scenario === 'authorize') options.authorize = async (hits) => hits.filter((h) => h.document.ownerId % 2 === 0)
  return options
}

async function run() {
  switch (scenario) {
    case 'startup': {
      const t0 = performance.now()
      const search = await setup(corpus({ docs: 1 }))
      await search.search(INDEX.name, 'alpha', { tenantId: 'tenant-0' })
      return { firstQueryMs: performance.now() - t0, ...mem() }
    }
    case 'build': {
      const docs = corpus({ docs: p.docs })
      globalThis.gc?.()
      const before = mem()
      const cpu = process.cpuUsage()
      const t0 = performance.now()
      const search = await setup(docs)
      // The first query pays any lazy work, so it belongs to "build".
      await search.search(INDEX.name, 'alpha', { tenantId: 'tenant-0' })
      const ms = performance.now() - t0
      const cpuTime = cpuMs(cpu)
      globalThis.gc?.()
      const after = mem()
      return { ms, cpuMs: cpuTime, heapDeltaMb: after.heapUsedMb - before.heapUsedMb, ...after }
    }
    case 'query':
    case 'filtered':
    case 'authorize':
    case 'mixed': {
      const docs = corpus({ docs: p.docs })
      const search = await setup(docs)
      const qs = queries(p.queries)
      for (let i = 0; i < Math.max(5, qs.length / 10); i++) await search.search(INDEX.name, qs[i].q, optionsFor(qs[i]))
      globalThis.gc?.()
      const samples = []
      let checksum = 0
      let writes = 0
      const cpu = process.cpuUsage()
      const t0 = performance.now()
      for (let i = 0; i < qs.length; i++) {
        const q = qs[i]
        // mixed: one document rewritten every 5 queries (cache invalidation path).
        if (scenario === 'mixed' && i % 5 === 0) {
          const d = docs[(i * 7919) % docs.length]
          await search.index(INDEX.name, { ...d, body: `${d.body} edited${i}` })
          writes++
        }
        const s = performance.now()
        const r = await search.search(INDEX.name, q.q, optionsFor(q))
        samples.push(performance.now() - s)
        checksum += r.total + r.hits.length
      }
      const wall = performance.now() - t0
      return { ...percentiles(samples), qps: (qs.length / wall) * 1000, cpuPct: (cpuMs(cpu) / wall) * 100, checksum, writes, ...mem() }
    }
    case 'concurrency': {
      const search = await setup(corpus({ docs: p.docs }))
      const qs = queries(p.queries)
      await search.search(INDEX.name, qs[0].q, { tenantId: qs[0].tenantId })
      globalThis.gc?.()
      const loop = monitorEventLoopDelay({ resolution: 1 })
      let last = performance.now()
      let worst = 0
      let beats = 0
      const beat = setInterval(() => {
        const now = performance.now()
        worst = Math.max(worst, now - last)
        last = now
        beats++
      }, 1)
      loop.enable()
      const samples = []
      let next = 0
      const t0 = performance.now()
      const lane = async () => {
        while (next < qs.length) {
          const q = qs[next++]
          const s = performance.now()
          await search.search(INDEX.name, q.q, { tenantId: q.tenantId, limit: q.limit })
          samples.push(performance.now() - s)
          // Yield to the macrotask queue between requests, as an HTTP server would.
          await new Promise((r) => setImmediate(r))
        }
      }
      await Promise.all(Array.from({ length: p.concurrency }, lane))
      const end = performance.now()
      loop.disable()
      clearInterval(beat)
      worst = Math.max(worst, end - last)
      return {
        ...percentiles(samples),
        qps: (qs.length / (end - t0)) * 1000,
        loopP99Ms: loop.count > 0 ? loop.percentile(99) / 1e6 : worst,
        worstLoopGapMs: worst,
        heartbeatsPerSec: (beats / (end - t0)) * 1000,
        ...mem(),
      }
    }
    default:
      throw new Error(`unknown scenario ${scenario}`)
  }
}

process.stdout.write(`${JSON.stringify(await run())}\n`)
