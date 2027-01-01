// MemorySearchDriver benchmark: the frozen original driver against the one in
// dist/, through the public `Search` API. Each measurement runs in its own
// process, the two drivers alternate within each iteration, and every cell
// reports the median of BENCH_ITERATIONS runs (default 5).
//
//   pnpm --filter @basaltkit/search build && node packages/search/bench/run.mjs
//   BENCH_ONLY=query,concurrency node packages/search/bench/run.mjs
//
// Not part of the published package (`files` is `dist` only).
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { fileURLToPath } from 'node:url'

const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 5)
const ONLY = process.env.BENCH_ONLY?.split(',')
const WORKER = fileURLToPath(new URL('./worker.mjs', import.meta.url))
const OUT = process.env.BENCH_OUT

const sizes = [
  [1_000, 2_000],
  [10_000, 400],
  [50_000, 80],
]
const cells = [
  { scenario: 'startup', label: 'startup', params: {} },
  ...sizes.map(([docs]) => ({ scenario: 'build', label: `build ${docs}`, params: { docs } })),
  ...['query', 'filtered', 'authorize', 'mixed'].flatMap((scenario) =>
    sizes.map(([docs, queries]) => ({ scenario, label: `${scenario} ${docs}`, params: { docs, queries } })),
  ),
  ...[1, 16].map((concurrency) => ({ scenario: 'concurrency', label: `concurrency ${concurrency}`, params: { docs: 10_000, queries: 200, concurrency } })),
].filter((c) => !ONLY || ONLY.includes(c.scenario))

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const engines = ['baseline', 'current']
const raw = []
for (const cell of cells) {
  for (let it = 0; it < ITERATIONS; it++) {
    for (const engine of it % 2 ? [...engines].reverse() : engines) {
      const r = spawnSync(process.execPath, ['--expose-gc', WORKER, cell.scenario, engine, JSON.stringify(cell.params)], { encoding: 'utf8', maxBuffer: 2 ** 24 })
      if (r.status !== 0) throw new Error(`${cell.label}/${engine}: ${r.stderr}`)
      const result = JSON.parse(r.stdout.trim().split('\n').at(-1))
      raw.push({ label: cell.label, engine, it, result })
      process.stderr.write(`${cell.label.padEnd(18)} ${engine.padEnd(9)} #${it} ${JSON.stringify(result).slice(0, 100)}\n`)
    }
  }
}

const summary = {}
for (const cell of cells) {
  summary[cell.label] = {}
  for (const engine of engines) {
    const runs = raw.filter((x) => x.label === cell.label && x.engine === engine).map((x) => x.result)
    const m = {}
    for (const k of Object.keys(runs[0])) m[k] = median(runs.map((x) => x[k]))
    summary[cell.label][engine] = m
  }
}

const fmt = (n) => (n === undefined ? '—' : Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(n >= 10 ? 1 : 3))
let md = `node ${process.version} · ${cpus()[0].model} × ${cpus().length} · ${ITERATIONS} iterations, median\n\n`
md += '| cell | metric | baseline | current | change |\n|---|---|---:|---:|---:|\n'
for (const [label, rows] of Object.entries(summary)) {
  for (const k of Object.keys(rows.current)) {
    if (k === 'checksum' || k === 'writes') continue
    const b = rows.baseline[k]
    const c = rows.current[k]
    const change = b ? (k === 'qps' || k === 'heartbeatsPerSec' ? `${(c / b).toFixed(2)}×` : `${(((c - b) / b) * 100).toFixed(0)}%`) : ''
    md += `| ${label} | ${k} | ${fmt(b)} | ${fmt(c)} | ${change} |\n`
  }
  if (rows.baseline.checksum !== undefined && rows.baseline.checksum !== rows.current.checksum) {
    md += `| ${label} | **CHECKSUM MISMATCH** | ${rows.baseline.checksum} | ${rows.current.checksum} | |\n`
  }
}
if (OUT) writeFileSync(OUT, JSON.stringify({ node: process.version, raw, summary }, null, 1))
process.stdout.write(md)
