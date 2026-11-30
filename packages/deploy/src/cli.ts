import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AnswerChannel, askedQuestions, ANSWER_TIMEOUT_SECONDS } from './answers.js'
import { bootstrap } from './bootstrap.js'
import { DETACHED_CHILD_ENV, detach } from './detach.js'
import { childSink, EventWriter, eventOutput, foreignSink, humanReporter, learnSecrets, Redactor, type Reporter } from './events.js'
import { jsonHost, type JsonSession } from './json-host.js'
import { isErrorCode, RUN_ID, type ErrorCode, type EventBody } from './protocol.js'
import { attach, cancel, createRunLog, newRunId, pruneRunLogs } from './runs.js'
import { check } from './check.js'
import { rootNodeProblem } from './checks.js'
import { renderVhost } from './apache.js'
import { readEnv } from './env-step.js'
import { init } from './init.js'
import { resolvePort } from './pm2.js'
import { applyOverrides, DeployConfigError, parseOverrides, validateConfig, vhostName, type DeployConfig } from './config.js'
import { DeployAbortedError, DeployError, detectPackageManager, formatFinding, INSTALL_COMMAND, resolveStateDir, rootInstallCommand, type DeployContext } from './context.js'
import { buildInstallPlan, install, readInstallPlan } from './install-plan.js'
import { untrustedToolPaths, USER_NAME } from './trust.js'
import { VERSION } from './version.js'
import { DeployLockedError } from './lock.js'
import { envValues, parseEnv } from './dotenv.js'
import { nodeHost, type Host } from './host.js'
import { metrics } from './server-metrics.js'
import { notifyCommand } from './notify.js'
import { currentSocket } from './zero.js'
import { auditCommand } from './audit-log.js'
import { approvalsCommand, approveCommand, commitsCommand, drill, envCommand, plan, requestCommand, refuseRoot, rollback, run, SKIPPABLE, status, type ProtocolHooks, type RunOptions, type Skippable } from './pipeline.js'

export const USAGE = `basalt-deploy — deploy this Basalt app on this server (RFC 0006)

As the app user, in the checkout (node node_modules/@basaltkit/deploy/dist/bin.js <command>):
  init --domain=<host> [--tenants=subdomain|none] [--branch=<b>] [--proxy=apache|caddy|none] [--server]
                     writes deploy.config.ts from the project (and, with --server, this server)
  check              the config is valid and types check; no server needed
  plan               what a run would do; changes nothing
  run [--unhold]     fetch, .env, infra, build, backup, migrate, restart, health
                     (--unhold: deploy the commit a rollback held, deliberately)
  env                the .env and the dedicated infra only (first setup)
  rollback [--to=<sha>]   back to the last healthy release (code only); holds the commit it left
  status             the last releases, the process, the lock
  metrics            what the server has left: disk, memory, load, Docker's space;
                     read-only (no lock), safe while a deploy runs
  request [--note=<text>]
                     policy.approval: fetch, pin the branch's tip, ask a second person
  approve <id>       approve someone else's request (another SSH key, an allowed approver)
  approvals          the requests and their state; read-only
  restore-drill [--dump=<file>]
                     restore the newest dump (or the one named) into a scratch database,
                     count its tables, drop it; recorded in the audit log
  audit [--verify] [--format=csv|json] [--since=<date>]
                     the audit log (every release and hold, hash-chained); --verify walks
                     the chain, --format exports to stdout; read-only (no lock)
  notify [--event=<e>]
                     a test message to every notify target (Slack, Teams, webhook);
                     URLs from <state dir>/deploy.env or the environment
  commits --from=<sha> --to=<sha> | --rollback [--to=<sha>]
                     the commits between two releases, or what a rollback would take out
                     of production; read-only (no lock, no fetch)
  install-plan [--out=<file>|-]
                     what install needs, as data (default <state dir>/install-plan.json);
                     prints the root command for install
  vhost [--port=<n>] the Apache vhost install would write, for this checkout and the app's
                     port (stdout): a starting point for apache({ managed: false })
  attach <runId> --json [--from-seq=<n>] [--follow]
                     the events of a run (run/env/rollback --json), from any seq
  cancel <runId> [--first-only]
                     SIGTERM to a detached run (a second cancel stops it at once;
                     --first-only refuses when the run was already cancelled)
  ui                 how to start the local UI — on YOUR machine, never on the server

As root, with a copy of the tool root owns — never the checkout's node_modules:
  cd / && sudo -H npx --yes --package=@basaltkit/deploy@<exact version> -- basalt-deploy <command>
  bootstrap --user=<name> --dir=<checkout> [--dry-run] [--proxy=…] [--swap-gb=<n>] [--no-firewall]
                     a fresh Ubuntu/Debian server, once: Docker, Node, pnpm; as the user
                     pnpm install, env, install-plan; then system packages, swap, ufw, Caddy and install
  install --plan=<file> --user=<name>
                     once per server: state directory, proxy site, env file ownership,
                     the app's missing system packages (apt, after a yes)

Run the app user's commands with \`node\`, not \`pnpm exec\`: pnpm ≥ 12 may rewrite
pnpm-lock.yaml on any command it runs. As root, nothing loads deploy.config.ts.

Exit codes: 0 done · 1 failed (or refused) · 3 another deploy holds the lock · 130 stopped by a signal
  (a second signal ends the process at once: 130/129/143)

Machine mode (RFC 0008): stdout carries NDJSON events only
  --json[=1]          status, metrics, audit, restore-drill, request, approve, approvals, notify, check, plan, run, env, rollback, commits, install-plan, attach, cancel
  --answers=stdin     run/env: answer lines {"v":1,"type":"answer","id":"env.KEY","value":"…"} on stdin
  --answer-timeout=<s>  how long a prompt waits for its answer (1–3600, default 600)
  --detach            run/rollback: in their own session; returns the runId once the lock is held
  --via=ui            recorded as the release's via

Options:
  --config=<file>     default deploy.config.ts
  --overrides=<file>  server-local values, default /etc/basalt/<app>.json
  --allow-root        run an app-user command as root anyway (refused by default)
  --unsafe-tool       let install/bootstrap run from files another user can change (refused by default)
  --actor=<name>      who deploys, recorded with the release (default $BASALT_DEPLOY_ACTOR, else $USER)
  --override=<reason> run: go through the policy's refusals (freeze, window, checks, signature);
                     the reason (≥10 characters) is recorded with the release and notified
  --yes=<app>         run: the typed confirmation policy.confirm asks for
  --skip=<steps>      ${SKIPPABLE.join(', ')} (comma-separated); --no-fetch = --skip=fetch
  -h, --help
`

