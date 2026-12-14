import { basename, dirname, join, normalize } from 'node:path'
import { apacheInstall, vhostPaths } from './apache.js'
import { caddyInstall, caddyPaths } from './caddy.js'
import { APP_NAME, DOMAIN, vhostName, type ApacheProxy, type CaddyProxy, type DeployConfig } from './config.js'
import { DeployError, RUN_COMMAND, type DeployContext } from './context.js'
import { envValues } from './dotenv.js'
import { envFile, envMirrors, readEnv } from './env-step.js'
import type { Host } from './host.js'
import type { InstallPlan, PlanProxy } from './protocol.js'
import { acquireLock } from './lock.js'
import { covers } from './checks.js'
import { aptInstall, fixCommand, packageStatus, systemPackageProblems } from './system.js'
import { apacheHeadersProblem, ASK_PATH, isApiPrefix, assertRootOwnedDir, caddyExtraProblem, CERT_NAME, CHECKOUT_PATH, envLocationProblem, isConfigRoot, isWebRoot, untrustedAncestor, USER_NAME, vhostFileProblem } from './trust.js'

/**
 * `install` in two halves (RFC 0006 §11.4), so that root never runs code the
 * app user can change:
 *
 *   1. as the app user — `install-plan`: loads deploy.config.ts and writes
 *      what install needs as plain JSON (no function, no path it can choose
 *      freely);
 *   2. as root, with a copy of this tool root owns — `install --plan=<file>`:
 *      reads that JSON without following a link, validates every field again,
 *      and only then writes: the state directory, the proxy site, the env
 *      files' ownership.
 *
 * The plan is untrusted input to root. Everything root writes comes from a
 * field matched against a fixed pattern here; anything that would land raw in
 * a config file (Caddy `extra`, a non-default config root) is shown and needs
 * a "yes" at the terminal.
 */

export const PLAN_KIND: InstallPlan['kind'] = 'basalt-deploy/install-plan'
export type { InstallPlan, PlanProxy } from './protocol.js'
const MAX_PLAN_BYTES = 64 * 1024

// ── the app user's half ────────────────────────────────────────────────────

/** What install needs, from the loaded config. Fails, as the app user, on anything install would refuse. */
export async function buildInstallPlan(ctx: DeployContext, tool: string): Promise<InstallPlan> {
  const { config } = ctx
  const port = config.runtime.kind === 'compose' ? config.runtime.upstream.port : Number(envValues(await readEnv(ctx)).get('PORT'))
  if (!Number.isInteger(port) || port <= 0) throw new DeployError(`no PORT in the .env yet: run \`${RUN_COMMAND.replace(/ run$/, ' env')}\` first`)
  const plan: InstallPlan = {
    kind: PLAN_KIND,
    version: 1,
    app: config.app,
    domain: config.domain,
    tenants: config.tenants ?? 'none',
    dir: ctx.dir,
    port,
    proxy: planProxy(config),
    envFiles: [envFile(ctx), ...envMirrors(ctx)].filter((f) => !f.startsWith(`${ctx.dir}/`)),
    docker: config.infra?.kind === 'docker' || config.runtime.kind === 'compose',
    ...(config.bootstrap ? { bootstrap: { ...config.bootstrap } } : {}),
    // Names only: root installs them from this list, validated again, never from the config.
    ...(config.system?.packages?.length ? { system: { packages: [...config.system.packages] } } : {}),
    ...(config.runtime.zeroDowntime ? { zeroDowntime: true } : {}),
    ...(config.runtime.kind === 'pm2' && config.runtime.user !== undefined ? { appUser: config.runtime.user } : {}),
    tool,
  }
  // Root will run exactly these checks: refuse now, where the fix is.
  parseInstallPlan(JSON.stringify(plan), 'the plan')
  return plan
}

function planProxy(config: DeployConfig): PlanProxy {
  const proxy = config.proxy
  if (proxy?.kind === 'apache') {
    return {
      kind: 'apache', managed: proxy.managed !== false, vhost: vhostName(config) as string, webRoot: proxy.webRoot, apiPrefix: proxy.apiPrefix,
      ...(proxy.certName === undefined ? {} : { certName: proxy.certName }),
      ...(proxy.root === undefined ? {} : { root: proxy.root }),
      ...(proxy.headers === undefined ? {} : { headers: { ...proxy.headers } }),
    }
  }
  if (proxy?.kind === 'caddy') {
    return {
      kind: 'caddy', managed: proxy.managed !== false, webRoot: proxy.webRoot, apiPrefix: proxy.apiPrefix,
      ...(proxy.onDemandTls ? { onDemandTls: { ask: proxy.onDemandTls.ask } } : {}),
      ...(proxy.extra === undefined ? {} : { extra: proxy.extra }),
      ...(proxy.root === undefined ? {} : { root: proxy.root }),
    }
  }
  return { kind: 'none' }
}

