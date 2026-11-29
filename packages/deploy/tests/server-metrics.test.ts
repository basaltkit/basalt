import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MetricsResult } from '../src/protocol.js'
import { DISK_ERROR, judgeDisk, parseDf, parseDockerSize, parseLoadavg, parseMeminfo } from '../src/server-metrics.js'
import { ok } from './fake-host.js'
import { GOOD_ENV, server } from './acme-server.js'
import { ACME_CONFIG, ofType, runJson } from './json-helpers.js'

let dir: string
const CONFIG = '--config=deploy.config.mjs'
const COMPLETE_ENV = `${GOOD_ENV}SUPPORT_EMAIL=help@example.com\n`

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'basalt-deploy-metrics-'))
  await writeFile(join(dir, 'deploy.config.mjs'), ACME_CONFIG)
})
afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

const GB = 1024 ** 3
/** `df -Pk` of one 48 GB disk, the server where this check was born: 46 GB used, 2.3 GB free. */
const dfOf = (paths: string[], usedPercent: number, availKb: number, sizeKb = 50_331_648) => [
  'Filesystem     1024-blocks      Used Available Capacity Mounted on',
  ...paths.map(() => `/dev/vda1         ${sizeKb} ${sizeKb - availKb} ${availKb}      ${usedPercent}% /`),
].join('\n')

describe('reading the server', () => {
  it('df: one row per mount, the paths that live on it', () => {
    const disks = parseDf(dfOf(['/srv/acme', '/srv/acme/.basalt'], 96, 2_411_724), ['/srv/acme', '/srv/acme/.basalt'])
    expect(disks).toEqual([{ mount: '/', paths: ['/srv/acme', '/srv/acme/.basalt'], sizeBytes: 50_331_648 * 1024, usedBytes: (50_331_648 - 2_411_724) * 1024, availBytes: 2_411_724 * 1024, usedPercent: 96 }])
  })

  it('a mount point with spaces, and two mounts', () => {
    const out = ['Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/a 100 50 50 50% /', '/dev/b 200 20 180 10% /mnt/big disk'].join('\n')
    expect(parseDf(out, ['/srv/x', '/mnt/big disk/docker']).map((d) => [d.mount, d.paths])).toEqual([['/', ['/srv/x']], ['/mnt/big disk', ['/mnt/big disk/docker']]])
  })

  it('meminfo, loadavg and Docker sizes', () => {
    expect(parseMeminfo('MemTotal:       8000000 kB\nMemAvailable:   1000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n')).toEqual({ totalBytes: 8_192_000_000, availableBytes: 1_024_000_000, swapTotalBytes: 0, swapFreeBytes: 0 })
    expect(parseMeminfo(undefined)).toBeUndefined()
    expect(parseLoadavg('0.52 0.71 0.80 2/431 1613885\n')).toEqual([0.52, 0.71, 0.8])
    expect([parseDockerSize('1.49GB'), parseDockerSize('212MB'), parseDockerSize('57.8kB'), parseDockerSize('0B'), parseDockerSize('?')]).toEqual([1_490_000_000, 212_000_000, 57_800, 0, 0])
  })
})

describe('the disk, judged', () => {
  const disk = (usedPercent: number, availBytes: number) => ({ mount: '/', paths: ['/srv/acme'], sizeBytes: 48 * GB, usedBytes: 48 * GB - availBytes, availBytes, usedPercent })

  it('96 % used, 2.3 GB free: an error — the build would fail half-way', () => {
    const [f] = judgeDisk([disk(96, 2.3 * GB)], true)
    expect(f).toMatchObject({ id: 'disk', level: 'error' })
    expect(f!.message).toContain('96% used, 2.3 GB free of 48.0 GB')
    expect(f!.fix).toContain('docker builder prune')
    expect(f!.fix).toContain('--skip=disk')
  })

  it('plenty of percent but too few bytes is an error too; getting full is a warning; room is nothing', () => {
    expect(judgeDisk([{ ...disk(60, DISK_ERROR.freeBytes - 1), sizeBytes: 6 * GB }], false)[0]).toMatchObject({ level: 'error' })
    expect(judgeDisk([disk(91, 4.3 * GB)], false)[0]).toMatchObject({ level: 'warning' })
    expect(judgeDisk([disk(40, 28 * GB)], false)).toEqual([])
  })
})

describe('in the preflight', () => {
  const fullDisk = (host: ReturnType<typeof server>['host']) => {
    host.handlers.unshift(({ command, args }) => (command === 'df' ? ok(dfOf(args.slice(1), 96, 2_411_724)) : undefined))
  }

  it('plan says it and blocks; --skip=disk lets the operator go on knowingly', async () => {
    const { host } = server({ dir, env: COMPLETE_ENV })
    fullDisk(host)
    const blocked = await runJson(['plan', '--json', CONFIG], host, dir)
    expect(ofType(blocked.events, 'finding').filter((f) => f.id === 'disk')).toEqual([expect.objectContaining({ level: 'error' })])
    expect(blocked.code).toBe(1)

    const { host: again } = server({ dir, env: COMPLETE_ENV })
    fullDisk(again)
    const skipped = await runJson(['plan', '--json', '--skip=disk', CONFIG], again, dir)
    expect(ofType(skipped.events, 'finding').filter((f) => f.id === 'disk')).toEqual([])
    expect(again.commands('df')).toEqual([])
  })

  it('a server that cannot say (no df) is not refused', async () => {
    const { host } = server({ dir, env: COMPLETE_ENV })
    const result = await runJson(['plan', '--json', CONFIG], host, dir)
    expect(ofType(result.events, 'finding').filter((f) => f.id === 'disk')).toEqual([])
  })
})

