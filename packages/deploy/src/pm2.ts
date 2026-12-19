import { join } from 'node:path'
import { extraProcesses, processName, type Pm2Runtime } from './config.js'
import { DeployError, type DeployContext, type Finding } from './context.js'
import { envFile, privilegedFile } from './env-step.js'
import { freePort, listeners } from './ports.js'

/**
 * The PM2 runtime. It only ever names `<app>-…` (C4) — there is no `all`.
 */

export interface Pm2Process {
  name: string
  pid: number
  cwd: string
  status: string
  /**
   * What the process was started to run after the interpreter (`run start`),
   * as pm2 recorded it — `undefined` when pm2 did not say. pm2 keeps it across
   * `restart`, so a changed `script` needs the process re-created (BK-022).
   */
  args?: string
}

/** `pm2({ user })` (BK-U25): the user the app runs as, when not the deploy user. */
export const appUser = (ctx: DeployContext): string | undefined => ctx.config.runtime.kind === 'pm2' ? ctx.config.runtime.user : undefined

/**
 * pm2 — the deploy user's own, or with `pm2({ user })` the app user's,
 * through `sudo -n -u <user> -H` (no password: `install` allows exactly
 * that). sudo starts from a clean environment, so the process's variables
 * travel as `env K=V` arguments — never a secret: {@link processEnv} holds
 * the `.env`'s path, not its values — with the deploy user's PATH, where pm2,
 * node and the package manager are.
 */