// ── validation: the same on both sides ─────────────────────────────────────

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

/** Parses and validates a plan; every problem is listed. The text is data, never evaluated. */
export function parseInstallPlan(text: string, source: string): InstallPlan {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new DeployError(`${source} is not JSON — write it with install-plan`)
  }
  const problems: string[] = []
  const plan = (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}) as Record<string, unknown>
  const known = (record: Record<string, unknown>, keys: string[], where: string) => {
    for (const key of Object.keys(record)) if (!keys.includes(key)) problems.push(`${where}: unknown key "${key}"`)
  }
  known(plan, ['kind', 'version', 'app', 'domain', 'tenants', 'dir', 'port', 'proxy', 'envFiles', 'docker', 'bootstrap', 'system', 'zeroDowntime', 'appUser', 'tool'], 'plan')
  if (plan['kind'] !== PLAN_KIND || plan['version'] !== 1) problems.push(`not a version-1 ${PLAN_KIND}`)
  const app = typeof plan['app'] === 'string' && APP_NAME.test(plan['app']) ? plan['app'] : undefined
  if (!app) problems.push('app is not an app name')
  if (typeof plan['domain'] !== 'string' || !DOMAIN.test(plan['domain'])) problems.push('domain is not a lowercase host name')
  if (plan['tenants'] !== 'subdomain' && plan['tenants'] !== 'none') problems.push('tenants is subdomain or none')
  const dir = plan['dir']
  if (typeof dir !== 'string' || !CHECKOUT_PATH.test(dir) || dir === '/' || normalize(dir) !== dir || dir.endsWith('/')) {
    problems.push('dir must be an absolute, normalized path of letters, digits and . _ @ + - only (not /)')
  }
  const port = plan['port']
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) problems.push('port must be a port number')
  if (typeof plan['docker'] !== 'boolean') problems.push('docker must be true or false')
  if (plan['zeroDowntime'] !== undefined && plan['zeroDowntime'] !== true) problems.push('zeroDowntime is true when present')
  // Root creates this user and writes it into a sudoers line: a login name, never root.
  if (plan['appUser'] !== undefined && (typeof plan['appUser'] !== 'string' || !USER_NAME.test(plan['appUser']) || plan['appUser'] === 'root')) problems.push('appUser must be a login name, not root')
  if (plan['appUser'] !== undefined && plan['zeroDowntime'] === true) problems.push('appUser with zeroDowntime is not supported yet')
  if (typeof plan['tool'] !== 'string' || !VERSION.test(plan['tool'])) problems.push('tool must be a version')

  const files = plan['envFiles']
  if (!Array.isArray(files) || files.length > 8) problems.push('envFiles must be a list (at most 8)')
  else {
    for (const file of files) {
      const problem = typeof file === 'string' && file.startsWith('/') && app ? envLocationProblem(app, file) : `"${String(file)}" must be an absolute path in /etc/${app ?? '<app>'}/`
      if (problem) problems.push(`envFiles: ${problem}`)
    }
  }

  const bootstrap = plan['bootstrap']
  if (bootstrap !== undefined) {
    if (typeof bootstrap !== 'object' || bootstrap === null || Array.isArray(bootstrap)) problems.push('bootstrap must be an object')
    else {
      const b = bootstrap as Record<string, unknown>
      known(b, ['swapGb', 'firewall'], 'bootstrap')
      if (b['swapGb'] !== undefined && (typeof b['swapGb'] !== 'number' || !Number.isInteger(b['swapGb']) || b['swapGb'] < 0 || b['swapGb'] > 64)) problems.push('bootstrap.swapGb must be a whole number from 0 to 64')
      if (b['firewall'] !== undefined && typeof b['firewall'] !== 'boolean') problems.push('bootstrap.firewall must be true or false')
    }
  }

  const system = plan['system']
  if (system !== undefined) {
    if (typeof system !== 'object' || system === null || Array.isArray(system)) problems.push('system must be an object')
    else {
      known(system as Record<string, unknown>, ['packages'], 'system')
      // What root hands to apt-get as arguments: names only, never an option.
      problems.push(...systemPackageProblems((system as Record<string, unknown>)['packages'], 'system.packages'))
    }
  }

  const proxy = (typeof plan['proxy'] === 'object' && plan['proxy'] !== null ? plan['proxy'] : {}) as Record<string, unknown>
  const kind = proxy['kind']
  if (kind === 'none') known(proxy, ['kind'], 'proxy')
  else if (kind === 'apache' || kind === 'caddy') {
    known(proxy, kind === 'apache'
      ? ['kind', 'managed', 'vhost', 'webRoot', 'apiPrefix', 'certName', 'root', 'headers']
      : ['kind', 'managed', 'webRoot', 'apiPrefix', 'onDemandTls', 'extra', 'root'], 'proxy')
    if (typeof proxy['managed'] !== 'boolean') problems.push('proxy.managed must be true or false')
    // Unmanaged, root writes no site: the two fields go nowhere, but they stay strings.
    const managed = proxy['managed'] !== false
    if (managed ? !isWebRoot(proxy['webRoot']) : typeof proxy['webRoot'] !== 'string') problems.push('proxy.webRoot must be a directory inside the checkout (no dot directories, not the checkout itself)')
    if (managed ? !isApiPrefix(proxy['apiPrefix']) : typeof proxy['apiPrefix'] !== 'string') problems.push("proxy.apiPrefix must be a URL path such as /api, or '' (the whole host is the API)")
    if (proxy['root'] !== undefined && !isConfigRoot(proxy['root'])) problems.push('proxy.root must be an absolute directory')
    if (kind === 'apache') {
      const vhost = vhostFileProblem(app ?? '', proxy['vhost'])
      if (vhost) problems.push(`proxy.vhost ${vhost}`)
      if (proxy['certName'] !== undefined && (typeof proxy['certName'] !== 'string' || !CERT_NAME.test(proxy['certName']))) problems.push('proxy.certName is not a certificate name')
      const headers = proxy['headers'] === undefined ? undefined : apacheHeadersProblem(proxy['headers'])
      if (headers) problems.push(`proxy.headers ${headers}`)
    } else {
      const ask = proxy['onDemandTls']
      if (ask !== undefined && (typeof ask !== 'object' || ask === null || typeof (ask as { ask?: unknown }).ask !== 'string' || !ASK_PATH.test((ask as { ask: string }).ask) || Object.keys(ask).length !== 1)) {
        problems.push('proxy.onDemandTls must be { ask: "/path" }')
      }
      const extra = proxy['extra'] === undefined ? undefined : caddyExtraProblem(proxy['extra'])
      if (extra) problems.push(`proxy.extra ${extra}`)
    }
  } else problems.push('proxy.kind is apache, caddy or none')

  if (problems.length > 0) throw new DeployError(`${source} is refused:\n${problems.map((p) => `      - ${p}`).join('\n')}`)
  return value as InstallPlan
}

