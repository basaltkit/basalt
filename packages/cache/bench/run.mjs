// MemoryCacheDriver benchmark: the frozen original driver against the one in
// dist/. One process per measurement, the two drivers alternating inside each
// iteration, median of BENCH_ITERATIONS runs (default 5).
//
//   pnpm --filter @basaltkit/cache build && node packages/cache/bench/run.mjs
//   BENCH_ONLY=set-at-cap BENCH_SIZES=10000 node packages/cache/bench/run.mjs
//
// Latency columns are per-operation means over 20 samples (p50/p99 of the
// samples), not single-operation timings: one operation is too short to time.
// Not part of the published package (`files` is `dist` only).
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { fileURLToPath } from 'node:url'

const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 5)
const ONLY = process.env.BENCH_ONLY?.split(',')
const SIZES = (process.env.BENCH_SIZES ?? '100,1000,10000,50000,100000').split(',').map(Number)
const WORKER = fileURLToPath(new URL('./worker.mjs', import.meta.url))
const scenarios = ['set-below-cap', 'set-at-cap', 'set-at-cap-ttl', 'get-hit', 'mixed'].filter((s) => !ONLY || ONLY.includes(s))
const engines = ['baseline', 'current']
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const raw = []
for (const scenario of scenarios) {
  for (const size of SIZES) {
    for (let it = 0; it < ITERATIONS; it++) {
      for (const engine of it % 2 ? [...engines].reverse() : engines) {
        const r = spawnSync(process.execPath, ['--expose-gc', WORKER, scenario, engine, String(size)], { encoding: 'utf8' })
        if (r.status !== 0) throw new Error(`${scenario}/${engine}/${size}: ${r.stderr}`)
        const result = JSON.parse(r.stdout.trim().split('\n').at(-1))
        raw.push({ scenario, size, engine, it, result })
        process.stderr.write(`${scenario.padEnd(15)} ${String(size).padStart(6)} ${engine.padEnd(9)} #${it} ${result.meanUs.toFixed(3)} µs\n`)
      }
    }
  }
}

const fmt = (n) => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2))
let md = `node ${process.version} · ${cpus()[0].model} × ${cpus().length} · load avg at end ${loadavg().map((x) => x.toFixed(1)).join(' ')} · ${ITERATIONS} iterations, median\n\n`
md += '| scenario | entries | before µs/op (p50 / p99) | after µs/op (p50 / p99) | ops/s before → after | speed-up | heap MB before → after |\n|---|---:|---:|---:|---:|---:|---:|\n'
const summary = []
for (const scenario of scenarios) {
  for (const size of SIZES) {
    const pick = (engine, k) => median(raw.filter((x) => x.scenario === scenario && x.size === size && x.engine === engine).map((x) => x.result[k]))
    const b = Object.fromEntries(['meanUs', 'p50Us', 'p99Us', 'opsPerSec', 'heapUsedMb'].map((k) => [k, pick('baseline', k)]))
    const c = Object.fromEntries(['meanUs', 'p50Us', 'p99Us', 'opsPerSec', 'heapUsedMb'].map((k) => [k, pick('current', k)]))
    summary.push({ scenario, size, baseline: b, current: c })
    md += `| ${scenario} | ${size} | ${fmt(b.p50Us)} / ${fmt(b.p99Us)} | ${fmt(c.p50Us)} / ${fmt(c.p99Us)} | ${Math.round(b.opsPerSec)} → ${Math.round(c.opsPerSec)} | ${(c.opsPerSec / b.opsPerSec).toFixed(2)}× | ${fmt(b.heapUsedMb)} → ${fmt(c.heapUsedMb)} |\n`
  }
}
if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify({ node: process.version, raw, summary }, null, 1))
process.stdout.write(md)