/**
 * `basalt-deploy ui` (RFC 0009 §3.4): a hint, nothing else. The UI is a
 * separate package that runs on the operator's machine and drives this CLI
 * over ssh; this package gains no listener and no dependency for it.
 */
export const UI_HINT = `The deploy UI runs on YOUR machine, never on the server: it listens on
127.0.0.1 only and drives this server over your own ssh, as the app user.

On your machine (not here, and not in the app's package.json — the deploy
installs devDependencies on the server):

  npx @basaltkit/deploy-ui@<exact version>

It opens your browser. Add a target (ssh destination and this checkout's
directory), check the connection, plan, deploy. See the @basaltkit/deploy-ui
README for its security model.
`

/** Another deploy holds the lock: nothing was done. */
export const EXIT_LOCKED = 3
/** A signal stopped the command at a step boundary. */
export const EXIT_ABORTED = 130

interface Flags {
  command: string
  /** Words after the command (`attach <runId>`). */
  args: string[]
  values: Map<string, string>
  switches: Set<string>
}

function parse(argv: string[]): Flags {
  const values = new Map<string, string>()
  const switches = new Set<string>()
  let command = ''
  const args: string[] = []
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') { switches.add('help'); continue }
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg)
    if (match) {
      if (match[2] === undefined) switches.add(match[1] as string)
      else values.set(match[1] as string, match[2])
      continue
    }
    if (!command) command = arg
    else args.push(arg)
  }
  return { command, args, values, switches }
}

const COMMANDS = ['init', 'check', 'plan', 'run', 'env', 'rollback', 'status', 'metrics', 'audit', 'restore-drill', 'request', 'approve', 'approvals', 'notify', 'commits', 'install-plan', 'vhost', 'install', 'bootstrap', 'attach', 'cancel', 'ui']
/** The commands that take the deploy lock, and so write a run log under --json. */
const LOCKED = new Set(['run', 'env', 'rollback'])

const usage = (message: string, hint?: string) => new DeployError(message, [], 'usage', hint)

/**
 * The files root is about to run: node, and this package's own (its directory
 * and modules). A guard against the mistake — `sudo node node_modules/…` from
 * the checkout, a user's npm cache, an nvm node — not against a tampered
 * copy: every module is already loaded when this runs. The defence is to run
 * a copy only root can change (the pinned `npx` line, or a root-owned global
 * install).
 */
async function assertTrustedTool(host: Host, unsafe: boolean): Promise<void> {
  const dir = dirname(fileURLToPath(import.meta.url))
  const modules = (await host.list(dir)).filter((name) => name.endsWith('.js')).map((name) => join(dir, name))
  const problems = await untrustedToolPaths(host, [process.execPath, dir, ...modules])
  if (problems.length === 0) return
  const message = `root would run files another user can change:\n${problems.map((p) => `      - ${p}`).join('\n')}\n    run a copy root owns: ${rootInstallCommand(VERSION, '<plan>', '<user>').replace(/ install --plan=.*$/, ' <command>')}, or a root-owned global install (sudo npm install -g @basaltkit/deploy@${VERSION}) and a root-owned node`
  if (!unsafe) throw new DeployError(message)
  host.out.warn(`--unsafe-tool: ${message}`)
}

/** `install-plan`: the plan as JSON — to stdout (`--out=-`) or a 0600 file — and the root command that reads it. */
async function writeInstallPlan(host: Host, ctx: DeployContext, cwd: string, out: string | undefined): Promise<number> {
  const plan = await buildInstallPlan(ctx, VERSION)
  const text = `${JSON.stringify(plan, null, 2)}\n`
  if (out === '-') {
    process.stdout.write(text)
    return 0
  }
  const path = out ? resolve(cwd, out) : join(ctx.stateDir, 'install-plan.json')
  await host.mkdir(dirname(path), 0o700)
  await host.writeFile(path, text, 0o600)
  host.out.ok(`install plan written to ${path} (data only: root validates it, never runs your code)`)
  host.out.info(`root will: give ${ctx.stateDir.startsWith('/var/lib/basalt/') ? ctx.stateDir : `/var/lib/basalt/${plan.app}`} to you (0700)${plan.envFiles.length ? `, give ${plan.envFiles.join(', ')} to you (0600)` : ''}${plan.proxy.kind !== 'none' && plan.proxy.managed ? `, write the ${plan.proxy.kind} site for ${plan.domain} → 127.0.0.1:${plan.port}` : ''}`)
  const user = host.env['USER'] && USER_NAME.test(host.env['USER']) ? host.env['USER'] : '<this user>'
  const rootNode = await rootNodeProblem(host)
  if (rootNode) host.out.warn(rootNode)
  host.out.info('then, as an administrator (a pinned copy root owns, never this checkout\'s):')
  host.out.info(`  ${rootInstallCommand(VERSION, path, user)}`)
  host.out.result?.('install-plan', { plan, path, rootCommand: rootInstallCommand(VERSION, path, user) })
  return 0
}