/** Reads a plan as root: no symlink followed, a regular file, 64 KiB at most. */
export async function readInstallPlan(host: Host, path: string): Promise<InstallPlan> {
  let text: string
  try {
    text = await host.readPlainFile(path, MAX_PLAN_BYTES)
  } catch (error) {
    throw new DeployError(`--plan=${path}: ${(error as Error).message}`)
  }
  return parseInstallPlan(text, path)
}

// ── root's half ────────────────────────────────────────────────────────────

export interface InstallOptions {
  /** Where the state directories live. @default '/var/lib/basalt' */
  stateRoot?: string
}

interface Account { name: string; uid: number; gid: number }

async function account(host: Host, user: string): Promise<Account> {
  const uid = await host.exec('id', ['-u', user])
  const gid = await host.exec('id', ['-g', user])
  const u = Number(uid.stdout.trim())
  const g = Number(gid.stdout.trim())
  if (uid.code !== 0 || gid.code !== 0 || !Number.isInteger(u) || !Number.isInteger(g)) throw new DeployError(`no user ${user} on this server`)
  if (u === 0) throw new DeployError(`${user} is uid 0: install needs the unprivileged user the deploys run as`)
  return { name: user, uid: u, gid: g }
}

/** The DeployContext the proxy writers read: built from the plan's fields only. */
function contextOf(host: Host, plan: InstallPlan, stateDir: string): DeployContext {
  const proxy: DeployConfig['proxy'] = plan.proxy.kind === 'apache'
    ? ({ ...plan.proxy } as ApacheProxy)
    : plan.proxy.kind === 'caddy'
      ? ({ ...plan.proxy } as CaddyProxy)
      : { kind: 'none' }
  const config: DeployConfig = {
    app: plan.app, domain: plan.domain, tenants: plan.tenants, env: {},
    runtime: { kind: 'pm2', script: 'start', port: plan.port, avoid: [], ...(plan.zeroDowntime ? { zeroDowntime: true } : {}) },
    proxy,
  }
  return { config, dir: plan.dir, host, pm: 'pnpm', envPath: '', stateDir }
}

