/**
 * Phase 2 (RFC 0006 §13): the compose runtime, hooks, unmanaged Apache, an
 * env file outside the checkout with a mirror, migrations by command — on a
 * server shaped like Globex's.
 */
import { describe, expect, it } from 'vitest'
import { apachePreflight, proxiedPorts } from '../src/apache.js'
import { composeBuild, composeEnv, composeHealthy, composePreflight, composeRelease, pruneImages } from '../src/compose.js'
import { apache, compose, DeployConfigError, validateConfig, type ComposeRuntime, type DeployConfig } from '../src/config.js'
import type { DeployContext } from '../src/context.js'
import { plan, preflight, run } from '../src/pipeline.js'
import { readReleases } from '../src/state.js'
import { FakeHost, fail, ok } from './fake-host.js'

const DIR = '/srv/globex'
const API_ENV = '/etc/globex/api.env'
const WORKER_ENV = '/etc/globex/worker.env'
const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)
const ENV = [
  'NODE_ENV=production',
  'GLOBEX_PORT=3000',
  'GLOBEX_OWNER_DATABASE_URL=postgresql://globex_owner:ownerpw@globex-postgres:5432/globex',
  'GLOBEX_DATABASE_URL=postgresql://globex_app:apppw@globex-postgres:5432/globex',
  'GLOBEX_APP_SECRET=s3cr3t',
].join('\n') + '\n'

function globex(extra: Partial<DeployConfig> = {}): DeployConfig {
  return {
    app: 'globex',
    domain: 'globex.example.com',
    tenants: 'subdomain',
    branch: 'main',
    env: { file: API_ENV, mirror: [WORKER_ENV], fixed: { NODE_ENV: 'production' } },
    infra: { kind: 'external' },
    build: { web: 'web' },
    migrate: {
      command: ['./node_modules/.bin/tsx', 'scripts/db.ts', 'deploy'],
      env: (v) => ({
        GLOBEX_OWNER_DATABASE_URL: (v.get('GLOBEX_OWNER_DATABASE_URL') ?? '').replace('@globex-postgres:', '@127.0.0.1:'),
        GLOBEX_DATABASE_URL: (v.get('GLOBEX_DATABASE_URL') ?? '').replace('@globex-postgres:', '@127.0.0.1:'),
      }),
    },
    backup: { urlKey: 'GLOBEX_OWNER_DATABASE_URL' },
    hooks: { infra: [['bash', 'scripts/deploy/infra.sh']], verify: [['bash', 'scripts/deploy/verify.sh']] },
    runtime: compose({
      file: 'docker/compose.prod.yml',
      images: [
        { tag: 'globex', dockerfile: 'docker/app/Dockerfile', env: 'GLOBEX_IMAGE' },
        { tag: 'globex-ingest', dockerfile: 'docker/ingest/Dockerfile', env: 'GLOBEX_INGEST_IMAGE' },
        { tag: 'globex-clamd', dockerfile: 'docker/clamav/Dockerfile', context: 'docker/clamav', env: 'GLOBEX_CLAMD_IMAGE' },
      ],
      upstream: { service: 'api', port: 3001 },
      env: { GLOBEX_API_HOST_PORT: '3001' },
      keepImages: 2,
    }),
    proxy: apache({ managed: false, vhosts: ['globex-app.conf', 'globex-share.conf'] }),
    health: { path: '/readyz', timeoutSeconds: 30 },
    ...extra,
  }
}

const ctxOf = (host: FakeHost, config: DeployConfig = globex()): DeployContext =>
  ({ config, dir: DIR, host, pm: 'pnpm', envPath: API_ENV, stateDir: `${DIR}/.basalt` })

const VHOST = 'ProxyPass        "/api/" "http://127.0.0.1:3001/" flushpackets=on\nProxyPassReverse "/api/" "http://127.0.0.1:3001/"\n'

interface Server {
  host: FakeHost
  head: () => string
  images: Set<string>
  up: () => string | undefined
}