/**
 * `vhost`: the Apache vhost install would write, rendered for this checkout's
 * path and the app's port, on stdout. For an app that keeps its own vhost
 * (`managed: false`): a vhost copied from an example names someone else's
 * checkout (/var/www/…) and port, and the preflight then reports the mismatch
 * only at the first deploy.
 */
async function printVhost(ctx: DeployContext, given: string | undefined): Promise<number> {
  if (ctx.config.proxy?.kind !== 'apache') {
    throw usage(`vhost renders an Apache vhost; this config's proxy is ${ctx.config.proxy?.kind ?? 'none'}`)
  }
  let port: number
  if (given !== undefined) {
    port = Number(given)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw usage(`--port=${given} is not a port`)
  } else {
    port = await resolvePort(ctx, envValues(await readEnv(ctx)))
  }
  // Zero-downtime: the lines to aim at once a release listens on the socket (RFC 0012 §2).
  const zero = ctx.config.runtime.zeroDowntime === true
  process.stdout.write(renderVhost(ctx, port, zero ? { kind: 'socket', path: currentSocket(ctx.config.app) } : { kind: 'tcp', port }))
  ctx.host.out.info(`rendered for ${ctx.dir}, port ${port}, ${ctx.config.domain}: save it as /etc/apache2/sites-available/${vhostName(ctx.config) ?? `${ctx.config.app}.conf`}, then a2ensite and reload`)
  return 0
}

/** Loads deploy.config.ts with the app's own tsx when it has one, else Node's type stripping. */
export async function loadConfig(dir: string, file: string): Promise<DeployConfig> {
  const path = isAbsolute(file) ? file : resolve(dir, file)
  if (/\.[cm]?ts$/.test(path)) {
    try {
      const tsx = createRequire(join(dir, 'package.json')).resolve('tsx/esm/api')
      const api = (await import(pathToFileURL(tsx).href)) as { register?: () => unknown }
      api.register?.()
    } catch {
      // No tsx in the app: Node ≥ 22.18 strips types on its own.
    }
  }
  let loaded: { default?: DeployConfig; config?: DeployConfig }
  try {
    loaded = (await import(pathToFileURL(path).href)) as typeof loaded
  } catch (error) {
    throw new DeployConfigError([`cannot load ${file}: ${(error as Error).message}`])
  }
  const config = loaded.default ?? loaded.config
  if (!config || typeof config !== 'object') throw new DeployConfigError([`${file} must export default defineDeploy({ … })`])
  return config
}

export async function createContext(host: Host, dir: string, config: DeployConfig): Promise<DeployContext> {
  const envPath = resolve(dir, config.env.file ?? '.env')
  const text = await host.readFile(envPath)
  return {
    config,
    dir,
    host,
    pm: await detectPackageManager(host, dir),
    envPath,
    stateDir: await resolveStateDir(host, config, dir),
    // What compose interpolation reads for passEnv in plan, status, rollback.
    ...(text === undefined ? {} : { values: envValues(parseEnv(text)) }),
  }
}

/** The process's own stdin and stdout, which the machine protocol uses (RFC 0008 §3.3). */
export interface CliIO {
  /** stdout as it was before anything replaced `process.stdout.write`. */
  write(text: string): void
  stdin(): AsyncIterable<string | Uint8Array>
  /** Turns writes to `process.stdout` and `process.stderr` into `sink` calls, until the returned function is called. */
  capture(sink: (text: string) => void): () => void
  /** One plain line on stderr: the event writer itself failed. */
  stderr(text: string): void
}

/** Streams whose reader is gone (EPIPE): written to no more. */
const broken = new WeakSet<object>()
const watched = new WeakSet<object>()

export function processIO(stream: NodeJS.WritableStream = process.stdout, input: AsyncIterable<string | Uint8Array> = process.stdin, errors: NodeJS.WritableStream = process.stderr): CliIO {
  const original = stream.write.bind(stream) as (text: string) => boolean
  const originalErrors = errors.write.bind(errors) as (text: string) => boolean
  if (!watched.has(stream)) {
    watched.add(stream)
    // The SSH client gone: never a crash mid-migration; the run log keeps every event.
    stream.on('error', (error: NodeJS.ErrnoException) => { if (error.code === 'EPIPE') broken.add(stream) })
  }
  return {
    write(text) {
      if (broken.has(stream)) return
      try {
        original(text)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') throw error
        broken.add(stream)
      }
    },
    stdin: () => input,
    capture(sink) {
      // stderr too: a UI may show it, and the config's console.error is as foreign as its console.log.
      const targets = stream === errors ? [stream] : [stream, errors]
      const previous = targets.map((target) => target.write)
      for (const target of targets) {
        target.write = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown) => {
          sink(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
          const done = typeof encoding === 'function' ? encoding : callback
          if (typeof done === 'function') queueMicrotask(() => (done as () => void)())
          return true
        }) as typeof target.write
      }
      return () => { targets.forEach((target, i) => { target.write = previous[i] as typeof target.write }) }
    },
    // The stream as it was before capture: the writer's own failure is never a foreign event.
    stderr: (text) => {
      try {
        originalErrors(text)
      } catch {
        // Nobody reads stderr any more: nothing else to tell.
      }
    },
  }
}