/**
 * `sudo … basalt-deploy install --plan=<file>` — once per server, by an
 * administrator, with a copy of this tool root owns (never the checkout's
 * node_modules). Everything that needs root and nothing else.
 */
export async function install(host: Host, plan: InstallPlan, user: string | undefined, options: InstallOptions = {}): Promise<number> {
  if (host.uid() !== 0) throw new DeployError('install needs root: sudo, with a copy of @basaltkit/deploy root owns (see install-plan)')
  if (!user || user === 'root') throw new DeployError('install needs the unprivileged user the deploys run as: --user=<name> (never root)')
  if (!USER_NAME.test(user)) throw new DeployError(`--user=${user} is not a login name`)
  // Validated again: a plan built in code may not have come through readInstallPlan.
  parseInstallPlan(JSON.stringify(plan), 'the plan')
  const owner = await account(host, user)

  // The checkout is the user's own directory — the web root is served from it.
  const checkout = await host.stat(plan.dir)
  if (checkout?.kind !== 'dir') throw new DeployError(`${plan.dir} is not a directory (a symbolic link is refused)`)
  if (checkout.uid !== owner.uid) throw new DeployError(`${plan.dir} is not ${user}'s (uid ${checkout.uid}): install serves ${user}'s checkout only`)
  const real = await host.realpath(plan.dir)
  if (real !== plan.dir) throw new DeployError(`${plan.dir} goes through a symbolic link (it is ${real ?? 'unreadable'}): the plan must name the real directory`)

  const stateRoot = options.stateRoot ?? '/var/lib/basalt'
  await host.mkdir(stateRoot, 0o755)
  await assertRootOwnedDir(host, stateRoot, 'state directory')
  // Enterable by every app user (each app's own directory below is 0700): one
  // created 0700 by hand or an older install hides the app's state, and the
  // deploy then keeps it in the checkout.
  await secure(host, stateRoot, { uid: 0, gid: 0, mode: 0o755, kind: 'dir' })
  const stateDir = join(stateRoot, plan.app)
  const backups = join(stateRoot, `${plan.app}.install-backups`)
  host.out.step(`state directory ${stateDir}`)
  await refuseForeign(host, stateDir, owner, 'the state directory')
  await host.mkdir(stateDir, 0o700)
  await secure(host, stateDir, { uid: owner.uid, gid: owner.gid, mode: 0o700, kind: 'dir' })
  // Root's own: the copies of the proxy files it replaces. Not in stateDir, which the user owns.
  await host.mkdir(backups, 0o700)
  await secure(host, backups, { uid: 0, gid: 0, mode: 0o700, kind: 'dir' })

  const release = await acquireLock(host, stateDir, 'install', host.env['SUDO_USER'] ?? 'root')
  const off = host.onSignal((signal) => host.out.warn(`${signal}: install cannot stop safely mid-way — it finishes, then exits (a second ${signal} stops it at once)`))
  try {
    host.out.ok(`${stateDir} (0700, owned by ${user}); the release history moves there on the next deploy`)
    const overrides = `/etc/basalt/${plan.app}.json`
    await host.mkdir('/etc/basalt', 0o755)
    await assertRootOwnedDir(host, '/etc/basalt', 'server overrides')
    if (!(await host.exists(overrides))) {
      await host.writeFile(overrides, '{}\n', 0o644)
      host.out.ok(`${overrides} created (server-local overrides, no secrets)`)
    }

    const ctx = contextOf(host, plan, stateDir)
    summary(host, plan, user, stateDir, ctx)
    await systemPackages(host, plan.system?.packages ?? [])
    await envOwnership(host, plan, owner)

    if (plan.appUser !== undefined) await appAccount(host, plan, plan.appUser, owner)
    if (plan.zeroDowntime) await socketDirectory(host, plan, user)

    if (plan.proxy.kind === 'apache' && plan.proxy.managed) {
      const root = plan.proxy.root ?? '/etc/apache2'
      await confirmRoot(host, root, '/etc/apache2')
      for (const dir of [join(root, 'sites-available'), join(root, 'sites-enabled')]) await assertRootOwnedDir(host, dir, 'Apache')
      await refuseTakenNames(host, plan, [join(root, 'sites-available'), join(root, 'sites-enabled')], vhostPaths(ctx).file, 'apache')
      host.out.step(`Apache vhost ${vhostPaths(ctx).file}`)
      await apacheInstall(ctx, plan.port, backups)
    }
    if (plan.proxy.kind === 'caddy' && plan.proxy.managed) {
      const root = plan.proxy.root ?? '/etc/caddy'
      await confirmRoot(host, root, '/etc/caddy')
      await assertRootOwnedDir(host, root, 'Caddy')
      await refuseTakenNames(host, plan, [caddyPaths(ctx).dir], `${plan.app}.caddy`, 'caddy', caddyPaths(ctx).main)
      if (plan.proxy.extra !== undefined) await confirmExtra(host, plan.proxy.extra, caddyPaths(ctx).site)
      host.out.step(`Caddy site ${caddyPaths(ctx).site}`)
      await host.mkdir(caddyPaths(ctx).dir, 0o755)
      await assertRootOwnedDir(host, caddyPaths(ctx).dir, 'Caddy')
      await caddyInstall(ctx, plan.port, backups)
      // Caddy follows links wherever they go (RFC 0006 §14.1): said, not hidden.
      const open = await untrustedAncestor(host, dirname(plan.dir))
      if (open) host.out.warn(`${open} is writable by a user other than root: ${user} could swap ${plan.dir} for a link, and Caddy would serve wherever it points — keep checkouts under a root-owned directory (/srv/<app>)`)
    }

    if (plan.docker) {
      const groups = (await host.exec('id', ['-nG', user])).stdout.split(/\s+/)
      if (groups.includes('docker')) {
        host.out.warn(`${user} is in the docker group: that is root on this machine (a container can mount /). Plan the move to rootless Docker for ${user} (dockerd-rootless-setuptool.sh install); this command will not do it for a server with data in rootful volumes.`)
      } else {
        host.out.info(`Docker for ${user}: rootless — dockerd-rootless-setuptool.sh install (as ${user}), then loginctl enable-linger ${user}`)
      }
    }
    host.out.ok(`installed — from now on, as ${user} (not root), in ${plan.dir}: ${RUN_COMMAND}`)
    return 0
  } finally {
    off()
    await release()
  }
}