export async function pm2Exec(ctx: DeployContext, args: string[], options: { cwd?: string; env?: Record<string, string>; inheritEnv?: boolean } = {}) {
  const user = appUser(ctx)
  if (user === undefined) return ctx.host.exec('pm2', args, options)
  const vars = Object.entries({ ...(options.env ?? {}), PATH: ctx.host.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin' }).map(([key, value]) => `${key}=${value}`)
  return ctx.host.exec('sudo', ['-n', '-u', user, '-H', '--', 'env', ...vars, 'pm2', ...args], { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), inheritEnv: false })
}

/** Runs a check as the app user (`sudo -n -u <user> -- <command>`); its exit code. */
async function asAppUser(ctx: DeployContext, user: string, command: string[]): Promise<number> {
  return (await ctx.host.exec('sudo', ['-n', '-u', user, '--', ...command], { inheritEnv: false })).code
}

export async function pm2List(ctx: DeployContext): Promise<Pm2Process[] | undefined> {
  const result = await pm2Exec(ctx, ['jlist'])
  if (result.code !== 0) return undefined
  // pm2 may print a banner or an update notice before the JSON.
  const start = result.stdout.indexOf('[')
  if (start === -1) return []
  try {
    const raw = JSON.parse(result.stdout.slice(start)) as Array<{ name?: string; pid?: number; pm2_env?: { pm_cwd?: string; status?: string; args?: unknown } }>
    return raw.map((p) => {
      const args = pm2Args(p.pm2_env?.args)
      return { name: String(p.name ?? ''), pid: Number(p.pid ?? 0), cwd: String(p.pm2_env?.pm_cwd ?? ''), status: String(p.pm2_env?.status ?? ''), ...(args === undefined ? {} : { args }) }
    })
  } catch {
    return []
  }
}

/** pm2 records `args` as an array, or as one string when it was given one. */
function pm2Args(value: unknown): string | undefined {
  if (Array.isArray(value) && value.every((a) => typeof a === 'string')) return value.join(' ')
  return typeof value === 'string' ? value : undefined
}

const PORT_FROM = 3000

const pm2Of = (ctx: DeployContext): Pm2Runtime => {
  if (ctx.config.runtime.kind !== 'pm2') throw new Error('not a pm2 runtime')
  return ctx.config.runtime
}

/** The port the app listens on: the compose upstream's, or PM2's (`auto` picks a free one). */
export async function resolvePort(ctx: DeployContext, values: Map<string, string>): Promise<number> {
  if (ctx.config.runtime.kind === 'compose') return ctx.config.runtime.upstream.port
  const runtime = pm2Of(ctx)
  if (typeof runtime.port === 'number') return runtime.port
  const current = Number(values.get('PORT'))
  if (Number.isInteger(current) && current > 0) return current
  // `auto` never lands on a port of one of the extra processes (BK-019).
  return freePort(ctx.host, PORT_FROM, [...runtime.avoid, ...extraProcesses(ctx.config).map((p) => p.port)])
}

/** `--env-file`, dotenv or `process.loadEnvFile` in the script: the app loads its environment itself. */
const LOADS_ENV = /--env-file|dotenv|loadEnvFile/

/**
 * With `loadEnv: false` the process gets NODE_ENV, PORT and HOST only, so the
 * app must read its environment itself. A script that shows no loader is
 * flagged — a warning, since the loader may live in the code.
 */
async function ownEnvFindings(ctx: DeployContext): Promise<Finding[]> {
  const runtime = pm2Of(ctx)
  if (runtime.loadEnv !== false) return []
  let scripts: Record<string, string> = {}
  try {
    scripts = (JSON.parse((await ctx.host.readFile(join(ctx.dir, 'package.json'))) ?? '{}') as { scripts?: Record<string, string> }).scripts ?? {}
  } catch {
    return [] // C9 reports an unreadable package.json
  }
  const command = scripts[runtime.script]
  if (command === undefined || LOADS_ENV.test(command)) return []
  return [{
    id: 'env', level: 'warning',
    message: `pm2({ loadEnv: false }): the "${runtime.script}" script (${command}) shows no .env loader, and pm2 starts the app with NODE_ENV, PORT and HOST only`,
    fix: `drop loadEnv: false (the runtime then gives the app ${ctx.config.env.file ?? '.env'}), or load it in the script: node --env-file-if-exists=.env …`,
  }]
}

export async function pm2Preflight(ctx: DeployContext, port: number): Promise<Finding[]> {
  const findings: Finding[] = []
  const name = processName(ctx.config)
  const processes = await pm2List(ctx)
  const user = appUser(ctx)
  if (user !== undefined) {
    const isolation = await userFindings(ctx, user)
    if (isolation.some((f) => f.level === 'error')) return isolation
    findings.push(...isolation)
  }
  if (processes === undefined) {
    return [...findings, user === undefined
      ? { id: 'C9', level: 'error', message: 'pm2 is not available to this user', fix: 'npm i -g pm2 (as the app user), then pm2 startup' }
      : { id: 'C9', level: 'error', message: `pm2 does not run as ${user} with this user's PATH`, fix: `install node, pnpm and pm2 where ${user} can run them (e.g. /usr/local/bin, not under a home directory), then: sudo env PATH=$PATH pm2 startup systemd -u ${user} --hp /home/${user}` }]
  }
  const ours = processes.find((p) => p.name === name)
  findings.push(...await ownEnvFindings(ctx))
  // C3 — `pm2 restart` reuses the directory the process was started in. One
  // started from an old clone kept running old code after every deploy.
  if (ours && ours.cwd !== ctx.dir) {
    findings.push({ id: 'C3', level: 'warning', message: `${name} runs from ${ours.cwd}, not ${ctx.dir}: it will be re-created here, not restarted` })
  }
  // C1 — the port must be free or ours. "Ours" includes the process above
  // even from its old directory: it is about to be replaced.
  const sockets = await listeners(ctx.host)
  const taken = await foreignListener(ctx, sockets, port, ours)
  if (taken) {
    findings.push({
      id: 'C1',
      level: 'error',
      message: `port ${port} (PORT in .env) is already taken by a process that is not ${name} (on ${taken})`,
      fix: 'pick another: put "port": <n> in /etc/basalt/<app>.json, or remove PORT from .env to pick a free one',
    })
  }
  // The same for every extra process (BK-019), each on its own fixed port.
  for (const extra of extraProcesses(ctx.config)) {
    const own = processes.find((p) => p.name === extra.processName)
    const elsewhere = await foreignListener(ctx, sockets, extra.port, own)
    if (elsewhere) {
      findings.push({
        id: 'C1',
        level: 'error',
        message: `port ${extra.port} (runtime.processes "${extra.name}") is already taken by a process that is not ${extra.processName} (on ${elsewhere})`,
        fix: `pick another port for "${extra.name}" in deploy.config.ts`,
      })
    }
  }
  return findings
}

/**
 * The address of a listener on `port` that is not this app's (C1), if any.
 * `ours` is the pm2 process meant to hold the port: from this checkout, or
 * from an old one about to be replaced.
 */
async function foreignListener(ctx: DeployContext, sockets: Awaited<ReturnType<typeof listeners>>, port: number, ours: Pm2Process | undefined): Promise<string | undefined> {
  const user = appUser(ctx)
  const ourDirs = new Set([ctx.dir, ...(ours ? [ours.cwd] : [])])
  for (const listener of sockets.filter((l) => l.port === port)) {
    // `ss -p` names only the deploy user's own processes: the app user's listener shows no
    // pid, and is ours when the app user's pm2 runs the process from this checkout.
    let foreign = listener.pids.length === 0 && !(user !== undefined && ours !== undefined && ourDirs.has(ours.cwd) && ours.status === 'online')
    for (const pid of listener.pids) {
      const cwd = await processCwd(ctx, pid)
      if (cwd === undefined || !ourDirs.has(cwd)) foreign = true
    }
    if (foreign) return listener.address
  }
  return undefined
}

/** A process's working directory; the app user's are read as that user (`/proc/<pid>/cwd` is the owner's only). */
async function processCwd(ctx: DeployContext, pid: number): Promise<string | undefined> {
  const own = await ctx.host.readlink(`/proc/${pid}/cwd`)
  const user = appUser(ctx)
  if (own !== undefined || user === undefined) return own
  const result = await ctx.host.exec('sudo', ['-n', '-u', user, '--', 'readlink', `/proc/${pid}/cwd`], { inheritEnv: false })
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : undefined
}

/**
 * C14 — `pm2({ user })` (BK-U25): the separation the option promises, checked
 * on the server as it is, before every deploy. The deploy user reaches the app
 * user (install's sudoers line); the app user reads the checkout and the
 * `.env`, and can neither read the privileged file nor write the checkout.
 */
export async function userFindings(ctx: DeployContext, user: string): Promise<Finding[]> {
  const findings: Finding[] = []
  const me = ctx.host.env['USER']
  if (me !== undefined && me === user) {
    return [{ id: 'C14', level: 'error', message: `runtime.user is ${user}, the deploy user itself: the app would read everything the deploy holds`, fix: 'run the deploy as another user (the one that owns the checkout), or drop runtime.user' }]
  }
  if (await asAppUser(ctx, user, ['true']) !== 0) {
    return [{ id: 'C14', level: 'error', message: `cannot run commands as ${user} (sudo -n -u ${user}): the user is missing or install has not allowed it`, fix: 'run install-plan, then the root install command it prints' }]
  }
  const fail = (message: string, fix: string) => findings.push({ id: 'C14', level: 'error', message, fix })
  if (await asAppUser(ctx, user, ['test', '-r', join(ctx.dir, 'package.json')]) !== 0) fail(`${user} cannot read the checkout (${ctx.dir})`, `chmod -R o+rX ${ctx.dir} (or give ${user}'s group read access)`)
  for (const path of [ctx.dir, join(ctx.dir, 'package.json'), join(ctx.dir, 'node_modules')]) {
    if (await asAppUser(ctx, user, ['test', '-w', path]) === 0) fail(`${user} can write ${path}: the app could change the code the deploy runs`, `chmod -R go-w ${ctx.dir} (the checkout is the deploy user's)`)
  }
  if (ctx.config.runtime.kind === 'pm2' && ctx.config.runtime.loadEnv !== false) {
    const file = envFile(ctx)
    if ((await ctx.host.exists(file)) && await asAppUser(ctx, user, ['test', '-r', file]) !== 0) fail(`${user} cannot read ${file}: the app would stop at boot`, 'the next env or run gives it to the app user\'s group, 0640')
  }
  const privileged = privilegedFile(ctx)
  if (privileged !== undefined && (await ctx.host.exists(privileged)) && await asAppUser(ctx, user, ['test', '-r', privileged]) === 0) {
    fail(`${user} can read ${privileged} (env.privileged): the app would hold what it must not`, `chmod 600 ${privileged}, owned by the deploy user, in a directory ${user} cannot enter`)
  }
  return findings
}

/**
 * The preload that gives the app its `env.file` (`pm2({ loadEnv })`, default on).
 *
 * pm2 records the environment it is given — in the daemon and, on `pm2 save`,
 * in `~/.pm2/dump.pm2` — so the values must never be in it. Only the file's
 * path is (`BASALT_ENV_FILE`), with this program in `NODE_OPTIONS`. Node runs
 * it before the app's first module, in every node process of the tree: it
 * acts only where pm2 set `pm_id`, which pm2 sets in the processes it manages
 * and not in its own CLI or daemon. There `process.loadEnvFile` fills in what
 * is not exported yet — NODE_ENV, PORT and HOST above still win, as with
 * `--env-file`. A file that cannot be read stops the app with one line, never
 * a boot without its secrets. (`--env-file` itself is not allowed in
 * NODE_OPTIONS, so a preload it is.)
 */
const PRELOAD_SOURCE = [
  'const file=process.env.BASALT_ENV_FILE;',
  'if(file&&process.env.pm_id!==undefined){',
  'try{process.loadEnvFile(file)}',
  'catch(error){process.stderr.write(`[basalt-deploy] env.file ${file} is not readable (${error?.code??error?.message})\\n`);process.exit(1)}',
  '}',
].join('')

/**
 * Zero-downtime (RFC 0012): the app's `listen(PORT)` becomes a listen on its
 * colour's socket — the first listen on that port only, wherever
 * `BASALT_LISTEN_SOCKET` is set (a pm2 process, or a compose colour). The
 * stale socket of an earlier run is removed first; the new one is made 0666:
 * the gate is its directory (2770: the app user, the proxy's group), which
 * also lets the deploy check a container's socket whoever the container runs
 * as. `current.sock` is pointed at it when missing (after a reboot, /run is
 * empty again).
 */
const LISTEN_SOURCE = [
  "import net from 'node:net';import fs from 'node:fs';import path from 'node:path';",
  'const sock=process.env.BASALT_LISTEN_SOCKET,lport=Number(process.env.BASALT_LISTEN_PORT);',
  'if(sock&&lport){',
  'const listen=net.Server.prototype.listen;let taken=false;',
  'net.Server.prototype.listen=function(...args){',
  "const a=args[0];const port=a!==null&&typeof a==='object'?a.port:a;",
  'if(taken||Number(port)!==lport)return listen.apply(this,args);',
  'taken=true;try{fs.unlinkSync(sock)}catch{}',
  "const done=args.find((x)=>typeof x==='function');",
  // BASALT_LISTEN_KEEP_PORT (compose: one container per colour, no clash): the port stays open
  // too, handing its connections to the same server — container healthchecks and `api:3000` keep working.
  "if(process.env.BASALT_LISTEN_KEEP_PORT==='1'){const host=a!==null&&typeof a==='object'?a.host:typeof args[1]==='string'?args[1]:undefined;",
  "const server=this;net.createServer((c)=>server.emit('connection',c)).listen(lport,host)}",
  "this.once('listening',()=>{try{fs.chmodSync(sock,0o666)}catch{}",
  "const cur=path.join(path.dirname(sock),'current.sock');try{fs.lstatSync(cur)}catch{try{fs.symlinkSync(path.basename(sock),cur)}catch{}}});",
  'return done?listen.call(this,{path:sock},done):listen.call(this,{path:sock});',
  '};}',
].join('')

/** `NODE_OPTIONS` splits on spaces: the program travels percent-encoded, as a data: URL. */
export const ENV_PRELOAD = `--import=data:text/javascript,${encodeURIComponent(PRELOAD_SOURCE)}`
export const LISTEN_PRELOAD = `--import=data:text/javascript,${encodeURIComponent(LISTEN_SOURCE)}`

/**
 * What the process is started with: a minimal environment, never the
 * operator's shell (a stray variable there would override the `.env` — dotenv
 * and `--env-file` never overwrite) and never the `.env`'s secrets (`pm2 save`
 * writes the process environment to `~/.pm2/dump.pm2`). The values reach the
 * app through {@link ENV_PRELOAD}: pm2 only ever holds the file's path. With
 * `loadEnv: false` the app reads its environment itself.
 */
export function processEnv(ctx: DeployContext, env: Map<string, string>, listen?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of ['NODE_ENV', 'PORT', 'HOST']) {
    const value = env.get(key)
    if (value !== undefined) out[key] = value
  }
  if (pm2Of(ctx).loadEnv !== false) {
    out['BASALT_ENV_FILE'] = envFile(ctx)
    // NODE_OPTIONS from the file would come too late for node itself: pass it on.
    const own = env.get('NODE_OPTIONS')?.trim()
    out['NODE_OPTIONS'] = own ? `${own} ${ENV_PRELOAD}` : ENV_PRELOAD
  }
  if (listen) {
    Object.assign(out, listen)
    out['NODE_OPTIONS'] = out['NODE_OPTIONS'] ? `${out['NODE_OPTIONS']} ${LISTEN_PRELOAD}` : LISTEN_PRELOAD
  }
  // The deploy user's own pm2 home; the app user's pm2 keeps its own (~<user>/.pm2).
  const pm2Home = ctx.host.env['PM2_HOME']
  if (pm2Home && appUser(ctx) === undefined) out['PM2_HOME'] = pm2Home
  return out
}

