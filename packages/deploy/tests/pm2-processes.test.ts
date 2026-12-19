import { describe, expect, it } from 'vitest'
import { apachePreflight, renderVhost } from '../src/apache.js'
import { apache, DeployConfigError, pm2, validateConfig, type DeployConfig } from '../src/config.js'
import { rollback, run } from '../src/pipeline.js'
import { pm2Preflight, pm2Release } from '../src/pm2.js'
import { OLD, server } from './acme-server.js'
import { acmeConfig, context, DIR, FakeHost, jlist, ok, ss } from './fake-host.js'

// BK-019 / BK-021 (SmartLand): an API and a Next frontend, two pm2 processes
// of one checkout; the Apache vhost proxies to both.
const WEB = { name: 'web', script: 'start:web', port: 3100 } as const
const withWeb = (overrides: Partial<DeployConfig> = {}) =>
  acmeConfig({ runtime: pm2({ script: 'start', avoid: [3000, 3001], processes: [WEB] }), backup: { beforeMigrate: false }, ...overrides })

describe('pm2({ processes }) — config (BK-019)', () => {
  const problems = (processes: unknown[], extra: Record<string, unknown> = {}) => {
    try {
      validateConfig(acmeConfig({ runtime: { ...pm2({ port: 3002 }), ...extra, processes } as never }))
      return []
    } catch (error) {
      return (error as DeployConfigError).problems
    }
  }

  it('accepts a valid list', () => {
    expect(problems([WEB, { name: 'admin', script: 'start:admin', port: 3101, health: false }])).toEqual([])
  })

  it('refuses bad names, duplicates, ports and health paths', () => {
    expect(problems([{ ...WEB, name: 'Web' }]).join()).toMatch(/lowercase/)
    expect(problems([{ ...WEB, name: 'api' }]).join()).toMatch(/acme-api is already the main process/)
    expect(problems([WEB, { ...WEB, port: 3101 }]).join()).toMatch(/each name once/)
    expect(problems([{ ...WEB, port: 3002 }]).join()).toMatch(/already another process's/)
    expect(problems([{ ...WEB, port: 'auto' }]).join()).toMatch(/port is a port number/)
    expect(problems([{ ...WEB, script: '' }]).join()).toMatch(/script names/)
    expect(problems([{ ...WEB, health: 'ready' }]).join()).toMatch(/health is a path/)
    expect(problems([WEB], { zeroDowntime: true }).join()).toMatch(/processes with zeroDowntime is not supported yet/)
  })
})

describe('pm2({ processes }) — release, health, rollback (BK-019)', () => {
  it('a release restarts every process, each with its own PORT, and saves once', async () => {
    const host = new FakeHost()
      .on(({ command, args }) => (command === 'pm2' && args[0] === 'jlist' ? ok(jlist({ name: 'acme-api', cwd: DIR }, { name: 'acme-web', cwd: DIR })) : undefined))
      .on(({ command }) => (command === 'pm2' ? ok() : undefined))
    const said = await pm2Release(context(host, withWeb()), new Map([['PORT', '3002'], ['NODE_ENV', 'production']]))
    expect(host.commands('pm2').filter((c) => c !== 'pm2 jlist')).toEqual(['pm2 restart acme-api --update-env', 'pm2 restart acme-web --update-env', 'pm2 save'])
    const ports = host.calls.filter((c) => c.args[0] === 'restart').map((c) => c.options.env?.['PORT'])
    expect(ports).toEqual(['3002', '3100'])
    expect(said).toMatch(/acme-web restarted \(pnpm run start:web, port 3100\)/)
  })

  it('a process started for another script is re-created, not restarted (BK-022)', async () => {
    const host = new FakeHost()
      .on(({ command, args }) =>
        command === 'pm2' && args[0] === 'jlist'
          ? ok(jlist({ name: 'acme-api', cwd: DIR, args: ['run', 'start:old'] }, { name: 'acme-web', cwd: DIR, args: 'run start:web' }))
          : undefined,
      )
      .on(({ command }) => (command === 'pm2' ? ok() : undefined))
    const said = await pm2Release(context(host, withWeb()), new Map([['PORT', '3002']]))
    expect(host.commands('pm2').filter((c) => c !== 'pm2 jlist')).toEqual([
      'pm2 delete acme-api',
      `pm2 start pnpm --name acme-api --cwd ${DIR} -- run start`,
      'pm2 restart acme-web --update-env', // same script (pm2 gave it as one string): restarted
      'pm2 save',
    ])
    expect(host.transcript).toContain('pm2 delete acme-api (it ran `run start:old`, not `run start`)')
    expect(said).toMatch(/acme-api re-created in/)
  })

  it('a missing extra process is started from this checkout', async () => {
    const host = new FakeHost()
      .on(({ command, args }) => (command === 'pm2' && args[0] === 'jlist' ? ok(jlist({ name: 'acme-api', cwd: DIR })) : undefined))
      .on(({ command }) => (command === 'pm2' ? ok() : undefined))
    await pm2Release(context(host, withWeb()), new Map([['PORT', '3002']]))
    expect(host.commands('pm2')).toContain(`pm2 start pnpm --name acme-web --cwd ${DIR} -- run start:web`)
  })

  it('a run fails (and rolls back) when an extra process does not answer, and a rollback restarts it too', async () => {
    let webUp = true
    const { host, head } = server()
    const base = host.http
    host.http = (url, h, s) => (url.startsWith('http://127.0.0.1:3100/') ? (webUp ? { status: 200 } : { error: 'ECONNREFUSED' }) : base(url, h, s))
    const ctx = context(host, withWeb())
    expect(await run(ctx)).toBe(0)
    expect(host.transcript).toContain('acme-web answers on 3100/')

    webUp = false
    host.calls.length = 0
    expect(await rollback(ctx, OLD)).toBe(1)
    expect(head()).toBe(OLD)
    // The fake pm2 lists acme-api only, so the rollback starts acme-web again from the checkout.
    expect(host.commands('pm2')).toContain(`pm2 start pnpm --name acme-web --cwd ${DIR} -- run start:web`)
    expect(host.transcript).toMatch(/acme-web does not answer on http:\/\/127\.0\.0\.1:3100\//)
  })

  it('health: false skips the check; a custom path is asked for', async () => {
    const asked: string[] = []
    const { host } = server()
    const base = host.http
    host.http = (url, h, s) => { asked.push(url); return base(url, h, s) }
    const ctx = context(host, withWeb({ runtime: pm2({ avoid: [3000, 3001], processes: [{ ...WEB, health: '/ready' }, { name: 'admin', script: 'start:admin', port: 3101, health: false }] }) }))
    expect(await run(ctx)).toBe(0)
    expect(asked).toContain('http://127.0.0.1:3100/ready')
    expect(asked.some((u) => u.includes(':3101'))).toBe(false)
  })
})

describe('C1 with several processes (BK-019, BK-021)', () => {
  it('pm2 preflight: an extra port taken by a foreign process is an error; held by our own process it is not', async () => {
    const listening = (pid: number, cwd: string) => {
      const host = new FakeHost()
        .on(({ command, args }) => (command === 'pm2' && args[0] === 'jlist' ? ok(jlist({ name: 'acme-api', cwd: DIR }, { name: 'acme-web', cwd: DIR })) : undefined))
        .on(({ command }) => (command === 'ss' ? ok(ss([3100, pid])) : undefined))
      host.files.set(`/proc/${pid}/cwd`, { kind: 'symlink', target: cwd })
      return host
    }
    const foreign = await pm2Preflight(context(listening(77, '/srv/other'), withWeb()), 3002)
    expect(foreign).toEqual([expect.objectContaining({ id: 'C1', message: expect.stringMatching(/port 3100 \(runtime.processes "web"\).*not acme-web/) })])
    expect(await pm2Preflight(context(listening(78, DIR), withWeb()), 3002)).toEqual([])
  })

  it('apache({ managed: false }): a vhost may proxy to any process of the app, and nothing else', async () => {
    const config = withWeb({ proxy: apache({ managed: false, vhosts: ['acme.conf'] }) })
    const host = new FakeHost()
    // The fake host does not follow links on read: the enabled vhost is a copy
    // here (C2), and this test reads only C1.
    const serve = (text: string) => {
      host.put('/etc/apache2/sites-available/acme.conf', text)
      host.put('/etc/apache2/sites-enabled/acme.conf', text)
    }
    const c1 = async () => (await apachePreflight(context(host, config), 3002)).filter((f) => f.id === 'C1')
    const vhost = `${renderVhost(context(host), 3002)}\n  ProxyPass /app/ http://127.0.0.1:3100/\n`
    serve(vhost)
    expect(await c1()).toEqual([])
    serve(`${vhost}  ProxyPass /x/ http://127.0.0.1:3999/\n`)
    expect(await c1()).toEqual([expect.objectContaining({ message: expect.stringMatching(/proxies to 127\.0\.0\.1:3999, but the app is reached on 3002 \(the app\), 3100 \("web"\)/) })])
  })
})
