// Gate.can request-memo benchmark: the same Gate with `requestMemo: false`
// (the pre-memo read path: every check reads the store) against the default.
// Each request = the route guard's check + N checks in the handler, in an HTTP
// request context (as the pipeline builds it). The store is MemoryAccessStore
// with an artificial delay per read, to stand in for a database round trip.
//
//   pnpm --filter @basaltkit/permissions build && node packages/permissions/bench/run.mjs
//
// Not part of the published package (`files` is `dist` only).
import { performance } from 'node:perf_hooks'
import { loadavg } from 'node:os'
import { runWithContext } from '@basaltkit/core'
import { Gate, GLOBAL_SCOPE, MemoryAccessStore } from '../dist/index.js'

const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 5)
const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 400)

class DelayedStore extends MemoryAccessStore {
  constructor(delay) {
    super()
    this.delay = delay
    this.reads = 0
  }
  wait() {
    this.reads++
    return this.delay === 'memory' ? new Promise((r) => setImmediate(r)) : new Promise((r) => setTimeout(r, this.delay))
  }
  async getUserPermissions(...a) { await this.wait(); return super.getUserPermissions(...a) }
  async getUserRoles(...a) { await this.wait(); return super.getUserRoles(...a) }
  async getRolePermissions(...a) { await this.wait(); return super.getRolePermissions(...a) }
}

async function setup(delay, roles, users) {
  const store = new DelayedStore(delay)
  const d = store.delay
  store.delay = 'memory'
  for (let r = 0; r < roles; r++) await store.grantToRole(`role${r}`, [`res${r}:read`, `res${r}:update`], 'tenant-1')
  for (let u = 0; u < users; u++) for (let r = 0; r < roles; r++) await store.assignRole(`user${u}`, `role${r}`, 'tenant-1')
  store.delay = d
  store.reads = 0
  return store
}

function request(gate, user, checks) {
  const context = { requestId: 'bench', tenant: { id: 'tenant-1' }, user: { id: user } }
  Object.defineProperty(context, 'onDispose', { value: () => {}, enumerable: false })
  return runWithContext(context, async () => {
    let ok = 0
    for (let i = 0; i < checks + 1; i++) if (await gate.can({ id: user }, `res${i % 3}:read`)) ok++
    return ok
  })
}

async function measure({ memo, delay, roles, checks, concurrency }) {
  const store = await setup(delay, roles, 200)
  const gate = new Gate({ store, requestMemo: memo })
  for (let i = 0; i < 20; i++) await request(gate, `user${i}`, checks) // warm-up
  store.reads = 0
  const lat = []
  let next = 0
  const t0 = performance.now()
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < REQUESTS) {
        const i = next++
        const s = performance.now()
        await request(gate, `user${i % 200}`, checks)
        lat.push(performance.now() - s)
      }
    }),
  )
  const wall = performance.now() - t0
  lat.sort((a, b) => a - b)
  return { rps: (REQUESTS / wall) * 1000, p50: lat[lat.length >> 1], p99: lat[Math.floor(lat.length * 0.99)], readsPerRequest: store.reads / REQUESTS }
}

const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1]
const cells = []
const only = process.env.BENCH_ONLY // e.g. "1:1:0:50" = delay:roles:checks:concurrency
for (const delay of ['memory', 1]) for (const roles of [1, 3]) for (const checks of [0, 2, 5]) for (const concurrency of [1, 50]) {
  if (!only || only === `${delay}:${roles}:${checks}:${concurrency}`) cells.push({ delay, roles, checks, concurrency })
}

let md = `node ${process.version} · load avg ${loadavg().map((x) => x.toFixed(1)).join(' ')} · ${ITERATIONS} iterations × ${REQUESTS} requests, median\n\n`
md += '| store | roles | checks/request | concurrency | reads/req before → after | req/s before → after | speed-up | p50 ms before → after | p99 ms before → after |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|\n'
for (const cell of cells) {
  const runs = { false: [], true: [] }
  for (let it = 0; it < ITERATIONS; it++) for (const memo of it % 2 ? [true, false] : [false, true]) runs[memo].push(await measure({ ...cell, memo }))
  const m = (memo, k) => median(runs[memo].map((x) => x[k]))
  md += `| ${cell.delay === 'memory' ? 'in-memory' : `${cell.delay} ms/read`} | ${cell.roles} | ${cell.checks + 1} | ${cell.concurrency} | ${m(false, 'readsPerRequest')} → ${m(true, 'readsPerRequest')} | ${Math.round(m(false, 'rps'))} → ${Math.round(m(true, 'rps'))} | ${(m(true, 'rps') / m(false, 'rps')).toFixed(2)}× | ${m(false, 'p50').toFixed(2)} → ${m(true, 'p50').toFixed(2)} | ${m(false, 'p99').toFixed(2)} → ${m(true, 'p99').toFixed(2)} |\n`
  process.stderr.write('.')
}
process.stdout.write(md)