/** What root is about to do, from the plan — said before anything is written. */
function summary(host: Host, plan: InstallPlan, user: string, stateDir: string, ctx: DeployContext): void {
  const names = [plan.domain, ...(plan.tenants === 'subdomain' ? [`*.${plan.domain}`] : [])].join(', ')
  const site = plan.proxy.kind === 'apache' && plan.proxy.managed
    ? `Apache ${vhostPaths(ctx).available} for ${names} → 127.0.0.1:${plan.port}, ${plan.proxy.apiPrefix === '' ? 'API only (no web root)' : `${join(plan.dir, plan.proxy.webRoot)} served`}, certificate ${plan.proxy.certName ?? plan.domain}`
    : plan.proxy.kind === 'caddy' && plan.proxy.managed
      ? `Caddy ${caddyPaths(ctx).site} for ${names} → 127.0.0.1:${plan.port}, ${plan.proxy.apiPrefix === '' ? 'API only (no web root)' : `${join(plan.dir, plan.proxy.webRoot)} served`}`
      : 'no proxy site'
  host.out.info(`install for "${plan.app}" (plan by @basaltkit/deploy ${plan.tool}), for ${user}, checkout ${plan.dir}:`)
  host.out.info(`  state ${stateDir} · ${site}${plan.envFiles.length ? ` · env ${plan.envFiles.join(', ')}` : ''}${plan.system?.packages.length ? ` · system packages ${plan.system.packages.join(', ')}` : ''}`)
}

/**
 * `system.packages`: the missing ones, installed with apt — names the plan
 * carries (validated: never an option), as argv, from this server's own apt
 * sources. The app user chose them, and a package's install scripts run as
 * root: the list is shown and needs a "yes", as Caddy `extra` does. Already
 * installed, nothing is asked. Not Debian/Ubuntu: said, and left to the
 * administrator.
 */
async function systemPackages(host: Host, packages: string[]): Promise<void> {
  if (packages.length === 0) return
  host.out.step('system packages')
  const { missing, unverified } = await packageStatus(host, packages, '/')
  if (unverified) {
    host.out.warn(`no dpkg-query here (not Debian/Ubuntu): ${packages.join(', ')} not checked nor installed — install them by hand`)
    return
  }
  if (missing.length === 0) {
    host.out.ok(`${packages.join(', ')} installed`)
    return
  }
  host.out.info(`not installed: ${missing.join(', ')} — apt-get install, as root, from this server's apt sources`)
  if (!(await host.confirm(`Install ${missing.join(', ')} as root?`))) throw new DeployError(`system packages not confirmed — nothing installed (a terminal must answer; or, by hand: ${fixCommand(missing)})`)
  for (const command of aptInstall(missing)) {
    host.out.info(`  + ${command.join(' ')}`)
    const result = await host.exec(command[0] as string, command.slice(1), { cwd: '/', stream: true })
    if (result.code !== 0) throw new DeployError(`system packages: \`${command.join(' ')}\` failed (exit ${result.code})`)
  }
  host.out.ok(`${missing.join(', ')} installed`)
}