/**
 * Starts, restarts or re-creates the process, then every extra process of
 * `runtime.processes` (BK-019) — a release and a rollback both come through
 * here, so they never leave one of them on the other commit's code. Says which.
 */
export async function pm2Release(ctx: DeployContext, env: Map<string, string>): Promise<string> {
  const lines = [await releaseOne(ctx, processName(ctx.config), pm2Of(ctx).script, env)]
  for (const extra of extraProcesses(ctx.config)) {
    // Its own PORT; the `.env` preload never overrides PORT (see processEnv).
    lines.push(await releaseOne(ctx, extra.processName, extra.script, new Map(env).set('PORT', String(extra.port))))
  }
  await must(ctx, ['save'], { cwd: ctx.dir, env: processEnv(ctx, env), inheritEnv: false })
  return lines.join('; ')
}

async function releaseOne(ctx: DeployContext, name: string, script: string, env: Map<string, string>): Promise<string> {
  const options = { cwd: ctx.dir, env: processEnv(ctx, env), inheritEnv: false }
  const ours = (await pm2List(ctx))?.find((p) => p.name === name)
  // pm2 restarts a process with the command it was created with: a process
  // from another checkout, or started for another script (BK-022: the config's
  // `script` changed), is re-created instead — a restart would keep running
  // the old one. When pm2 does not report the args, a restart stays the rule.
  const wanted = `run ${script}`
  const stale = ours === undefined ? undefined : ours.cwd !== ctx.dir ? `it ran from ${ours.cwd}` : ours.args !== undefined && ours.args !== wanted ? `it ran \`${ours.args}\`, not \`${wanted}\`` : undefined
  if (ours && stale) {
    ctx.host.out.info(`pm2 delete ${name} (${stale})`)
    await must(ctx, ['delete', name], options)
  }
  let done: string
  if (ours && !stale) {
    await must(ctx, ['restart', name, '--update-env'], options)
    done = `${name} restarted`
  } else {
    await must(ctx, ['start', ctx.pm, '--name', name, '--cwd', ctx.dir, '--', 'run', script], options)
    done = ours ? `${name} re-created in ${ctx.dir}` : `${name} started`
  }
  return `${done} (${ctx.pm} run ${script}, port ${env.get('PORT') ?? '?'})`
}