export async function main(argv: string[], host: Host = nodeHost(), cwd: string = process.cwd(), io: CliIO = processIO()): Promise<number> {
  const flags = parse(argv)
  if (flags.switches.has('json') || flags.values.has('json')) return machine(flags, host, cwd, io)
  if (flags.switches.has('help') || !flags.command || flags.command === 'help') {
    process.stdout.write(USAGE)
    return flags.command && flags.command !== 'help' ? 1 : 0
  }
  return terminal(flags, host, cwd)
}

/** What a `--json` session adds to a command (RFC 0008). */
interface Machine {
  json: JsonSession
  writer: EventWriter
  io: CliIO
  /** A detached child (`--run-id` with the marker): its stdout is its run log. */
  child: boolean
  channel?: AnswerChannel
  /**
   * The redactor learns the config's `.env` files (the default `.env` while
   * no config is known), then the config's held output goes out. Called once
   * the config is loaded, and before any error is reported.
   */
  secretsKnown(config?: DeployConfig): Promise<void>
}

/** The largest `.env` the redactor reads before the config's own read (createContext). */
const MAX_ENV_BYTES = 1024 * 1024

/** `--json`: hello first, done last, nothing else on stdout. */
async function machine(flags: Flags, base: Host, cwd: string, io: CliIO): Promise<number> {
  const redactor = new Redactor()
  const given = flags.values.get('run-id')
  const child = given !== undefined && RUN_ID.test(given) && base.env[DETACHED_CHILD_ENV] === '1' && (flags.command === 'run' || flags.command === 'rollback')
  const runId = child ? given : LOCKED.has(flags.command) && !flags.switches.has('detach') ? newRunId(base) : undefined
  const writer = new EventWriter({
    now: () => base.now(),
    stdout: (line) => io.write(line),
    redactor,
    ...(runId ? { runId } : {}),
    stdoutIsRunLog: child,
    expectRunLog: Boolean(runId) && !child,
    onFailure: (message) => io.stderr(`${message}\n`),
  })
  writer.emit({
    type: 'hello', tool: '@basaltkit/deploy', version: VERSION, protocol: 1, command: flags.command, pid: base.pid(), host: base.hostname(),
    ...(child || flags.switches.has('detach') ? { detached: true as const } : {}),
  })
  const timeout = Number(flags.values.get('answer-timeout'))
  const json = jsonHost(base, writer, redactor, { answerTimeoutMs: (Number.isInteger(timeout) && timeout >= 1 && timeout <= 3600 ? timeout : ANSWER_TIMEOUT_SECONDS) * 1000 })
  // The secrets the deploy was started with (a token in its environment), known before anything runs.
  json.learn(Object.entries(base.env).filter((pair): pair is [string, string] => typeof pair[1] === 'string'))
  // deploy.config.ts runs in this process: what it prints is data, never an event —
  // and held until the redactor knows the .env it may print from.
  const foreign = foreignSink(writer, () => json.output.current)
  const restore = io.capture((text) => foreign.write(text))
  const learnt = new Set<string>()
  const state: Machine = {
    json, writer, io, child,
    async secretsKnown(config) {
      for (const path of envFilesOf(config, cwd)) {
        if (learnt.has(path)) continue
        learnt.add(path)
        const text = await readEnvForRedactor(base, path)
        if (text !== undefined) json.learn(envValues(parseEnv(text)), config)
      }
      foreign.release()
    },
  }
  let code: number
  try {
    code = await session(flags, json.host, cwd, writer, state)
  } finally {
    foreign.end()
    // No answer is read once the command is over: a late one never becomes an event after `done`.
    state.channel?.finish()
    restore()
  }
  // attach ends with the run's own exit code; the run's error is in what it replayed.
  if (code !== 0 && !writer.last.error && flags.command !== 'attach') writer.emit(outcomeError(flags.command, writer))
  writer.emit({ type: 'done', exitCode: code })
  writer.close()
  return code
}

/** The `.env` files a config names (`.env` while none is known, or one that does not validate). */
function envFilesOf(config: DeployConfig | undefined, cwd: string): string[] {
  const env = (config as { env?: { file?: unknown; mirror?: unknown } } | undefined)?.env
  const file = typeof env?.file === 'string' ? env.file : '.env'
  const mirrors = Array.isArray(env?.mirror) ? env.mirror.filter((m): m is string => typeof m === 'string') : []
  return [file, ...mirrors].map((f) => resolve(cwd, f))
}

/** A `.env` for the redactor only: through its links, a regular file, at most 1 MiB; never an error. */
async function readEnvForRedactor(host: Host, path: string): Promise<string | undefined> {
  try {
    const real = await host.realpath(path)
    return real === undefined ? undefined : await host.readPlainFile(real, MAX_ENV_BYTES)
  } catch {
    return undefined
  }
}

/** A command that ended non-zero without throwing says why, with a code (the terminal already read it). */
function outcomeError(command: string, writer: EventWriter): EventBody {
  const result = writer.last.result as { data?: { note?: string; findings?: Array<{ level: string }> } } | undefined
  switch (command) {
    case 'run':
    case 'rollback':
      return { type: 'error', code: 'release-failed', message: result?.data?.note ?? `${command} did not end with a healthy release` }
    case 'plan':
      return { type: 'error', code: 'preflight', message: 'plan: the problems above would stop a run' }
    default:
      return { type: 'error', code: 'failed', message: `${command} failed` }
  }
}