/** The host names a proxy config file serves: Apache ServerName/ServerAlias, Caddy site addresses. */
export function servedNames(text: string, kind: 'apache' | 'caddy'): string[] {
  const clean = (name: string) => name.toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '').replace(/\.$/, '')
  if (kind === 'apache') {
    return [...text.matchAll(/^\s*Server(?:Name|Alias)\s+(.+)$/gim)].flatMap((m) => (m[1] ?? '').trim().split(/\s+/)).map(clean).filter(Boolean)
  }
  const names: string[] = []
  let depth = 0
  for (const raw of text.split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    if (depth === 0 && line.endsWith('{') && line !== '{') {
      for (const address of line.slice(0, -1).split(/[\s,]+/)) {
        if (address && !address.startsWith('(') && !address.startsWith(':')) names.push(clean(address))
      }
    }
    depth += (line.match(/{/g) ?? []).length - (line.match(/}/g) ?? []).length
    if (depth < 0) depth = 0
  }
  return names.filter(Boolean)
}

const overlap = (a: string, b: string) => a === b || (a.startsWith('*.') && covers(a, b)) || (b.startsWith('*.') && covers(b, a))

/**
 * The plan's names are not another site's: a new file whose ServerName (or
 * Caddy address) is a co-hosted app's domain — or a more specific name under
 * its wildcard — would take that app's traffic and certificate.
 */