/** A Globex-shaped server: images by tag, one compose project, git with two commits. */
function server(options: {
  healthyAt?: (sha: string) => boolean
  restarting?: string
  verifyFails?: (sha: string) => boolean
  infraFails?: boolean
  images?: string[]
} = {}): Server {
  let head = OLD
  let upSha: string | undefined = 'aaaaaaa'  // what compose runs: the 7-char image tag
  const images = new Set(options.images ?? ['globex:aaaaaaa', 'globex-ingest:aaaaaaa', 'globex-clamd:aaaaaaa'])
  const host = new FakeHost().put(API_ENV, ENV, 0o600).put(WORKER_ENV, ENV, 0o600)
  host.put(`${DIR}/package.json`, '{}').put(`${DIR}/docker/compose.prod.yml`, 'services: {}\n')
  for (const v of ['globex-app.conf', 'globex-share.conf']) {
    host.put(`/etc/apache2/sites-available/${v}`, VHOST)
    host.files.set(`/etc/apache2/sites-enabled/${v}`, { kind: 'symlink', target: `../sites-available/${v}` })
  }
  host.certificates.set('*', { names: ['globex.example.com', '*.globex.example.com'], validTo: new Date('2027-01-01'), trusted: true })
  host.http = (url) => (url.startsWith('https://') ? { status: 200 } : (options.healthyAt ?? (() => true))(upSha ?? '') ? { status: 200 } : { error: 'ECONNREFUSED' })
  host
    .on(({ command, args }) => {
      if (command !== 'git') return undefined
      const [verb, ...rest] = args
      if (verb === 'status' || verb === 'ls-remote') return ok(verb === 'ls-remote' ? 'x' : '')
      if (verb === 'rev-parse') return ok(rest[0] === '--abbrev-ref' ? 'main\n' : `${head}\n`)
      if (verb === 'merge') { head = NEW; return ok() }
      if (verb === 'reset') { head = rest[1] as string; return ok() }
      return ok()
    })
    .on(({ command, args, options: o }) => {
      if (command !== 'docker') return undefined
      if (args[0] === 'image' && args[1] === 'inspect') return images.has(args[2] as string) ? ok('[]') : fail('No such image')
      if (args[0] === 'image' && args[1] === 'ls') return ok([...images].filter((i) => i.startsWith(`${args[2]}:`)).map((i) => i.split(':')[1]).join('\n'))
      if (args[0] === 'image' && args[1] === 'rm') { images.delete(args[2] as string); return ok() }
      if (args[0] === 'build') { images.add(args[args.indexOf('-t') + 1] as string); return ok() }
      if (args[0] === 'compose') {
        if (args.includes('config')) return ok()
        if (args.includes('up')) { upSha = (o.env?.['GLOBEX_IMAGE'] ?? '').split(':')[1]; return ok() }
        if (args.includes('ps')) {
          if (!upSha) return ok('')
          const rows = [
            { Service: 'api', State: 'running', Health: (options.healthyAt ?? (() => true))(upSha) ? 'healthy' : 'unhealthy', Publishers: [{ PublishedPort: 3001 }] },
            { Service: 'worker', State: 'running', Health: '', Publishers: [] },
            { Service: 'ingest-worker', State: options.restarting === upSha ? 'restarting' : 'running', Health: '', Publishers: [] },
          ]
          return ok(rows.map((r) => JSON.stringify(r)).join('\n'))
        }
      }
      return undefined
    })
    .on(({ command, args }) => {
      if (command !== 'bash') return undefined
      if (args[0] === 'scripts/deploy/infra.sh') return options.infraFails ? fail('roles', 1) : ok()
      if (args[0] === 'scripts/deploy/verify.sh') return (options.verifyFails ?? (() => false))(upSha ?? '') ? fail('ingest-worker: EAI_AGAIN', 1) : ok()
      return undefined
    })
    .on(({ command }) => (command === 'ss' ? ok('LISTEN 0 4096 127.0.0.1:3001 0.0.0.0:*') : undefined))
    .on(({ command }) => (command === 'node' ? ok('v24.17.0') : undefined))
    .on(({ command }) => (command === 'pnpm' ? ok('10.0.0') : undefined))
    .on(({ command }) => (command === './node_modules/.bin/tsx' ? ok() : undefined))
    .on(({ command }) => (command === 'pg_dump' ? ok('PGDMP') : undefined))
    .on(({ command }) => (command === process.execPath ? ok('\n@@basalt-deploy@@{"ok":true,"trueKeys":[]}\n') : undefined))
  return { host, head: () => head, images, up: () => upSha }
}