/** The flags that only make sense together (RFC 0008 §3.2); refused before anything runs. */
function checkFlags(flags: Flags, json: boolean, env: Host['env']): void {
  const via = flags.values.get('via')
  if (via !== undefined && via !== 'ui') throw usage('--via takes only ui')
  for (const name of ['override', 'yes']) {
    if ((flags.values.has(name) || flags.switches.has(name)) && flags.command !== 'run') throw usage(`--${name}=<…> is an option of run`)
    if (flags.switches.has(name)) throw usage(`--${name} needs a value: --${name}=<…>`)
  }
  if ((flags.switches.has('first-only') || flags.values.has('first-only')) && (flags.command !== 'cancel' || flags.values.has('first-only'))) throw usage('--first-only is a switch of cancel')
  const protocolOnly = ['answers', 'answer-timeout', 'detach', 'from-seq', 'follow', 'run-id']
  if (!json) {
    for (const name of protocolOnly) if (flags.values.has(name) || flags.switches.has(name)) throw usage(`--${name} needs --json`)
    if (flags.command === 'attach') throw usage('attach speaks only --json: its output is the run\'s events')
    if (flags.command === 'cancel' && !flags.args[0]) throw usage('cancel <runId>')
    return
  }
  const version = flags.values.get('json')
  if (version !== undefined && version !== '1') throw new DeployError(`--json=${version}: this basalt-deploy ${VERSION} speaks protocol 1`, [], 'protocol-version')
  const { command } = flags
  if (command === 'init' || command === 'install' || command === 'bootstrap' || command === 'ui' || command === 'vhost') {
    const why = command === 'init' ? 'it writes code into the checkout' : command === 'ui' ? 'it only prints how to start the local UI, which runs on the operator\'s machine' : command === 'vhost' ? 'its output is the vhost file itself' : 'root\'s confirmations are the control, never a pipe'
    throw new DeployError(`${command} does not speak --json: ${why}`, [], 'unsupported')
  }
  if (flags.switches.has('help') || !command || !COMMANDS.includes(command)) throw usage(command && !flags.switches.has('help') ? `unknown command "${command}"` : 'a command is needed', 'basalt-deploy --help lists them')
  if (flags.switches.has('answers') || (flags.values.has('answers') && flags.values.get('answers') !== 'stdin')) throw usage('--answers takes only stdin')
  if (flags.values.has('answers') && command !== 'run' && command !== 'env') throw usage(`${command} asks nothing: --answers is for run and env`)
  if (flags.values.has('answer-timeout') || flags.switches.has('answer-timeout')) {
    if (!flags.values.has('answers')) throw usage('--answer-timeout needs --answers=stdin')
    if (!/^\d{1,4}$/.test(flags.values.get('answer-timeout') ?? '') || Number(flags.values.get('answer-timeout')) < 1 || Number(flags.values.get('answer-timeout')) > 3600) throw usage('--answer-timeout takes 1 to 3600 seconds')
  }
  if ((flags.switches.has('detach') || flags.values.has('detach')) && command !== 'run' && command !== 'rollback') throw usage(`${command} does not detach: only run and rollback`)
  if ((flags.values.has('from-seq') || flags.switches.has('follow')) && command !== 'attach') throw usage('--from-seq and --follow are for attach')
  if (flags.values.has('from-seq') && !/^\d{1,15}$/.test(flags.values.get('from-seq') ?? '')) throw usage('--from-seq takes a whole number')
  if (flags.values.has('run-id') || flags.switches.has('run-id')) {
    if (env[DETACHED_CHILD_ENV] !== '1') throw usage('--run-id is set by run --detach, never by hand')
    if (!RUN_ID.test(flags.values.get('run-id') ?? '') || (command !== 'run' && command !== 'rollback') || flags.switches.has('detach')) throw usage('--run-id is malformed or misplaced')
  }
  if (command === 'install-plan' && flags.values.get('out') === '-') throw usage('install-plan --json: the plan is in the result event, not on stdout (--out=- is refused)')
  if ((command === 'attach' || command === 'cancel') && !flags.args[0]) throw usage(`${command} <runId>`)
  if (command === 'approve' && !/^[0-9a-f]{12}$/.test(flags.args[0] ?? '')) throw usage('approve <id>: the 12 hex digits approvals lists')
  if (flags.values.has('note') && command !== 'request') throw usage('--note is an option of request')
}

const SHA = /^[0-9a-f]{7,40}$/

/** `commits`: two shas, or `--rollback` with the `--to` a rollback would take. */
function commitsRequest(flags: Flags): { from: string; to: string } | { rollback: true; to?: string } {
  const sha = (name: string) => {
    const value = flags.values.get(name)
    if (value !== undefined && !SHA.test(value)) throw usage(`--${name}=${value}: a commit sha (7 to 40 lowercase hex digits)`)
    return value
  }
  const from = sha('from')
  const to = sha('to')
  if (flags.values.has('rollback')) throw usage('--rollback is a switch: commits --rollback [--to=<sha>]')
  if (flags.switches.has('rollback')) {
    if (from !== undefined) throw usage('commits --rollback takes no --from: it starts from what is deployed')
    return { rollback: true, ...(to === undefined ? {} : { to }) }
  }
  if (from === undefined || to === undefined) throw usage('commits --from=<sha> --to=<sha>, or commits --rollback [--to=<sha>]')
  return { from, to }
}