async function refuseTakenNames(host: Host, plan: InstallPlan, dirs: string[], own: string, kind: 'apache' | 'caddy', main?: string): Promise<void> {
  // Caddy `extra` can open site blocks of its own: their addresses are names this site takes too.
  const extra = plan.proxy.kind === 'caddy' && plan.proxy.managed && plan.proxy.extra !== undefined ? servedNames(plan.proxy.extra, 'caddy') : []
  const ours = [plan.domain, ...(plan.tenants === 'subdomain' ? [`*.${plan.domain}`] : []), ...extra]
  // The file about to be replaced is this app's: written by install for it, or (hand-written,
  // being adopted) serving nothing but its names — never another app's that `vhost` happens to name.
  for (const dir of dirs) {
    const file = join(dir, own)
    const text = await host.readFile(file)
    if (text === undefined) continue
    const writer = /^# Written by basalt-deploy install for "([^"]*)"/m.exec(text)?.[1]
    const foreign = servedNames(text, kind).filter((name) => !ours.some((mine) => overlap(mine, name)))
    if ((writer !== undefined && writer !== plan.app) || (writer === undefined && foreign.length > 0)) {
      throw new DeployError(`refused: ${file} is ${writer !== undefined ? `"${writer}"'s` : `a site for ${[...new Set(foreign)].join(', ')}`}, not "${plan.app}"'s — name another file (proxy.vhost)`)
    }
  }
  const files = [...(main ? [main] : []), ...(await Promise.all(dirs.map(async (dir) => (await host.list(dir)).filter((name) => name !== own).map((name) => join(dir, name))))).flat()]
  for (const file of files) {
    const text = await host.readFile(file)
    if (text === undefined) continue
    const taken = servedNames(text, kind).filter((name) => ours.some((mine) => overlap(mine, name)))
    if (taken.length > 0) throw new DeployError(`refused: ${file} already serves ${[...new Set(taken)].join(', ')} — "${plan.app}" may not take another site's names (${ours.join(', ')})`)
  }
}

async function secure(host: Host, path: string, owner: { uid: number; gid: number; mode: number; kind: 'file' | 'dir' }): Promise<void> {
  try {
    await host.secureOwner(path, owner)
  } catch (error) {
    throw new DeployError(`refused: ${(error as Error).message}`)
  }
}

/**
 * An existing path install would hand to the app user: refused when another
 * account owns it — another app's state, its dumps, its secrets.
 */
async function refuseForeign(host: Host, path: string, owner: Account, what: string): Promise<void> {
  const stat = await host.stat(path)
  if (!stat || stat.uid === undefined || stat.uid === 0 || stat.uid === owner.uid) return
  throw new DeployError(`refused: ${what} ${path} belongs to uid ${stat.uid}, not ${owner.name} — another app's? Nothing is handed over from one account to another; name this app something else`)
}

/**
 * The env files in `/etc/<app>/` (deploys run as the app user and rewrite
 * them): the directory and each existing file become the user's, 0700/0600 —
 * through O_NOFOLLOW descriptors, so a link planted there is refused, never
 * followed (`ln -sf /etc/sudoers /etc/<app>/api.env` changes nothing).
 *
 * The app name chooses the directory, so it may name one that is not the
 * app's: install creates `/etc/<app>` or keeps it the user's; it never takes
 * one a Debian package ships, one another user owns, or one with
 * subdirectories, and it asks before taking one root made by hand.
 */
async function envOwnership(host: Host, plan: InstallPlan, owner: Account): Promise<void> {
  if (plan.envFiles.length === 0) return
  host.out.step('env files outside the checkout')
  const dir = `/etc/${plan.app}`
  await assertRootOwnedDir(host, '/etc', 'env files')
  for (const file of plan.envFiles) if (dirname(file) !== dir) throw new DeployError(`refused: ${file} is not directly in ${dir}`)
  const existing = await host.stat(dir)
  if (existing) {
    if ((await host.exec('dpkg-query', ['-S', dir])).code === 0) throw new DeployError(`refused: ${dir} belongs to an installed package — it is not the app's to own; keep the env inside the checkout, or name the app something else`)
    await refuseForeign(host, dir, owner, 'the env directory')
    if (existing.kind === 'dir' && existing.uid === 0) {
      const entries = await host.list(dir)
      const kinds = await Promise.all(entries.map(async (name) => ({ name, stat: await host.stat(join(dir, name)) })))
      const odd = kinds.filter((e) => e.stat?.kind !== 'file').map((e) => e.name)
      if (odd.length > 0) throw new DeployError(`refused: ${dir} holds ${odd.join(', ')} (not plain files) — an app's env directory holds env files only`)
      host.out.warn(`${dir} exists and is root's${entries.length ? ` (${entries.join(', ')})` : ''}: install would give it and the env files to ${owner.name}`)
      if (!(await host.confirm(`Give ${dir} to ${owner.name}?`))) throw new DeployError(`${dir} not handed over (not confirmed) — nothing else was changed there (a terminal must answer)`)
    }
  } else {
    await host.mkdir(dir, 0o700)
  }
  await secure(host, dir, { uid: owner.uid, gid: owner.gid, mode: 0o700, kind: 'dir' })
  for (const file of plan.envFiles) {
    if (!(await host.stat(file))) { host.out.info(`${file} does not exist yet — the first env or run creates it`); continue }
    await refuseForeign(host, file, owner, 'the env file')
    await secure(host, file, { uid: owner.uid, gid: owner.gid, mode: 0o600, kind: 'file' })
  }
  host.out.ok(`${dir} and its env files (${plan.envFiles.map((f) => basename(f)).join(', ')}) owned by ${owner.name}, 0700/0600`)
}

/** A config root other than the package's default: shown, and written only after a "yes". */
async function confirmRoot(host: Host, root: string, standard: string): Promise<void> {
  if (root === standard) return
  host.out.warn(`the plan asks to write proxy configuration under ${root}, not ${standard}`)
  if (!(await host.confirm(`Write under ${root}?`))) throw new DeployError(`proxy root ${root} not confirmed — nothing written (a terminal must answer)`)
}

/** Caddy `extra` is raw configuration root installs: shown in full, and written only after a "yes". */
async function confirmExtra(host: Host, extra: string, site: string): Promise<void> {
  host.out.info(`proxy.extra — raw Caddyfile appended to ${site}, as written by the app user (tabs shown as →):`)
  // parseInstallPlan refused every character a terminal would hide text with.
  for (const line of extra.trim().split('\n')) host.out.info(`  + ${line.replace(/\t/g, '→   ')}`)
  if (!(await host.confirm('Install this raw configuration as root?'))) throw new DeployError('proxy.extra not confirmed — nothing written (a terminal must answer)')
}

/**
 * Zero-downtime (RFC 0012): `/run/basalt/<app>`, where the app user's
 * processes put their sockets and the proxy connects. /run is a tmpfs, so it
 * is declared to systemd-tmpfiles (made again at every boot), then created now.
 * 2770: the app user and the proxy's group (setgid: each socket gets that
 * group); a compose colour that runs as its own user joins the group
 * (`group_add`) to create its socket. Nobody else enters.
 */
async function socketDirectory(host: Host, plan: InstallPlan, user: string): Promise<void> {
  const group = plan.proxy.kind === 'caddy' ? 'caddy' : 'www-data'
  host.out.step(`socket directory /run/basalt/${plan.app}`)
  if ((await host.exec('getent', ['group', group])).code !== 0) throw new DeployError(`zeroDowntime: the group ${group} (the proxy's) does not exist on this server — install the proxy first`)
  const conf = `/etc/tmpfiles.d/basalt-${plan.app}.conf`
  await host.mkdir('/etc/tmpfiles.d', 0o755)
  await assertRootOwnedDir(host, '/etc/tmpfiles.d', 'tmpfiles.d')
  await host.writeFile(conf, `# Written by basalt-deploy install for "${plan.app}" (RFC 0012): the sockets of its zero-downtime releases.\nd /run/basalt 0755 root root -\nd /run/basalt/${plan.app} 2770 ${user} ${group} -\n`, 0o644)
  const made = await host.exec('systemd-tmpfiles', ['--create', conf])
  if (made.code !== 0) throw new DeployError(`systemd-tmpfiles --create ${conf} failed: ${made.stderr.trim() || made.stdout.trim()}`)
  host.out.ok(`/run/basalt/${plan.app} (2770, ${user}:${group}), made again at every boot by ${conf}`)
  if (!(await host.exists(`/run/basalt/${plan.app}/current.sock`))) {
    host.out.info('the proxy keeps the TCP port for now: deploy once (the release starts on its socket), then run install-plan and install again to move the proxy to the socket — no gap (RFC 0012 §2)')
  }
}

/**
 * `pm2({ user })` (BK-U25): the user the app runs as — made when missing
 * (a system user, no login shell, its own group, a home for its pm2), never
 * one with a login shell or uid 0, never the deploy user itself. The deploy
 * user joins its group (to hand it the `.env`, 0640) and may run commands as
 * it without a password: one sudoers line, checked by visudo before it is
 * installed. The other way round, nothing: the app user cannot become the
 * deploy user, read the privileged file, or write the checkout.
 */
async function appAccount(host: Host, plan: InstallPlan, user: string, deploy: Account): Promise<void> {
  host.out.step(`app user ${user}`)
  if (user === deploy.name) throw new DeployError(`refused: the app user ${user} is the deploy user — the app would hold everything the deploy holds`)
  const exists = (await host.exec('id', ['-u', user])).code === 0
  if (!exists) {
    const made = await host.exec('useradd', ['--system', '--user-group', '--create-home', '--home-dir', `/home/${user}`, '--shell', '/usr/sbin/nologin', user])
    if (made.code !== 0) throw new DeployError(`useradd ${user} failed: ${made.stderr.trim() || made.stdout.trim()}`)
    host.out.ok(`${user} created (system user, no login, group ${user}, home /home/${user})`)
  }
  const account = await host.exec('getent', ['passwd', user])
  const fields = account.stdout.trim().split(':')
  if (account.code !== 0 || fields[2] === '0') throw new DeployError(`refused: ${user} is uid 0 or unreadable`)
  if (exists && !/(nologin|false)$/.test(fields[6] ?? '')) host.out.warn(`${user} exists and has a login shell (${fields[6]}): the deploy user may run anything as ${user} — fine for an app account, but it should not be a person's`)
  const groups = (await host.exec('id', ['-nG', deploy.name])).stdout.split(/\s+/)
  if (!groups.includes(user)) {
    const joined = await host.exec('usermod', ['-aG', user, deploy.name])
    if (joined.code !== 0) throw new DeployError(`usermod -aG ${user} ${deploy.name} failed: ${joined.stderr.trim() || joined.stdout.trim()}`)
    host.out.ok(`${deploy.name} is in ${user}'s group (it takes effect at its next login)`)
  }
  await host.mkdir('/etc/sudoers.d', 0o750)
  await assertRootOwnedDir(host, '/etc/sudoers.d', 'sudoers.d')
  const file = `/etc/sudoers.d/basalt-${plan.app}`
  const line = `${deploy.name} ALL=(${user}) NOPASSWD: ALL\n`
  const text = `# Written by basalt-deploy install for "${plan.app}" (BK-U25): ${deploy.name} deploys, ${user} runs the app.\n${line}`
  if ((await host.readFile(file)) !== text) {
    const draft = `${file}.new`
    await host.writeFile(draft, text, 0o440)
    const checked = await host.exec('visudo', ['-cf', draft])
    if (checked.code !== 0) {
      await host.removeFile(draft)
      throw new DeployError(`visudo refused ${draft}: ${checked.stderr.trim() || checked.stdout.trim()} — nothing installed`)
    }
    await host.rename(draft, file)
  }
  host.out.ok(`${file}: ${deploy.name} may run commands as ${user} (sudo -n -u ${user}), nothing else`)
  host.out.info(`once, so the app comes back after a reboot: sudo env PATH=$PATH pm2 startup systemd -u ${user} --hp /home/${user} (node, pnpm and pm2 must be where ${user} can run them, not under ${deploy.name}'s home)`)
}