describe('config', () => {
  it('C4: image tags the app does not own are refused (retention would prune them)', () => {
    const bad = globex()
    if (bad.runtime.kind === 'compose') bad.runtime.images[0] = { tag: 'postgres', dockerfile: 'x', env: 'X_IMAGE' }
    expect(() => validateConfig(bad)).toThrow(/"postgres" must be "globex" or start with "globex-"/)
  })

  it('unmanaged Apache needs the vhosts it checks; hooks are commands', () => {
    expect(() => validateConfig(globex({ proxy: apache({ managed: false }) }))).toThrow(DeployConfigError)
    expect(() => validateConfig(globex({ hooks: { infra: [[]] } }))).toThrow(/non-empty array of strings/)
    expect(() => validateConfig(globex())).not.toThrow()
  })
})

describe('the compose runtime', () => {
  it('compose sees each image as <tag>:<7-char sha>, plus runtime.env', () => {
    expect(composeEnv(ctxOf(new FakeHost()), NEW)).toEqual({
      GLOBEX_API_HOST_PORT: '3001',
      GLOBEX_IMAGE: 'globex:bbbbbbb',
      GLOBEX_INGEST_IMAGE: 'globex-ingest:bbbbbbb',
      GLOBEX_CLAMD_IMAGE: 'globex-clamd:bbbbbbb',
    })
  })

  it('builds only what is missing for the commit', async () => {
    const { host, images } = server({ images: ['globex:bbbbbbb'] })
    await composeBuild(ctxOf(host), NEW)
    expect(host.commands('docker').filter((c) => c.includes(' build '))).toEqual([
      `docker build -f ${DIR}/docker/ingest/Dockerfile -t globex-ingest:bbbbbbb ${DIR}`,
      `docker build -f ${DIR}/docker/clamav/Dockerfile -t globex-clamd:bbbbbbb ${DIR}/docker/clamav`,
    ])
    expect(images.has('globex-clamd:bbbbbbb')).toBe(true)
  })

  it('never starts a commit whose images are missing', async () => {
    const { host } = server({ images: [] })
    await expect(composeRelease(ctxOf(host), NEW)).rejects.toThrow('the image globex:bbbbbbb does not exist')
  })

  it('health: the upstream healthy, and nothing restarting (the ingest worker once crash-looped unnoticed)', async () => {
    const restarting = server({ restarting: 'aaaaaaa' })
    expect(await composeHealthy(ctxOf(restarting.host), OLD)).toEqual({ ok: false, why: 'restarting: ingest-worker' })
    const sick = server({ healthyAt: () => false })
    expect(await composeHealthy(ctxOf(sick.host), OLD)).toEqual({ ok: false, why: 'api: unhealthy after 30s' })
    expect(await composeHealthy(ctxOf(server().host), OLD)).toEqual({ ok: true })
  })

  it('C1: docker-proxy holds the port — ours when our upstream service publishes it, foreign otherwise', async () => {
    const { host } = server()
    expect((await composePreflight(ctxOf(host), OLD)).filter((f) => f.id === 'C1')).toEqual([])
    const other = globex()
    if (other.runtime.kind === 'compose') other.runtime.upstream = { service: 'api', port: 3001 }
    const foreign = server()
    foreign.host.handlers.unshift(({ command, args }) => (command === 'docker' && args.includes('ps') ? ok('') : undefined))
    expect((await composePreflight(ctxOf(foreign.host, other), OLD)).find((f) => f.id === 'C1')?.level).toBe('error')
  })

  it('retention removes only old <sha> tags of the configured images', async () => {
    const { host, images } = server({ images: ['globex:aaaaaaa', 'globex:1111111', 'globex:latest', 'globex-ingest:1111111', 'globex-clamd:aaaaaaa'] })
    const removed = await pruneImages(ctxOf(host), [OLD])
    expect(removed.sort()).toEqual(['globex-ingest:1111111', 'globex:1111111'])
    expect([...images].sort()).toEqual(['globex-clamd:aaaaaaa', 'globex:aaaaaaa', 'globex:latest'])
  })
})