/** The flags a detached child gets again — never an answer. */
function forwarded(flags: Flags): string[] {
  const out: string[] = []
  for (const name of ['actor', 'via', 'skip', 'to', 'config', 'overrides', 'override', 'yes']) {
    const value = flags.values.get(name)
    if (value !== undefined) out.push(`--${name}=${value}`)
  }
  for (const name of ['unhold', 'no-fetch', 'allow-root']) if (flags.switches.has(name)) out.push(`--${name}`)
  if (flags.values.has('answers')) out.push('--answers=stdin')
  return out
}

/** One command, as the terminal and the protocol both run it; `reporter` says how it ended. */
async function session(flags: Flags, host: Host, cwd: string, reporter: Reporter, machine?: Machine, runLog?: TerminalRunLog): Promise<number> {
  /** The config as far as it loaded: which `.env` the redactor reads before an error is reported. */
  let loaded: DeployConfig | undefined
  try {
    checkFlags(flags, machine !== undefined, host.env)
    const skip: Skippable[] = []
    for (const name of (flags.values.get('skip') ?? '').split(',').filter(Boolean)) {
      if (!(SKIPPABLE as readonly string[]).includes(name)) throw usage(`--skip=${name}: only ${SKIPPABLE.join(', ')} can be skipped`)
      skip.push(name as Skippable)
    }
    if (flags.switches.has('no-fetch')) skip.push('fetch')
    // A hint: no config, no server state, nothing spawned.
    if (flags.command === 'ui') {
      process.stderr.write(UI_HINT)
      return 0
    }

    const file = flags.values.get('config') ?? 'deploy.config.ts'
    // Root's commands: never deploy.config.ts, never the checkout's code.
    if (flags.command === 'bootstrap' || flags.command === 'install') {
      if (host.uid() === 0) await assertTrustedTool(host, flags.switches.has('unsafe-tool'))
      if (flags.command === 'install') {
        const planPath = flags.values.get('plan')
        if (!planPath) {
          throw new DeployError(`install reads a plan, never deploy.config.ts: as the app user, in the checkout, run \`${INSTALL_COMMAND}\` — it writes the plan and prints the root command`)
        }
        if (!isAbsolute(planPath)) throw new DeployError('--plan takes an absolute path')
        return await install(host, await readInstallPlan(host, planPath), flags.values.get('user') ?? host.env['SUDO_USER'])
      }
      const proxy = flags.values.get('proxy')
      if (proxy !== undefined && proxy !== 'apache' && proxy !== 'caddy' && proxy !== 'none') throw new DeployError('--proxy is apache, caddy or none')
      const swap = flags.values.get('swap-gb')
      if (swap !== undefined && !/^\d{1,2}$/.test(swap)) throw new DeployError('--swap-gb takes a whole number of GB')
      // Never the working directory: root's commands run from `cd /`, and bootstrap may chown -R it.
      const dirFlag = flags.values.get('dir')
      if (!dirFlag || !isAbsolute(dirFlag)) throw new DeployError('bootstrap needs --dir=<checkout>, an absolute path (the app user\'s clone of the app) — it is never taken from the working directory')
      return await bootstrap(host, dirFlag, {
        user: flags.values.get('user') ?? host.env['SUDO_USER'],
        ...(proxy ? { proxy } : {}),
        ...(swap === undefined ? {} : { swapGb: Number(swap) }),
        ...(flags.switches.has('no-firewall') ? { firewall: false } : {}),
        dryRun: flags.switches.has('dry-run'),
      }, VERSION)
    }
    // Every command below loads deploy.config.ts — code the app user can
    // change. As root that would be the app user's code running as root.
    const allowRoot = flags.switches.has('allow-root')
    refuseRoot(host, flags.command, allowRoot)
    if (flags.command === 'init') {
      const written = await init(host, cwd, flags.values, flags.switches)
      if (written !== 0) return written
      const created = validateConfig(await loadConfig(cwd, file))
      return await check(host, cwd, file, created)
    }
    let config = await loadConfig(cwd, file)
    loaded = config
    validateConfig(config)
    await machine?.secretsKnown(config)
    if (flags.command === 'check') return await check(host, cwd, file, config)
    const overridesPath = flags.values.get('overrides') ?? `/etc/basalt/${config.app}.json`
    const overrides = await host.readFile(overridesPath)
    if (overrides !== undefined) config = validateConfig(applyOverrides(config, parseOverrides(overrides, overridesPath)))
    loaded = config
    if (machine) {
      await machine.secretsKnown(config)
      prepareMachine(machine, flags, config, cwd)
    }
    const ctx = await createContext(host, cwd, config)
    // A locked command from a terminal writes its run log too (0.13.2): the UI attaches to it.
    if (runLog && LOCKED.has(flags.command)) await runLog.open(ctx, config, cwd)
    const via = flags.values.get('via') === 'ui' ? { via: 'ui' as const } : {}
    const policy = {
      ...(flags.values.has('override') ? { override: flags.values.get('override') as string } : {}),
      ...(flags.values.has('yes') ? { yes: flags.values.get('yes') as string } : {}),
    }
    const actor = { ...(flags.values.has('actor') ? { actor: flags.values.get('actor') as string } : {}), allowRoot, ...via, ...policy, ...(runLog?.opened ? { runId: runLog.runId } : {}) }
    const detaching = machine !== undefined && flags.switches.has('detach')
    const options: RunOptions = { ...actor, ...(machine && LOCKED.has(flags.command) && !detaching ? { protocol: await protocolHooks(machine, ctx) } : {}) }
    const detachRequest = (command: 'run' | 'rollback') => ({
      command, forward: forwarded(flags), ...(machine?.channel ? { answers: machine.channel } : {}),
      execPath: process.execPath, binPath: fileURLToPath(new URL('./bin.js', import.meta.url)),
    })

    switch (flags.command) {
      case 'plan': return await plan(ctx, { skip })
      case 'run':
        if (detaching) return await detach(ctx, detachRequest('run'), reporter)
        return await run(ctx, { ...options, skip, unhold: flags.switches.has('unhold') })
      case 'env': return await envCommand(ctx, options)
      case 'rollback':
        if (detaching) return await detach(ctx, detachRequest('rollback'), reporter)
        return await rollback(ctx, flags.values.get('to'), options)
      case 'status': return await status(ctx)
      case 'metrics': return await metrics(ctx)
      case 'notify': return await notifyCommand(ctx, flags.values.get('event'))
      case 'restore-drill': return await drill(ctx, flags.values.get('dump'), actor)
      case 'request': return await requestCommand(ctx, flags.values.get('note'), actor)
      case 'approve': return await approveCommand(ctx, flags.args[0], actor)
      case 'approvals': return await approvalsCommand(ctx)
      case 'audit': {
        const format = flags.values.get('format')
        if (format !== undefined && format !== 'csv' && format !== 'json') throw usage('--format takes csv or json')
        if (format !== undefined && machine) throw usage('--format writes an export to stdout: not with --json (the result carries the entries)')
        return await auditCommand(ctx, {
          verify: flags.switches.has('verify'), ...(format ? { format } : {}),
          ...(flags.values.has('since') ? { since: flags.values.get('since') as string } : {}),
          write: (text) => { process.stdout.write(text) },
        })
      }
      case 'commits': return await commitsCommand(ctx, commitsRequest(flags))
      case 'install-plan': return await writeInstallPlan(host, ctx, cwd, flags.values.get('out'))
      case 'vhost': return await printVhost(ctx, flags.values.get('port'))
      case 'attach': {
        const runId = flags.args[0] as string
        const exit = await attach(host, ctx.stateDir, runId, {
          fromSeq: Number(flags.values.get('from-seq') ?? 0),
          follow: flags.switches.has('follow'),
          emit: (event) => reporter.emit({ type: 'event', event }),
        })
        if (exit !== undefined) return exit
        host.out.info(`run ${runId} is still running: attach --follow waits for its end`)
        return 0
      }
      case 'cancel': {
        const runId = flags.args[0] as string
        const sent = await cancel(host, ctx.stateDir, runId, { firstOnly: flags.switches.has('first-only') })
        host.out.ok(`SIGTERM sent to run ${runId} (pid ${sent.pid})${sent.second ? ' — the second one: it stops at once, mid-step, and leaves a stale lock' : ' — it stops at the next safe point'}`)
        host.out.result?.('cancel', { runId, pid: sent.pid, signal: 'SIGTERM', second: sent.second })
        return 0
      }
      default:
        host.out.error(`unknown command "${flags.command}"`)
        process.stdout.write(USAGE)
        return 1
    }
  } catch (error) {
    // A config that failed to load may quote a .env value in its error: the redactor reads the .env first.
    await machine?.secretsKnown(loaded)
    return reportError(error, reporter, host.env['BASALT_DEBUG'] !== undefined && host.env['BASALT_DEBUG'] !== '')
  }
}

