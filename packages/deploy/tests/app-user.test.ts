import { describe, expect, it } from 'vitest'
import { pm2, validateConfig, type DeployConfig } from '../src/config.js'
import { planEnv, readEnv, writeEnv } from '../src/env-step.js'
import { install, parseInstallPlan, PLAN_KIND, type InstallPlan } from '../src/install-plan.js'
import { pm2Exec, pm2Preflight, processEnv, userFindings } from '../src/pm2.js'
import { acmeConfig, context, DIR, fail, FakeHost, jlist, ok, ss, type Call } from './fake-host.js'

/**
 * BK-U25: `pm2({ user })` runs the app as its own system user. The deploy user
 * keeps the checkout and the privileged file; the app user reads the checkout
 * and the `.env`, and nothing else.
 */

const STATE = '/var/lib/basalt/acme'
const PRIVILEGED = `${STATE}/privileged.env`
const ENV = `${DIR}/.env`

const config = (): DeployConfig => {
  const base = acmeConfig()
  return { ...base, env: { ...base.env, ask: {}, privileged: { keys: ['DATABASE_OWNER_URL'] } }, runtime: pm2({ user: 'acme' }) }
}
const installed = (host: FakeHost) => ({ ...context(host, config()), stateDir: STATE })

/** `sudo -n -u acme -- <command…>` answered by `as`, everything else left to later handlers. */
const asApp = (answer: (command: string[]) => number) => ({ command, args }: Call) => {
  if (command !== 'sudo' || args[0] !== '-n' || args[2] !== 'acme' || args[3] !== '--') return undefined
  return answer(args.slice(4)) === 0 ? ok() : fail('denied')
}

/** What the separation should be: everything readable it needs, nothing it must not. */
const separated = (command: string[]) => {
  if (command[0] === 'true') return 0
  if (command[0] === 'test' && command[1] === '-r') return command[2] === PRIVILEGED ? 1 : 0
  if (command[0] === 'test' && command[1] === '-w') return 1
  return 1
}

describe('pm2({ user }) (BK-U25)', () => {
  it('drives the app user\'s pm2 through sudo, with no value of the .env on the command line', async () => {
    const host = new FakeHost().put(ENV, 'APP_SECRET=s3cr3t\n').on(({ command }) => (command === 'sudo' ? ok('[]') : undefined))
    host.env['PATH'] = '/usr/local/bin:/usr/bin'
    host.env['PM2_HOME'] = '/home/deployer/.pm2'
    const ctx = installed(host)
    await pm2Exec(ctx, ['restart', 'acme-api', '--update-env'], { cwd: DIR, env: processEnv(ctx, new Map([['NODE_ENV', 'production'], ['APP_SECRET', 's3cr3t']])), inheritEnv: false })
    const [line] = host.commands('sudo')
    expect(line).toMatch(/^sudo -n -u acme -H -- env NODE_ENV=production BASALT_ENV_FILE=\/srv\/acme\/\.env NODE_OPTIONS=--import=data:text\/javascript,\S+ PATH=\/usr\/local\/bin:\/usr\/bin pm2 restart acme-api --update-env$/)
    expect(line).not.toContain('s3cr3t')
    // The deploy user's pm2 home is not the app user's.
    expect(line).not.toContain('PM2_HOME')
    expect(host.commands('pm2')).toEqual([])
  })

  it('the app user\'s listener (no pid for the deploy user) is ours when its pm2 runs the app from this checkout', async () => {
    const pm2List = (cwd: string) => ({ command, args }: Call) => (command === 'sudo' && args.includes('pm2') && args.includes('jlist') ? ok(jlist({ name: 'acme-api', cwd })) : undefined)
    const ours = new FakeHost().put(ENV, '').on(pm2List(DIR)).on(asApp(separated)).on(({ command }) => (command === 'ss' ? ok(ss([3002])) : undefined))
    expect((await pm2Preflight(installed(ours), 3002)).filter((f) => f.id === 'C1')).toEqual([])
    const other = new FakeHost().put(ENV, '').on(({ command, args }) => (command === 'sudo' && args.includes('jlist') ? ok('[]') : undefined)).on(asApp(separated)).on(({ command }) => (command === 'ss' ? ok(ss([3002])) : undefined))
    expect((await pm2Preflight(installed(other), 3002)).filter((f) => f.id === 'C1')).toHaveLength(1)
  })

  it('without user, pm2 runs as the deploy user, as before', async () => {
    const host = new FakeHost().on(({ command }) => (command === 'pm2' ? ok('[]') : undefined))
    await pm2Exec(context(host), ['jlist'])
    expect(host.commands()).toEqual(['pm2 jlist'])
  })

  it('finds nothing when the app user reads the checkout and the .env, and neither the privileged file nor a write', async () => {
    const host = new FakeHost().put(ENV, '').put(PRIVILEGED, 'DATABASE_OWNER_URL=x\n', 0o600).on(asApp(separated))
    expect(await userFindings(installed(host), 'acme')).toEqual([])
  })

  it('stops when the app user can read the privileged file or write the checkout', async () => {
    const host = new FakeHost().put(ENV, '').put(PRIVILEGED, 'DATABASE_OWNER_URL=x\n', 0o644).on(asApp((command) => (command[0] === 'test' ? 0 : separated(command))))
    const findings = await userFindings(installed(host), 'acme')
    expect(findings.map((f) => f.message)).toEqual([
      `acme can write ${DIR}: the app could change the code the deploy runs`,
      `acme can write ${DIR}/package.json: the app could change the code the deploy runs`,
      `acme can write ${DIR}/node_modules: the app could change the code the deploy runs`,
      `acme can read ${PRIVILEGED} (env.privileged): the app would hold what it must not`,
    ])
    expect(findings.every((f) => f.id === 'C14' && f.level === 'error')).toBe(true)
  })

  it('stops at once when sudo to the app user is not allowed, or when the app user is the deploy user', async () => {
    const host = new FakeHost().on(asApp(() => 1))
    expect(await userFindings(installed(host), 'acme')).toEqual([expect.objectContaining({ id: 'C14', message: expect.stringContaining('cannot run commands as acme') })])
    expect((await userFindings(installed(new FakeHost()), 'deployer'))[0]?.message).toContain('the deploy user itself')
  })

  it('gives the .env to the app user\'s group, 0640 — the privileged file stays 0600', async () => {
    const host = new FakeHost().put(ENV, '', 0o600).on(({ command }) => (command === 'chgrp' ? ok() : undefined))
    const ctx = installed(host)
    const plan = planEnv(ctx, await readEnv(ctx), 3002, [{ kind: 'set', key: 'DATABASE_OWNER_URL', value: 'postgres://o', reason: 'the database' }])
    await writeEnv(ctx, plan)
    expect(host.commands('chgrp')).toEqual([`chgrp acme ${ENV}`])
    expect(host.mode(ENV)).toBe(0o640)
    expect(host.mode(PRIVILEGED)).toBe(0o600)
  })

  it('is refused with root, with zero-downtime, and without loadEnv', () => {
    const base = config()
    expect(() => validateConfig({ ...base, runtime: pm2({ user: 'root' }) })).toThrow(/not root/)
    expect(() => validateConfig({ ...base, runtime: pm2({ user: 'acme', zeroDowntime: true }) })).toThrow(/zeroDowntime is not supported yet/)
    expect(() => validateConfig({ ...base, runtime: pm2({ user: 'acme', loadEnv: false }) })).toThrow(/needs loadEnv/)
  })
})