describe('a Globex deploy', () => {
  it('runs every step: hooks, images, migration by command with host URLs, compose up, verify, retention', async () => {
    const { host, head, images, up } = server()
    const ctx = ctxOf(host)
    expect(await run(ctx, { skip: ['tls'] })).toBe(0)
    expect(head()).toBe(NEW)
    expect(up()).toBe('bbbbbbb')
    expect(host.printed.filter((l) => l.startsWith('STEP')).map((l) => l.slice(5))).toEqual(
      ['preflight', 'fetch', 'env', 'infra', 'build', 'validate', 'backup', 'migrate', 'release', 'health', 'verify', 'record'],
    )
    const migrate = host.calls.find((c) => c.command === './node_modules/.bin/tsx')
    expect(migrate?.args).toEqual(['scripts/db.ts', 'deploy'])
    expect(migrate?.options.env).toMatchObject({ GLOBEX_OWNER_DATABASE_URL: 'postgresql://globex_owner:ownerpw@127.0.0.1:5432/globex' })
    // The dump reaches the database the same way, without the password on its command line.
    const dump = host.calls.find((c) => c.command === 'pg_dump')
    expect(dump?.args[1]).toBe('postgresql://globex_owner@127.0.0.1:5432/globex')
    // No prisma migrate deploy unasked for an app with its own command.
    expect(host.commands('pnpm').some((c) => c.includes('migrate'))).toBe(false)
    const hooks = host.calls.filter((c) => c.command === 'bash')
    expect(hooks.map((c) => c.args[0])).toEqual(['scripts/deploy/infra.sh', 'scripts/deploy/verify.sh'])
    expect(hooks[1]?.options.env).toMatchObject({ DEPLOY_SHA: NEW, DEPLOY_APP: 'globex', GLOBEX_IMAGE: 'globex:bbbbbbb' })
    // Under compose the .env gets no PORT: the container's port is the compose file's.
    expect(host.file(API_ENV)).not.toMatch(/^PORT=/m)
    expect(host.file(WORKER_ENV)).toBe(host.file(API_ENV))
    expect(images.has('globex:bbbbbbb')).toBe(true)
    expect((await readReleases(ctx))[0]).toMatchObject({ sha: NEW, status: 'ok' })
  })

  it('a failed verify hook is a failed release: back to the previous images, no rebuild', async () => {
    const { host, head, up } = server({ verifyFails: (sha) => sha === 'bbbbbbb' })
    const ctx = ctxOf(host)
    expect(await run(ctx, { skip: ['tls'] })).toBe(1)
    expect(head()).toBe(OLD)
    expect(up()).toBe('aaaaaaa')
    expect(host.commands('docker').filter((c) => c.includes(' build ') && c.includes(':aaaaaaa'))).toEqual([])
    expect((await readReleases(ctx))[0]).toMatchObject({ status: 'rolled-back', note: expect.stringContaining('verify hook') })
  })

  it('an unhealthy upstream is rolled back too', async () => {
    const { host, up } = server({ healthyAt: (sha) => sha !== 'bbbbbbb' })
    expect(await run(ctxOf(host), { skip: ['tls'] })).toBe(1)
    expect(up()).toBe('aaaaaaa')
    expect(host.transcript).toContain('api: unhealthy')
  })

  it('a failed infra hook stops before anything is built, and puts the code back', async () => {
    const { host, head } = server({ infraFails: true })
    await expect(run(ctxOf(host), { skip: ['tls'] })).rejects.toThrow(/infra hook `bash scripts\/deploy\/infra.sh` failed/)
    expect(head()).toBe(OLD)
    expect(host.commands('docker').some((c) => c.includes(' build '))).toBe(false)
  })

  it('plan says the images, the hooks, the migration command and the release', async () => {
    const { host } = server()
    await plan(ctxOf(host), { skip: ['tls'] })
    for (const line of [
      'docker build globex, globex-ingest, globex-clamd',
      'infra hook: bash scripts/deploy/infra.sh',
      'migrate: ./node_modules/.bin/tsx scripts/db.ts deploy',
      'release: docker compose -p globex up -d',
      'verify hook: bash scripts/deploy/verify.sh',
    ]) expect(host.transcript).toContain(line)
  })
})