describe('basalt-deploy metrics', () => {
  it('disk, memory, load and the findings, as one result; read-only', async () => {
    const { host } = server({ dir, env: COMPLETE_ENV })
    host.handlers.unshift(({ command, args }) => {
      if (command === 'df') return ok(dfOf(args.slice(1), 96, 2_411_724))
      if (command === 'nproc') return ok('4\n')
      return undefined
    })
    host.put('/proc/meminfo', 'MemTotal:       8000000 kB\nMemAvailable:    400000 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\n')
    host.put('/proc/loadavg', '0.52 7.10 0.80 2/431 99\n')
    host.put('/proc/uptime', '86400.12 1000.00\n')
    const result = await runJson(['metrics', '--json', CONFIG], host, dir)
    expect(result.code).toBe(0)
    const [r] = ofType(result.events, 'result')
    expect(r!.command).toBe('metrics')
    const data = r!.data as MetricsResult
    expect(data.disks).toHaveLength(1)
    expect(data.disks[0]).toMatchObject({ mount: '/', usedPercent: 96 })
    expect(data.memory).toMatchObject({ totalBytes: 8_192_000_000 })
    expect(data.load).toEqual({ one: 0.52, five: 7.1, fifteen: 0.8, cpus: 4 })
    expect(data.uptimeSeconds).toBe(86400)
    expect(data.findings.map((f) => `${f.id}:${f.level}`)).toEqual(['disk:error', 'memory:warning', 'load:warning'])
    expect(data.docker).toBeUndefined()   // acme is pm2, no Docker
    // read-only: no lock taken, nothing written in the state
    expect(ofType(result.events, 'step-start').map((s) => s.id)).not.toContain('lock')
    expect(host.commands('git').filter((c) => /fetch|merge|reset|checkout/.test(c))).toEqual([])
  })
})

describe('Docker, as this app sees it', () => {
  it('its own images by name (and which run); the others only summed', async () => {
    const { FakeHost, context } = await import('./fake-host.js')
    const { dockerUsage } = await import('../src/server-metrics.js')
    const host = new FakeHost()
    host.on(({ command, args }) => {
      if (command !== 'docker') return undefined
      if (args[0] === 'system') return ok([
        '{"Type":"Images","TotalCount":"34","Size":"20.6GB","Reclaimable":"11.39GB (55%)"}',
        '{"Type":"Build Cache","TotalCount":"81","Size":"8.716GB","Reclaimable":"0B"}',
        '{"Type":"Local Volumes","TotalCount":"22","Size":"1.237GB","Reclaimable":"223.9MB (18%)"}',
      ].join('\n'))
      if (args[0] === 'ps') return ok([
        '{"Names":"acme-api-1","Image":"acme:eeb498c","State":"running","Status":"Up 5 weeks"}',
        '{"Names":"other_app","Image":"otherco/app:f1dadb8b","State":"running","Status":"Up 2 weeks"}',
      ].join('\n'))
      if (args[0] === 'images') return ok([
        '{"Repository":"acme","Tag":"eeb498c","Size":"1GB","CreatedSince":"5 weeks ago"}',
        '{"Repository":"acme","Tag":"0a2acf0","Size":"1GB","CreatedSince":"6 weeks ago"}',
        '{"Repository":"acme-ingest","Tag":"eeb498c","Size":"1.59GB","CreatedSince":"5 weeks ago"}',
        '{"Repository":"otherco/app","Tag":"f1dadb8b","Size":"1.48GB","CreatedSince":"2 weeks ago"}',
        '{"Repository":"otherco/app","Tag":"0b77876b","Size":"1.49GB","CreatedSince":"4 weeks ago"}',
      ].join('\n'))
      return undefined
    })
    const docker = await dockerUsage(context(host), ['acme'])
    expect(docker).toMatchObject({ ok: true, images: { sizeBytes: 20_600_000_000, reclaimableBytes: 11_390_000_000, count: 34 }, buildCache: { sizeBytes: 8_716_000_000 } })
    if (!docker?.ok) throw new Error('expected docker')
    expect(docker.appImages).toEqual([
      { ref: 'acme:eeb498c', sizeBytes: 1e9, created: '5 weeks ago', inUse: true },
      { ref: 'acme:0a2acf0', sizeBytes: 1e9, created: '6 weeks ago', inUse: false },
      { ref: 'acme-ingest:eeb498c', sizeBytes: 1_590_000_000, created: '5 weeks ago', inUse: false },
    ])
    expect(docker.otherImages).toEqual({ count: 2, sizeBytes: 2_970_000_000 })
    expect(JSON.stringify(docker.appImages)).not.toContain('otherco')
  })

  it('no Docker: a reason, not a failure', async () => {
    const { FakeHost, context, fail } = await import('./fake-host.js')
    const { dockerUsage } = await import('../src/server-metrics.js')
    const host = new FakeHost().on(({ command }) => (command === 'docker' ? fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock') : undefined))
    expect(await dockerUsage(context(host), ['acme'])).toEqual({ ok: false, reason: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' })
  })
})