/** The config is known: the redactor learns its secret keys, the answers start being read. */
function prepareMachine(machine: Machine, flags: Flags, config: DeployConfig, cwd: string): void {
  machine.json.watchEnv(config, cwd)
  if (!flags.values.has('answers') || machine.channel) return
  const channel = new AnswerChannel(askedQuestions(config.env.ask as Record<string, { secret: boolean }> | undefined), (key, value) => machine.json.secret(key, value))
  channel.start(machine.io.stdin())
  machine.json.useAnswers(channel)
  machine.channel = channel
}

/** A locked command under --json: its run log, the answers checked before the lock, retention after it. */
async function protocolHooks(machine: Machine, ctx: DeployContext): Promise<ProtocolHooks> {
  const { writer, channel, child } = machine
  const runId = writer.runId
  if (runId && !child) {
    if (ctx.host.createLog) machine.writer.attachLog((await createRunLog(ctx.host, ctx.stateDir, runId)).handle)
    else writer.dropBacklog()
  }
  return {
    ...(runId ? { runId } : {}),
    beforeLock: async () => {
      // A detached child's answers are complete (the parent closed its stdin); an attended run's may still come.
      if (channel) await (child ? channel.drain() : channel.settle())
    },
    afterLock: async () => {
      if (runId && ctx.host.readFileRange) await pruneRunLogs(ctx.host, ctx.stateDir, runId)
    },
    afterAnswers: () => {
      // A bad line that arrived after the lock and found no prompt still fails, before the .env is written.
      channel?.throwIfFatal()
      for (const key of channel?.finish() ?? []) ctx.host.out.warn(`the answer for ${key} was not needed (already in the .env, or given by the environment): dropped`)
    },
  }
}