describe('the env file outside the checkout', () => {
  it('C10: a mirror that differs is an error, before anything runs', async () => {
    const { host } = server()
    host.put(WORKER_ENV, `${ENV}GLOBEX_EXTRA=1\n`, 0o600)
    const { findings } = await preflight(ctxOf(host), { skip: ['tls'] })
    expect(findings.find((f) => f.id === 'C10')?.message).toBe(`${WORKER_ENV} (env.mirror) differs from ${API_ENV}`)
  })
})

describe('Apache, checked but not owned', () => {
  it('reads the quoted ProxyPass form Globex writes', () => {
    expect(proxiedPorts(VHOST)).toEqual([3001])
  })

  it('C2 on a copy, C1 on the wrong port, silent when both are right', async () => {
    const { host } = server()
    const ctx = ctxOf(host)
    expect(await apachePreflight(ctx, 3001)).toEqual([])
    host.put('/etc/apache2/sites-enabled/globex-app.conf', VHOST.replaceAll('3001', '3000'))
    const findings = await apachePreflight(ctx, 3001)
    expect(findings.map((f) => f.id).sort()).toEqual(['C1', 'C2'])
    expect(findings.find((f) => f.id === 'C2')?.message).toMatch(/DIFFERS/)
  })
})

describe('backup inside a container (0.2.1)', () => {
  const withPostgres = (state: 'running' | 'stopped' | 'missing' = 'running') => {
    const s = server()
    s.host.on(({ command, args }) => {
      if (command !== 'docker') return undefined
      if (args[0] === 'inspect') return state === 'missing' ? fail('No such object') : ok(state === 'running' ? 'true\n' : 'false\n')
      if (args[0] === 'exec' && args.includes('pg_dump')) return ok('PGDMP')
      return undefined
    })
    return s
  }
  const config = (extra: Partial<DeployConfig['backup']> = {}) =>
    globex({ backup: { urlKey: 'GLOBEX_OWNER_DATABASE_URL', container: 'globex-postgres', beforeMigrate: true, ...extra } })

  it('dumps with docker exec, the password in the environment only, before the migration', async () => {
    const { host } = withPostgres()
    const ctx = ctxOf(host, config())
    expect(await run(ctx, { skip: ['tls'] })).toBe(0)
    const dump = host.calls.find((c) => c.command === 'docker' && c.args[0] === 'exec')
    expect(dump?.args).toEqual(['exec', '-e', 'PGPASSWORD', 'globex-postgres', 'pg_dump', '-U', 'globex_owner', '-d', 'globex', '--format=custom', '--no-owner', '--no-acl'])
    expect(dump?.options.env).toEqual({ PGPASSWORD: 'ownerpw' })
    expect(host.calls.some((c) => c.command === 'pg_dump')).toBe(false)
    expect(host.calls.indexOf(dump!)).toBeLessThan(host.calls.findIndex((c) => c.command === './node_modules/.bin/tsx'))
    const record = (await readReleases(ctx))[0]
    expect(record?.backup).toMatch(/^\/srv\/globex\/\.basalt\/backups\/.+-bbbbbbb\.dump$/)
    expect(host.mode(record!.backup!)).toBe(0o600)
  })

  it('the restore line names the container, the user and the database', async () => {
    const { restoreCommand } = await import('../src/backup.js')
    const values = new Map([['GLOBEX_OWNER_DATABASE_URL', 'postgresql://globex_owner:pw@globex-postgres:5432/globex?schema=public']])
    expect(restoreCommand(ctxOf(new FakeHost(), config()), { services: [], env: [], findings: [], secrets: {} }, '/b.dump', values))
      .toBe('docker exec -i globex-postgres pg_restore --clean --if-exists --no-owner -U globex_owner -d globex < /b.dump')
  })

  it('a stopped or missing container is found in the preflight, not after the build', async () => {
    for (const state of ['stopped', 'missing'] as const) {
      const { host } = withPostgres(state)
      const checked = await preflight(ctxOf(host, config()), { skip: ['tls'] })
      expect(checked.findings.find((f) => f.id === 'backup')?.message).toMatch(state === 'stopped' ? /is not running/ : /does not exist/)
    }
    // --skip=backup, or the backup off: not looked at.
    const { host } = withPostgres('missing')
    expect((await preflight(ctxOf(host, config()), { skip: ['tls', 'backup'] })).findings.some((f) => f.id === 'backup')).toBe(false)
    expect((await preflight(ctxOf(host, config({ beforeMigrate: false })), { skip: ['tls'] })).findings.some((f) => f.id === 'backup')).toBe(false)
  })

  it('plan says where the dump runs; a bad container name is refused', async () => {
    const { host } = withPostgres()
    await plan(ctxOf(host, config()), { skip: ['tls'] })
    expect(host.transcript).toContain('backup: pg_dump inside globex-postgres → /srv/globex/.basalt/backups (keep 10)')
    expect(() => validateConfig(config({ container: 'globex postgres; rm' }))).toThrow(DeployConfigError)
  })

  it('a public URL that answers is said, not silent', async () => {
    const { host } = withPostgres()
    expect(await run(ctxOf(host, config()), { skip: ['tls'] })).toBe(0)
    expect(host.printed).toContain('OK https://globex.example.com/api/readyz')
  })
})