async function must(ctx: DeployContext, args: string[], options: { cwd: string; env: Record<string, string>; inheritEnv: boolean }) {
  const result = await pm2Exec(ctx, args, options)
  if (result.code !== 0) throw new DeployError(`pm2 ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim() || result.stdout.trim()}`)
}

/** Zero-downtime: (re)start one colour, from this checkout, listening on its socket. */
export async function pm2StartColour(ctx: DeployContext, env: Map<string, string>, name: string, listen: Record<string, string>): Promise<string> {
  const options = { cwd: ctx.dir, env: processEnv(ctx, env, listen), inheritEnv: false }
  const ours = (await pm2List(ctx))?.find((p) => p.name === name)
  // Delete, then start: `restart` would keep the environment (and directory) it was started with.
  if (ours) await must(ctx, ['delete', name], options)
  await must(ctx, ['start', ctx.pm, '--name', name, '--cwd', ctx.dir, '--', 'run', pm2Of(ctx).script], options)
  return `${name} started (${ctx.pm} run ${pm2Of(ctx).script}, on ${listen['BASALT_LISTEN_SOCKET']})`
}

/** Stop (keep in pm2's list, so `pm2 resurrect` leaves it stopped) or delete a process; save the list. */
export async function pm2Retire(ctx: DeployContext, name: string, how: 'stop' | 'delete'): Promise<boolean> {
  const options = { cwd: ctx.dir, env: processEnv(ctx, new Map()), inheritEnv: false }
  if (!(await pm2List(ctx))?.some((p) => p.name === name)) return false
  await must(ctx, [how, name], options)
  await must(ctx, ['save'], options)
  return true
}
