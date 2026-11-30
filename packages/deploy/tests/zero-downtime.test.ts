import { spawn } from 'node:child_process'
import { mkdtemp, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { renderVhost } from '../src/apache.js'
import { DeployConfigError, validateConfig, type Pm2Runtime } from '../src/config.js'
import { install } from '../src/install-plan.js'
import { rollback, run } from '../src/pipeline.js'
import { LISTEN_PRELOAD } from '../src/pm2.js'
import { renderSite } from '../src/caddy.js'
import type { InstallPlan } from '../src/protocol.js'
import { readReleases } from '../src/state.js'
import { currentSocket, proxiedSockets, socketDir } from '../src/zero.js'
import { acmeConfig, context, DIR, FakeHost, jlist, ok } from './fake-host.js'
import { server } from './acme-server.js'

const SOCKETS = socketDir('acme')
const ZERO: Pm2Runtime = { kind: 'pm2', script: 'start', port: 3002, avoid: [], zeroDowntime: true, drainSeconds: 0 }

/** A server where install made /run/basalt/acme, with a pm2 that keeps its process list. */
function zeroServer(options: Parameters<typeof server>[0] & { current?: 'blue' | 'green'; vhost?: 'socket' | 'tcp' } = {}) {
  const { host } = server(options)
  host.mkdir(SOCKETS, 0o2750)
  if (options.current) host.files.set(currentSocket('acme'), { kind: 'symlink', target: `${options.current}.sock` })
  const processes = new Map<string, string>([['acme-api', 'online'], ...(options.current ? [[`acme-api-${options.current}`, 'online'] as [string, string]] : [])])
  const started: Array<{ name: string; env: Record<string, string> }> = []
  host.handlers.unshift(({ command, args, options: o }) => {
    if (command !== 'pm2') return undefined
    const [verb, name] = args
    if (verb === 'jlist') return ok(jlist(...[...processes].map(([n, status]) => ({ name: n, cwd: DIR, status }))))
    if (verb === 'start') {
      const named = args[args.indexOf('--name') + 1] as string
      processes.set(named, 'online')
      started.push({ name: named, env: (o?.env ?? {}) as Record<string, string> })
    }
    if (verb === 'stop' && name) processes.set(name, 'stopped')
    if (verb === 'delete' && name) processes.delete(name)
    return ok()
  })
  if (options.vhost === 'socket') {
    const vhost = host.file('/etc/apache2/sites-available/acme.conf') as string
    host.put('/etc/apache2/sites-available/acme.conf', vhost.replace(/http:\/\/127\.0\.0\.1:3002\//, '"unix:/run/basalt/acme/current.sock|http://localhost/"'))
    host.files.set('/etc/apache2/sites-enabled/acme.conf', { kind: 'symlink', target: '../sites-available/acme.conf' })
  }
  const ctx = context(host, acmeConfig({ backup: { beforeMigrate: false }, runtime: { ...ZERO } }))
  return { host, ctx, processes, started, current: () => host.files.get(currentSocket('acme')) }
}

describe('the config', () => {
  it('needs a proxy, not caddy on-demand TLS; drainSeconds in range', () => {
    expect(() => validateConfig(acmeConfig({ runtime: { ...ZERO }, proxy: { kind: 'none' } }))).toThrow(/needs a proxy/)
    expect(() => validateConfig(acmeConfig({ runtime: { ...ZERO }, proxy: { kind: 'caddy', webRoot: 'web/dist', apiPrefix: '/api', onDemandTls: { ask: '/tls' } } }))).toThrow(/onDemandTls/)
    expect(() => validateConfig(acmeConfig({ runtime: { ...ZERO, drainSeconds: 900 } }))).toThrow(DeployConfigError)
    expect(validateConfig(acmeConfig({ runtime: { ...ZERO } })).runtime).toMatchObject({ zeroDowntime: true })
  })
})

describe('the proxy targets current.sock', () => {
  const ctx = context(new FakeHost(), acmeConfig({ runtime: { ...ZERO } }))
  it('Apache: unix:…|http://localhost/, a new connection per request; Caddy: unix/…', () => {
    const vhost = renderVhost(ctx, 3002, { kind: 'socket', path: currentSocket('acme') })
    expect(vhost).toContain('ProxyPass /api/ "unix:/run/basalt/acme/current.sock|http://localhost/" upgrade=websocket disablereuse=on')
    expect(vhost).toContain('ProxyPassReverse /api/ http://localhost/')
    expect(proxiedSockets(vhost)).toEqual(['/run/basalt/acme/current.sock'])
    const caddyCtx = context(new FakeHost(), acmeConfig({ runtime: { ...ZERO }, proxy: { kind: 'caddy', webRoot: 'web/dist', apiPrefix: '/api' } }))
    const site = renderSite(caddyCtx, 3002, { kind: 'socket', path: currentSocket('acme') })
    expect(site).toContain('reverse_proxy unix//run/basalt/acme/current.sock {')
    expect(proxiedSockets(site)).toEqual(['/run/basalt/acme/current.sock'])
  })
})

describe('a release', () => {
  it('the first: blue on its socket, healthy on that socket, then current.sock; the legacy process keeps the TCP port', async () => {
    const { host, ctx, processes, started, current } = zeroServer()
    const asked: Array<string | undefined> = []
    host.http = (url, _host, socket) => { asked.push(socket); return { status: 200 } }
    expect(await run(ctx)).toBe(0)
    expect(started.map((s) => s.name)).toEqual(['acme-api-blue'])
    expect(started[0]!.env).toMatchObject({ BASALT_LISTEN_SOCKET: '/run/basalt/acme/blue.sock', BASALT_LISTEN_PORT: '3002' })
    expect(started[0]!.env['NODE_OPTIONS']).toContain('--import=data:text/javascript,')
    expect(asked).toContain('/run/basalt/acme/blue.sock')
    expect(current()).toEqual({ kind: 'symlink', target: 'blue.sock' })
    expect(processes.get('acme-api')).toBe('online')
    expect(host.transcript).toContain('the proxy still targets the TCP port')
  })

  it('the next: green starts while blue serves; switched; blue drains and stops; the legacy process goes once the proxy is on the socket', async () => {
    const { host, ctx, processes, current } = zeroServer({ current: 'blue', vhost: 'socket' })
    expect(await run(ctx)).toBe(0)
    expect(current()).toEqual({ kind: 'symlink', target: 'green.sock' })
    expect(processes.get('acme-api-green')).toBe('online')
    expect(processes.get('acme-api-blue')).toBe('stopped')
    expect(processes.has('acme-api')).toBe(false)
    expect(host.transcript).toContain('the next request reaches acme-api-green')
  })

  it('a release that fails its health check never serves: blue keeps the link, green stops, the code goes back', async () => {
    const { host, ctx, processes, current } = zeroServer({ current: 'blue', vhost: 'socket' })
    host.http = (url, _host, socket) => (socket?.includes('green') ? { error: 'ECONNREFUSED' } : { status: 200 })
    expect(await run(ctx)).toBe(1)
    expect(current()).toEqual({ kind: 'symlink', target: 'blue.sock' })
    expect(processes.get('acme-api-blue')).toBe('online')
    expect(processes.get('acme-api-green')).toBe('stopped')
    const last = (await readReleases(ctx)).at(-1)!
    expect(last).toMatchObject({ status: 'rolled-back', note: expect.stringContaining('never served: acme-api-blue kept serving') })
    expect(host.commands('git')).toContain(`git reset --hard ${'a'.repeat(40)}`)
    expect(host.commands('pm2').filter((c) => c.startsWith('pm2 restart'))).toEqual([])
  })

  it('a verify failure after the switch moves the link back first', async () => {
    const { host, ctx, current } = zeroServer({ current: 'green', vhost: 'socket' })
    ctx.config.verify = { http: [{ path: '/ready', expect: 200 }] }
    host.http = (url) => (url.endsWith('/ready') ? { status: 503 } : { status: 200 })
    expect(await run(ctx)).toBe(1)
    expect(current()).toEqual({ kind: 'symlink', target: 'green.sock' })
    expect((await readReleases(ctx)).at(-1)).toMatchObject({ status: 'rolled-back', note: expect.stringContaining('switched back to green') })
  })

  it('no socket directory: the preflight says to run install', async () => {
    const { host, ctx } = zeroServer()
    host.files.delete(SOCKETS)
    await expect(run(ctx)).rejects.toMatchObject({ findings: [expect.objectContaining({ id: 'zero-downtime', message: 'zeroDowntime: /run/basalt/acme does not exist' })] })
  })

  it('rollback: the same cut-over, to the other colour', async () => {
    const { ctx, current, processes } = zeroServer({ current: 'blue', vhost: 'socket' })
    expect(await run(ctx)).toBe(0)
    expect(await rollback(ctx)).toBe(0)
    expect(current()).toEqual({ kind: 'symlink', target: 'blue.sock' })
    expect(processes.get('acme-api-green')).toBe('stopped')
  })
})

describe('install', () => {
  const plan: InstallPlan = { kind: 'basalt-deploy/install-plan', version: 1, app: 'acme', domain: 'acme.example.com', tenants: 'none', dir: DIR, port: 3002, proxy: { kind: 'apache', managed: true, vhost: 'acme.conf', webRoot: 'web/dist', apiPrefix: '/api' }, envFiles: [], docker: false, zeroDowntime: true, tool: '0.13.0' }

  function rootHost() {
    const ROOT = { uid: 0, gid: 0 }
    const host = new FakeHost()
    host.userId = 0
    for (const dir of ['/', '/etc', '/var', '/var/lib', '/srv', '/etc/apache2', '/etc/apache2/sites-available', '/etc/apache2/sites-enabled']) host.dir(dir, 0o755, ROOT)
    host.dir(DIR, 0o755, { uid: 1000, gid: 1000 })
    host.put('/etc/sudoers', 'root ALL=(ALL) ALL\n', 0o440, ROOT)
    host.put('/etc/letsencrypt/live/acme.example.com/fullchain.pem', '', 0o644, ROOT)
    return host
      .on(({ command, args }) => (command === 'id' ? ok(args[0] === '-nG' ? 'deploy\n' : '1000\n') : undefined))
      .on(({ command }) => (['a2enmod', 'apachectl', 'systemctl', 'getent', 'systemd-tmpfiles'].includes(command) ? ok() : undefined))
  }

  it('declares /run/basalt/<app> to tmpfiles (2750, the user, the proxy group) and keeps the port until a release listens', async () => {
    const host = rootHost()
    expect(await install(host, plan, 'deploy')).toBe(0)
    expect(host.file('/etc/apache2/sites-available/acme.conf')).toContain('ProxyPass /api/ http://127.0.0.1:3002/')
    expect(host.file('/etc/tmpfiles.d/basalt-acme.conf')).toContain('d /run/basalt/acme 2750 deploy www-data -')
    expect(host.commands('systemd-tmpfiles')).toEqual(['systemd-tmpfiles --create /etc/tmpfiles.d/basalt-acme.conf'])
    expect(host.transcript).toContain('the proxy keeps the TCP port for now')
  })
})

describe('install, once a release listens on the socket', () => {
  it('writes the vhost with current.sock (RFC 0012 §2, step 2)', async () => {
    const ROOT = { uid: 0, gid: 0 }
    const host = new FakeHost()
    host.userId = 0
    for (const dir of ['/', '/etc', '/var', '/var/lib', '/srv', '/etc/apache2', '/etc/apache2/sites-available', '/etc/apache2/sites-enabled']) host.dir(dir, 0o755, ROOT)
    host.dir(DIR, 0o755, { uid: 1000, gid: 1000 })
    host.put('/etc/letsencrypt/live/acme.example.com/fullchain.pem', '', 0o644, ROOT)
    host.files.set(currentSocket('acme'), { kind: 'symlink', target: 'blue.sock' })
    host.on(({ command, args }) => (command === 'id' ? ok(args[0] === '-nG' ? 'deploy\n' : '1000\n') : undefined))
      .on(({ command }) => (['a2enmod', 'apachectl', 'systemctl', 'getent', 'systemd-tmpfiles'].includes(command) ? ok() : undefined))
    const plan: InstallPlan = { kind: 'basalt-deploy/install-plan', version: 1, app: 'acme', domain: 'acme.example.com', tenants: 'none', dir: DIR, port: 3002, proxy: { kind: 'apache', managed: true, vhost: 'acme.conf', webRoot: 'web/dist', apiPrefix: '/api' }, envFiles: [], docker: false, zeroDowntime: true, tool: '0.13.0' }
    expect(await install(host, plan, 'deploy')).toBe(0)
    expect(host.file('/etc/apache2/sites-available/acme.conf')).toContain('ProxyPass /api/ "unix:/run/basalt/acme/current.sock|http://localhost/" upgrade=websocket disablereuse=on')
  })
})

describe('the preload, for real', () => {
  it('turns listen(PORT) into the colour socket (0666, inside the 2750 directory), and points current.sock at it when missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bz-'))
    const app = join(dir, 'app.mjs')
    await writeFile(app, "import http from 'node:http'\nhttp.createServer((q, r) => r.end('ok ' + q.url)).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'))\n")
    const child = spawn(process.execPath, [app], { env: { PATH: process.env['PATH'] ?? '', PORT: '39113', BASALT_LISTEN_SOCKET: join(dir, 'blue.sock'), BASALT_LISTEN_PORT: '39113', NODE_OPTIONS: LISTEN_PRELOAD }, stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (d: Buffer) => { if (d.toString().includes('listening')) resolve() })
        child.on('exit', (code) => reject(new Error(`exited ${code}`)))
        setTimeout(() => reject(new Error('no listen')), 5000)
      })
      expect((await stat(join(dir, 'blue.sock'))).mode & 0o777).toBe(0o666)
      expect(await readlink(join(dir, 'current.sock'))).toBe('blue.sock')
      const body = await new Promise<string>((resolve, reject) => {
        request({ socketPath: join(dir, 'current.sock'), path: '/health' }, (res) => {
          let text = ''
          res.on('data', (c: Buffer) => { text += c.toString() })
          res.on('end', () => resolve(text))
        }).on('error', reject).end()
      })
      expect(body).toBe('ok /health')
    } finally {
      child.kill()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