describe('zero-downtime (RFC 0012 phase 2)', () => {
  /** The Globex server, plus what compose says of the colours: config, the services, which run. */
  function zero(options: { current?: 'blue' | 'green'; socketVhost?: boolean; unhealthy?: string } = {}) {
    const s = server()
    const { host } = s
    host.files.set('/run/basalt/globex', { kind: 'dir', mode: 0o2770, uid: 1000, gid: 33 })
    if (options.current) host.files.set('/run/basalt/globex/current.sock', { kind: 'symlink', target: `${options.current}.sock` })
    if (options.socketVhost) for (const v of ['globex-app.conf']) host.put(`/etc/apache2/sites-available/${v}`, 'ProxyPass "/api/" "unix:/run/basalt/globex/current.sock|http://localhost/" upgrade=websocket disablereuse=on\n')
    const running = new Set<string>(['api', 'worker', ...(options.current ? [`api-${options.current}`] : [])])
    const ups: string[][] = []
    host.handlers.unshift(({ command, args, options: o }) => {
      if (command !== 'docker' || args[0] !== 'compose') return undefined
      // As compose: a -f that does not exist is refused (the 0.13.1 first-run bug).
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '-f' && !host.files.has(args[i + 1] as string)) return fail(`open ${args[i + 1]}: no such file or directory`, 1)
      }
      if (args.includes('config') && args.includes('json')) return ok(JSON.stringify({ services: { api: { image: o.env?.['GLOBEX_IMAGE'], ports: [{ target: 3001, published: '3001' }], environment: { NODE_ENV: 'production' } } } }))
      if (args.includes('--services')) return ok('api\nworker\ningest-worker\napi-blue\napi-green\n')
      if (args.includes('up')) {
        const named = args.slice(args.indexOf('up') + 1).filter((a) => !a.startsWith('-'))
        ups.push(named)
        for (const n of named) running.add(n)
        return ok()
      }
      if (args.includes('stop')) { running.delete(args.at(-1) as string); return ok() }
      if (args.includes('ps')) {
        return ok([...running].map((name) => JSON.stringify({ Service: name, State: 'running', Health: options.unhealthy === name ? 'unhealthy' : 'healthy', Publishers: name === 'api' ? [{ PublishedPort: 3001 }] : [] })).join('\n'))
      }
      return undefined
    })
    const ctx = ctxOf(host, globex({ runtime: { ...(globex().runtime as ComposeRuntime), zeroDowntime: true, drainSeconds: 0 } }))
    return { ...s, ctx, running, ups }
  }

  it('the override: two colours extend the upstream service, no port, the socket mounted, the preload in NODE_OPTIONS', async () => {
    const { host, ctx } = zero()
    expect(await run(ctx)).toBe(0)
    const override = host.file(`${DIR}/.basalt/compose.zero.yml`) as string
    expect(override).toContain('  api-blue:\n    extends: { file: "/srv/globex/docker/compose.prod.yml", service: "api" }\n    ports: !reset []')
    expect(override).toContain('BASALT_LISTEN_SOCKET: "/run/basalt/globex/blue.sock"')
    expect(override).toContain('BASALT_LISTEN_PORT: "3001"')
    expect(override).toContain('- "/run/basalt/globex:/run/basalt/globex"')
    expect(override).toMatch(/NODE_OPTIONS: "--import=data:text\/javascript,/)
    expect(override).toContain('BASALT_LISTEN_KEEP_PORT: "1"')
    expect(override).toContain('    group_add:\n      - "33"')
  })

  it('the first zero-downtime run: preflight and plan see the app\'s file only, the release writes the override then uses it', async () => {
    const { host, ctx } = zero()
    expect(await plan(ctx)).toBe(0)
    const before = host.calls.filter((c) => c.command === 'docker' && c.args[0] === 'compose')
    expect(before.some((c) => c.args.includes(`${DIR}/.basalt/compose.zero.yml`))).toBe(false)
    expect(await run(ctx)).toBe(0)
    const colourUp = host.calls.find((c) => c.command === 'docker' && c.args.includes('api-blue') && c.args.includes('up'))!
    expect(colourUp.args).toContain(`${DIR}/.basalt/compose.zero.yml`)
  })

  it('the others --no-deps, then the colour recreated; the legacy api keeps its port until the proxy is on the socket', async () => {
    const { host, ctx, ups, running } = zero()
    expect(await run(ctx)).toBe(0)
    expect(ups).toEqual([['worker', 'ingest-worker'], ['api-blue']])
    const colourUp = host.calls.find((c) => c.command === 'docker' && c.args.includes('api-blue') && c.args.includes('up'))!
    expect(colourUp.args).toEqual(expect.arrayContaining(['-f', `${DIR}/.basalt/compose.zero.yml`, '--no-deps', '--force-recreate']))
    expect(running.has('api')).toBe(true)
    expect(host.files.get('/run/basalt/globex/current.sock')).toEqual({ kind: 'symlink', target: 'blue.sock' })
    expect(host.transcript).toContain('the next request reaches api-blue')
    // Unmanaged vhosts: install never writes them — the message names them and the socket line.
    expect(host.transcript).toContain('in globex-app.conf and globex-share.conf, point the API at "unix:/run/basalt/globex/current.sock|http://localhost/"')
  })

  it('the next release: green while blue serves; blue stops; the legacy api stops once the proxy targets the socket', async () => {
    const { host, ctx, running } = zero({ current: 'blue', socketVhost: true })
    expect(await run(ctx)).toBe(0)
    expect(host.files.get('/run/basalt/globex/current.sock')).toEqual({ kind: 'symlink', target: 'green.sock' })
    expect(running.has('api-green')).toBe(true)
    expect(running.has('api-blue')).toBe(false)
    expect(running.has('api')).toBe(false)
  })

  it('an unhealthy colour never serves: the link stays, the colour stops', async () => {
    const { host, ctx, running } = zero({ current: 'blue', socketVhost: true, unhealthy: 'api-green' })
    expect(await run(ctx)).toBe(1)
    expect(host.files.get('/run/basalt/globex/current.sock')).toEqual({ kind: 'symlink', target: 'blue.sock' })
    expect(running.has('api-blue')).toBe(true)
    expect(running.has('api-green')).toBe(false)
    expect((await readReleases(ctx)).at(-1)).toMatchObject({ status: 'rolled-back', note: expect.stringContaining('never served') })
  })

  it('container_name on the upstream service is refused (two colours cannot share it)', async () => {
    const { host, ctx } = zero()
    host.handlers.unshift(({ command, args }) => (command === 'docker' && args.includes('config') && args.includes('json') ? ok(JSON.stringify({ services: { api: { container_name: 'globex-api' } } })) : undefined))
    await expect(run(ctx)).rejects.toMatchObject({ findings: [expect.objectContaining({ id: 'zero-downtime', message: expect.stringContaining('container_name') })] })
    expect(await readReleases(ctx)).toEqual([])
  })
})