/** Every failure, as an `error` event and its exit code — the terminal shows the message, as it always did. */
function reportError(error: unknown, reporter: Reporter, debug: boolean): number {
  // Distinct codes a wrapper (cron, CI) can act on: 3 = another deploy holds the lock.
  if (error instanceof DeployLockedError) {
    reporter.emit({ type: 'error', code: 'locked', message: error.message, ...(error.holder ? { holder: error.holder } : {}) })
    return EXIT_LOCKED
  }
  if (error instanceof DeployAbortedError) {
    reporter.emit({ type: 'error', code: 'aborted', message: error.message })
    return EXIT_ABORTED
  }
  if (error instanceof DeployError) {
    const code: ErrorCode = error.code && isErrorCode(error.code) ? error.code : 'failed'
    reporter.emit({
      type: 'error', code, message: error.message,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.findings.length ? { findings: error.findings } : {}),
    })
    return 1
  }
  if (error instanceof DeployConfigError) {
    reporter.emit({ type: 'error', code: 'config', message: error.message })
    return 1
  }
  // Anything else is a bug or an environment we did not foresee: say what
  // failed, keep the stack for BASALT_DEBUG=1.
  reporter.emit({ type: 'error', code: 'unexpected', message: `unexpected: ${(error as Error).message ?? String(error)}` })
  if (debug) reporter.emit({ type: 'log', stream: 'tool', level: 'info', text: (error as Error).stack ?? '', redacted: false })
  return 1
}

/** What a terminal session hands `session` so a locked command also writes its run log. */
interface TerminalRunLog {
  runId: string
  opened: boolean
  open(ctx: DeployContext, config: DeployConfig, cwd: string): Promise<void>
}

/**
 * A command from a terminal (0.13.2): printed as always, and — for `run`,
 * `env` and `rollback` — written to a run log as well, with a runId in the
 * lock, exactly as `--json` writes it. The deploy UI then follows a deploy
 * started by hand, by cron or in CI, not only its own. The log holds what
 * the deploy reports (steps, lines, findings, the result), the `.env`'s
 * values redacted; a tool's streamed output stays on the terminal only.
 */
async function terminal(flags: Flags, host: Host, cwd: string): Promise<number> {
  const console_ = humanReporter(host.out)
  if (!LOCKED.has(flags.command) || !host.createLog) return session(flags, host, cwd, console_)
  const runId = newRunId(host)
  const redactor = new Redactor()
  const writer = new EventWriter({ now: () => host.now(), stdout: () => {}, redactor, runId, expectRunLog: true, onFailure: (message) => host.out.warn(message) })
  writer.emit({ type: 'hello', tool: '@basaltkit/deploy', version: VERSION, protocol: 1, command: flags.command, pid: host.pid(), host: host.hostname() })
  const file = eventOutput(writer)
  const screen = host.out
  const out: Host['out'] = {
    // The lock is a step for a program only: the terminal never showed it.
    step: (title, id) => { if (id !== 'lock') screen.step(title, id); file.step(title, id) },
    info: (m) => { screen.info(m); file.info(m) },
    ok: (m) => { screen.ok(m); file.ok(m) },
    warn: (m) => { screen.warn(m); file.warn(m) },
    error: (m) => { screen.error(m); file.error(m) },
    stepEnd: (id, status, ms) => file.stepEnd(id, status, ms),
    finding: (f) => { (f.level === 'error' ? screen.error : screen.warn)(formatFinding(f)); file.finding(f) },
    result: (command, data) => file.result(command, data),
  }
  // A tool's streamed output (a build, compose up): on the terminal as it comes, and into the
  // run log line by line, as a --json run captures it. The tool then sees pipes, not a TTY.
  const exec: Host['exec'] = async (command, args, options = {}) => {
    if (options.env) learnSecrets(redactor, Object.entries(options.env), config)
    if (!runLog.opened || !options.stream || options.onOutput || options.interactive) return host.exec(command, args, options)
    const sink = childSink(writer, basename(command), file.current)
    try {
      return await host.exec(command, args, {
        ...options,
        onOutput: (text, stream) => {
          if (stream === 'stdout') process.stdout.write(text)
          else process.stderr.write(text)
          sink.push(text, stream)
        },
      })
    } finally {
      sink.end()
    }
  }
  let config: DeployConfig | undefined
  const teed = new Proxy(host, {
    get(target, property) {
      if (property === 'out') return out
      if (property === 'exec') return exec
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })
  const runLog: TerminalRunLog = {
    runId,
    opened: false,
    async open(ctx, loaded, dir) {
      config = loaded
      // The app's name is everywhere in the output and never a secret — even when a key holds it
      // (an S3 access key that defaulted to it): as --json does (json-host watchEnv).
      redactor.allow(loaded.app)
      learnSecrets(redactor, Object.entries(host.env).filter((pair): pair is [string, string] => typeof pair[1] === 'string'), loaded)
      for (const path of envFilesOf(loaded, dir)) {
        const text = await readEnvForRedactor(host, path)
        if (text !== undefined) learnSecrets(redactor, envValues(parseEnv(text)), loaded)
      }
      try {
        writer.attachLog((await createRunLog(host, ctx.stateDir, runId)).handle)
        this.opened = true
        if (host.readFileRange) await pruneRunLogs(host, ctx.stateDir, runId).catch(() => undefined)
      } catch (error) {
        // The deploy goes on without its log: the terminal is still there.
        screen.warn(`no run log for the deploy UI: ${(error as Error).message}`)
        writer.dropBacklog()
      }
    },
  }
  const reporter: Reporter = { emit(event) { console_.emit(event); if (runLog.opened && event.type === 'error') writer.emit(event) } }
  const code = await session(flags, teed, cwd, reporter, undefined, runLog)
  if (!runLog.opened) return code
  if (code !== 0 && !writer.last.error) writer.emit(outcomeError(flags.command, writer))
  writer.emit({ type: 'done', exitCode: code })
  writer.close()
  return code
}