describe('install with appUser (BK-U25)', () => {
  const ROOT = { uid: 0, gid: 0 }
  const plan = (over: Partial<InstallPlan> = {}): InstallPlan => ({
    kind: PLAN_KIND, version: 1, app: 'acme', domain: 'acme.example.com', tenants: 'none', dir: DIR, port: 3002,
    proxy: { kind: 'none' }, envFiles: [], docker: false, tool: '0.15.0', appUser: 'acme', ...over,
  })

  function rootServer(existing: boolean, visudo = true): FakeHost {
    const host = new FakeHost()
    host.userId = 0
    for (const dir of ['/', '/etc', '/var', '/var/lib', '/srv']) host.dir(dir, 0o755, ROOT)
    host.dir(DIR, 0o755, { uid: 1000, gid: 1000 })
    let created = existing
    return host
      .on(({ command, args }) => {
        if (command === 'id' && args[0] === '-u' && args[1] === 'acme') return created ? ok('998\n') : fail('no such user')
        if (command === 'id' && args[0] === '-nG') return ok('deployer\n')
        if (command === 'id') return ok('1000\n')
        if (command === 'useradd') { created = true; return ok() }
        if (command === 'getent' && args[0] === 'passwd') return ok('acme:x:998:998::/home/acme:/usr/sbin/nologin\n')
        if (command === 'visudo') return visudo ? ok() : fail('syntax error')
        if (command === 'usermod') return ok()
        return undefined
      })
  }

  it('creates the app user, puts the deploy user in its group and allows sudo to it — checked by visudo', async () => {
    const host = rootServer(false)
    expect(await install(host, plan(), 'deployer', { stateRoot: '/var/lib/basalt' })).toBe(0)
    expect(host.commands('useradd')).toEqual(['useradd --system --user-group --create-home --home-dir /home/acme --shell /usr/sbin/nologin acme'])
    expect(host.commands('usermod')).toEqual(['usermod -aG acme deployer'])
    expect(host.commands('visudo')).toEqual(['visudo -cf /etc/sudoers.d/basalt-acme.new'])
    expect(host.file('/etc/sudoers.d/basalt-acme')).toContain('deployer ALL=(acme) NOPASSWD: ALL\n')
    expect(host.mode('/etc/sudoers.d/basalt-acme')).toBe(0o440)
    expect(host.transcript).toContain('pm2 startup systemd -u acme --hp /home/acme')
  })

  it('keeps an existing user, and installs nothing visudo refuses', async () => {
    const host = rootServer(true, false)
    await expect(install(host, plan(), 'deployer', { stateRoot: '/var/lib/basalt' })).rejects.toThrow(/visudo refused/)
    expect(host.commands('useradd')).toEqual([])
    expect(host.file('/etc/sudoers.d/basalt-acme')).toBeUndefined()
    expect(host.file('/etc/sudoers.d/basalt-acme.new')).toBeUndefined()
  })

  it('refuses the deploy user as the app user, and root in the plan', async () => {
    await expect(install(rootServer(true), plan({ appUser: 'deployer' }), 'deployer', { stateRoot: '/var/lib/basalt' })).rejects.toThrow(/is the deploy user/)
    expect(() => parseInstallPlan(JSON.stringify(plan({ appUser: 'root' })), 'the plan')).toThrow(/appUser must be a login name, not root/)
  })
})
