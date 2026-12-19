import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { diskFindings } from './server-metrics.js'
import { collectEnvironment, environmentLine } from './environment.js'
import { apachePreflight } from './apache.js'
import { caddyPreflight } from './caddy.js'
import { backupDatabase, backupDir, backupPlaceFindings, restoreCommand, latestDump, offsiteCopy, restoreDrill, verifyDump } from './backup.js'
import { lockfileFindings, tlsFindings, toolingFindings } from './checks.js'
import { composeBuild, composeEnv, composeHealthy, composeOf, composePreflight, composeRelease, composeStatus, logFindings, pruneImages, colourService, composeStartColour, composeStopService, composeZeroFindings } from './compose.js'
import { definedEntries, extraProcesses, isBranchName, processName, REMOTE_NAME, vhostName } from './config.js'
import { DeployAbortedError, DeployError, errors, report, throwIfAborted, type AbortState, type DeployContext, type Finding } from './context.js'
import { checkSchema, coercionFindings, policyFindings } from './env-check.js'
import { allValues, answerQuestions, describeEnv, envFile, envModeFindings, mirrorFindings, planEnv, privilegedFindings, readEnv, secureEnvModes, shareWithApp, syntaxFindings, writeEnv, type EnvPlan } from './env-step.js'
import { envValues } from './dotenv.js'
import { applyInfra, describeInfra, dockerPostgres, maintainServices, planInfra, type InfraPlan } from './infra.js'
import { appRoleOf, describeServices, dumpContainer, dumpUrlKey, externalOf, externalPostgres, grantTenantSchemas } from './services.js'
import { pm2List, pm2Preflight, pm2Release, resolvePort, pm2Retire, pm2StartColour } from './pm2.js'
import { activeColour, colourName, currentSocket, drainSeconds, listenEnv, other, proxiedSockets, requireSocketDir, socketDirProblem, socketPath, switchTo, zeroDowntime, type Colour, proxyUsesSocket } from './zero.js'
import { approvalFor, approvalsResult, approveRequest, consumeRequest, createRequest, listRequests } from './approval.js'
import type { AppLinks, ApprovalRequest } from './protocol.js'
import { appendAudit, sshKeyFingerprint } from './audit-log.js'
import { applyOverride, checkOverride, commitFindings, confirmDeploy, timeFindings } from './policy.js'
import { notifyQuietly, releasePayload } from './notify.js'
import { clearHold, migrationNames, readHold, readReleases, recordRelease, rollbackTarget, writeHold, type Release } from './state.js'
import { commitRange, commitSubjects, incomingCommits, remoteSource, resolveCommit } from './commits.js'
import { acquireLock, describeHolder, readLock } from './lock.js'
import { auditOf } from './audit.js'
import { questionDescriptors } from './env-step.js'
import type { Commits, CommitsResult, EnvResult, RunResult, StatusResult, StepId, StepStatus } from './protocol.js'
import { activeRun, lastRun } from './runs.js'
import { describeSystem, packageStatus, systemFindings, type PackageStatus } from './system.js'

/**
 * The pipeline (RFC 0006 §4): preflight → fetch → env → infra → build →
 * validate → backup → migrate → release → proxy → health → record.
 *
 * Nothing that runs changes before `release`. A failure up to `migrate` puts
 * the code on disk back (a PM2 crash-restart must not pick up half a deploy);
 * a failure at `release`/`health` rolls the code back and restarts it.
 */

export type Skippable = 'fetch' | 'backup' | 'tls' | 'disk'
export const SKIPPABLE: readonly Skippable[] = ['fetch', 'backup', 'tls', 'disk']

export interface RunOptions {
  skip?: Skippable[]
  /** Who runs it, for the lock and the release record. Default `$USER`. */
  actor?: string
  /** Deploy the commit a manual rollback left (the hold), deliberately. */
  unhold?: boolean
  /**
   * Run as root anyway. Refused by default: a deploy as root builds and runs
   * the app's code (and deploy.config.ts) as root, and leaves root-owned files
   * the app user can no longer replace.
   */
  allowRoot?: boolean
  /** `--via=ui`: recorded as the audit's `via` (RFC 0008 §8.6). */
  via?: 'ui'
  /** `--override=<reason>`: the policies' errors become warnings; recorded with the release and notified (RFC 0011 §2). */
  override?: string
  /** `--yes=<app>`: the typed confirmation `policy.confirm` asks for, given up front. */
  yes?: string
  /** Set by the CLI under `--json` (RFC 0008); never by a config. */
  protocol?: ProtocolHooks
  /** A terminal run's own run log (0.13.2): its id goes into the lock, so the UI can attach. */
  runId?: string
}

export interface ProtocolHooks {
  /** Written into the lock holder: what `attach` and `cancel` name. */
  runId?: string
  /** Before the lock: the answers sent up front are checked (a bad one fails here, nothing changed). */
  beforeLock?: () => Promise<void>
  /** Right after the lock is taken (run-log retention). */
  afterLock?: () => Promise<void>
  /** The `.env` questions are done: no answer is read after this. */
  afterAnswers?: () => void
}

/** run, env and rollback are the app user's (RFC 0006 §11.4): never root unless asked. */
export function refuseRoot(host: DeployContext['host'], command: string, allowRoot = false): void {
  if (host.uid() !== 0 || allowRoot) return
  throw new DeployError(`${command} runs as the app user, not root: it builds and runs the app's code. Run it as that user (sudo -u <user> -H …), or pass --allow-root if this server really has no other`, [], 'refused-root')
}

/**
 * Never a credential prompt: one in the middle of a deploy hangs cron and CI,
 * and interrupts a person half-way. With nobody to answer, git fails instead.
 */
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }

async function git(ctx: DeployContext, args: string[], options: { noPrompt?: boolean } = {}): Promise<string> {
  const result = await ctx.host.exec('git', args, { cwd: ctx.dir, ...(options.noPrompt ? { env: NO_PROMPT } : {}) })
  if (result.code !== 0) throw new DeployError(`git ${args[0]} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

/**
 * The remote and branch a deploy fetches, checked again here (a config built
 * in code may skip validateConfig): each reaches git as an argument, and a
 * name starting with `-` would be an option (`--upload-pack=<cmd>`). The
 * fetch names both refs in full, after `--`.
 */
export function gitTarget(ctx: DeployContext): { remote: string; branch: string; head: string; tracking: string } {
  const remote = ctx.config.remote ?? 'origin'
  const branch = ctx.config.branch ?? 'main'
  if (!REMOTE_NAME.test(remote)) throw new DeployError(`remote "${remote}" is not a git remote name`)
  if (!isBranchName(branch)) throw new DeployError(`branch "${branch}" is not a plain git branch name`)
  return { remote, branch, head: `refs/heads/${branch}`, tracking: `refs/remotes/${remote}/${branch}` }
}

/**
 * The fetch: both refs in full, after `--`, and forced (`+`) — like the
 * remote's default refspec. A branch rewritten upstream (the usual fix after
 * a rollback) must still reach the tracking ref; the `merge --ff-only` that
 * follows is what refuses history rewritten under the checkout.
 */
export const fetchArgs = (target: { remote: string; head: string; tracking: string }) => ['fetch', '--quiet', '--', target.remote, `+${target.head}:${target.tracking}`]

async function step<T>(ctx: DeployContext, id: StepId, run: () => Promise<T>, title: string = id): Promise<T> {
  throwIfAborted(ctx)
  return stepped(ctx, id, run, title)
}

/**
 * A step as the operator sees it (its title) and as a program does: its id
 * and, through an output that takes it, how and when it ended (RFC 0008 §5.1).
 * Not a stop point: `restore` runs after a signal too.
 */
async function stepped<T>(ctx: DeployContext, id: StepId, run: () => Promise<T>, title: string = id): Promise<T> {
  const { out } = ctx.host
  out.step(title, id)
  if (!out.stepEnd) return run()
  const started = ctx.host.now().getTime()
  let status: StepStatus = 'failed'
  try {
    const value = await run()
    status = 'ok'
    return value
  } catch (error) {
    if (error instanceof DeployAbortedError) status = 'aborted'
    throw error
  } finally {
    out.stepEnd(id, status, ctx.host.now().getTime() - started)
  }
}


/**
 * The deploy lock around a command that changes the server, and its signal
 * handling: the first SIGINT/SIGTERM/SIGHUP stops an `abortable` command at
 * the next step boundary (the command puts back what it changed); one that
 * is not finishes first. The lock is released in every case.
 */
async function locked<T>(ctx: DeployContext, command: string, options: RunOptions, abortable: boolean, body: () => Promise<T>): Promise<T> {
  refuseRoot(ctx.host, command, options.allowRoot)
  const audit = auditOf(ctx.host, options.actor, options.via)
  const key = await sshKeyFingerprint(ctx.host)
  if (key) audit.key = key
  await options.protocol?.beforeLock?.()
  const take = () => acquireLock(ctx.host, ctx.stateDir, command, audit.actor, options.protocol?.runId ?? options.runId)
  // A program sees the wait for the lock as a step; the terminal's text is unchanged.
  const release = ctx.host.out.stepEnd ? await stepped(ctx, 'lock', take) : await take()
  ctx.audit = audit
  const abort: AbortState = { deferred: !abortable }
  ctx.abort = abort
  const off = ctx.host.onSignal((signal) => {
    abort.signal = signal
    ctx.host.out.warn(abort.deferred
      ? `${signal}: ${command} cannot stop safely at this point — it finishes, then exits (a second ${signal} stops it at once)`
      : `${signal}: stopping after this step; what the deploy changed is put back (a second ${signal} stops it at once)`)
  })
  try {
    await options.protocol?.afterLock?.()
    return await body()
  } finally {
    off()
    delete ctx.abort
    delete ctx.audit
    await release()
  }
}

// ── the runtime: PM2 on the host, or a compose project ────────────────────

const isCompose = (ctx: DeployContext) => ctx.config.runtime.kind === 'compose'

async function runtimePreflight(ctx: DeployContext, port: number, sha: string): Promise<Finding[]> {
  const findings = isCompose(ctx) ? await composePreflight(ctx, sha) : await pm2Preflight(ctx, port)
  if (isCompose(ctx) && zeroDowntime(ctx)) findings.push(...await composeZeroFindings(ctx, sha))
  if (zeroDowntime(ctx)) {
    const problem = await socketDirProblem(ctx)
    if (problem) findings.push({ id: 'zero-downtime', level: 'error', message: `zeroDowntime: ${problem}`, fix: 'install creates it once: install-plan, then the root command it prints (RFC 0012)' })
  }
  return findings
}

async function release(ctx: DeployContext, values: Map<string, string>, sha: string): Promise<string> {
  return isCompose(ctx) ? composeRelease(ctx, sha) : pm2Release(ctx, values)
}

function describeRelease(ctx: DeployContext, port: number): string {
  if (!isCompose(ctx)) return `pm2 ${processName(ctx.config)} on 127.0.0.1:${port}`
  const rt = composeOf(ctx)
  return `docker compose -p ${ctx.config.app} up -d (${rt.images.map((i) => `${i.tag}:<sha>`).join(', ')}); ${rt.upstream.service} on 127.0.0.1:${port}`
}

const logsHint = (ctx: DeployContext) => isCompose(ctx)
  ? `docker compose -p ${ctx.config.app} logs ${composeOf(ctx).upstream.service} --tail=50`
  : `pm2 logs ${processName(ctx.config)}`

// ── hooks (RFC 0006 §13.3) ─────────────────────────────────────────────────

async function runHooks(ctx: DeployContext, which: 'infra' | 'verify', values: Map<string, string>, sha: string): Promise<void> {
  const hooks = ctx.config.hooks?.[which] ?? []
  if (hooks.length === 0) return
  const env = {
    ...Object.fromEntries(values),
    ...(isCompose(ctx) ? composeEnv(ctx, sha) : {}),
    DEPLOY_SHA: sha,
    DEPLOY_APP: ctx.config.app,
  }
  for (const [command, ...args] of hooks) {
    ctx.host.out.info(`${which} hook: ${[command, ...args].join(' ')}`)
    const result = await ctx.host.exec(command as string, args, { cwd: ctx.dir, env, stream: true })
    if (result.code !== 0) throw new DeployError(`${which} hook \`${[command, ...args].join(' ')}\` failed (exit ${result.code})`)
  }
  ctx.host.out.ok(`${hooks.length} ${which} hook(s) passed`)
}

// ── preflight ──────────────────────────────────────────────────────────────

export interface Preflight {
  findings: Finding[]
  port: number
  values: Map<string, string>
  /** `system.packages` as this server has them; undefined when none are declared. */
  system?: PackageStatus
}

export async function preflight(ctx: DeployContext, options: RunOptions = {}): Promise<Preflight> {
  // First, before any command runs: the tree as the operator left it. A
  // later probe that writes to the checkout would otherwise be blamed on them.
  const findings: Finding[] = [...await gitFindings(ctx, options)]
  const document = await readEnv(ctx)
  const values = allValues(document)
  findings.push(...syntaxFindings(document, ctx.config.env.file ?? '.env'))
  if (document.privileged) findings.push(...syntaxFindings(document.privileged.document, document.privileged.file))
  findings.push(...privilegedFindings(ctx, document))
  findings.push(...await envModeFindings(ctx))
  const port = await resolvePort(ctx, values)
  findings.push(...await toolingFindings(ctx))
  findings.push(...await lockfileFindings(ctx))
  const system = await systemStatus(ctx)
  if (system) findings.push(...systemFindings(ctx.config.system?.packages ?? [], system))
  const head = (await ctx.host.exec('git', ['rev-parse', 'HEAD'], { cwd: ctx.dir })).stdout.trim()
  findings.push(...await runtimePreflight(ctx, port, head))
  findings.push(...await mirrorFindings(ctx))
  if (ctx.config.proxy?.kind === 'apache') findings.push(...await apachePreflight(ctx, port))
  if (ctx.config.proxy?.kind === 'caddy') findings.push(...await caddyPreflight(ctx, port))
  if (!options.skip?.includes('tls')) findings.push(...await tlsFindings(ctx))
  findings.push(...await backupFindings(ctx, values, options))
  // A build that runs out of disk half-way fails with Docker's least readable error, and the run
  // log written meanwhile is cut mid-line: stop before it (`--skip=disk` to go on anyway).
  if (!options.skip?.includes('disk')) findings.push(...await diskFindings(ctx))
  findings.push(...applyOverride(timeFindings(ctx.config.policy, ctx.host.now()), options.override))
  return { findings, port, values, ...(system ? { system } : {}) }
}

/**
 * C12's probe, as the app user: read-only, outside the checkout. Installing
 * needs root, so a deploy never does — it stops before the build and prints
 * the command an administrator runs.
 */
async function systemStatus(ctx: DeployContext): Promise<PackageStatus | undefined> {
  const packages = ctx.config.system?.packages ?? []
  if (packages.length === 0) return undefined
  return packageStatus(ctx.host, packages, tmpdir())
}

/** The dump's container running — found now, not after the build, minutes later. */
async function backupFindings(ctx: DeployContext, values: Map<string, string>, options: RunOptions): Promise<Finding[]> {
  const container = ctx.config.backup?.container
  const runs = backupDecision(ctx.config, values, options.skip ?? []).run
  const place = runs ? await backupPlaceFindings(ctx) : []
  // An external infra.postgres is checked with the rest of the infra.
  if (!container || !runs) return place
  const running = await ctx.host.exec('docker', ['inspect', '--format', '{{.State.Running}}', container])
  if (running.stdout.trim() === 'true') return place
  return [...place, {
    id: 'backup',
    level: 'error',
    message: running.code === 0 ? `backup.container ${container} is not running` : `backup.container ${container} does not exist (or docker is not available to this user)`,
    fix: `docker start ${container}, or deploy with --skip=backup`,
  }]
}

const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock']
const isLockfile = (path: string) => LOCKFILES.includes(path.split('/').pop() ?? '')
/** A porcelain (repository-root) path as a pathspec git reads the same from any folder of the checkout. */
const topPath = (path: string) => `:(top)${path}`

async function gitFindings(ctx: DeployContext, options: RunOptions): Promise<Finding[]> {
  const findings = await dirtyFindings(ctx)
  if (findings.some((f) => f.message.endsWith('is not a git checkout'))) return findings
  const branch = (await ctx.host.exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ctx.dir })).stdout.trim()
  const wanted = ctx.config.branch ?? 'main'
  if (branch !== wanted) findings.push({ id: 'git', level: 'error', message: `the checkout is on "${branch}", the deploy tracks "${wanted}"`, fix: `git checkout ${wanted}` })
  if (!options.skip?.includes('fetch')) findings.push(...await remoteFindings(ctx))
  return findings
}

/** Tracked files modified on the server: a deploy (or a rollback's reset) would discard them. */
async function dirtyFindings(ctx: DeployContext): Promise<Finding[]> {
  const findings: Finding[] = []
  const dirty = await ctx.host.exec('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ctx.dir })
  if (dirty.code !== 0) return [{ id: 'git', level: 'error', message: `${ctx.dir} is not a git checkout` }]
  const changed = dirty.stdout.split('\n').map((l) => l.trimEnd()).filter(Boolean)
  if (changed.length > 0) {
    // Porcelain paths are relative to the repository root: an app in a
    // subfolder sees its workspace lockfile as `pnpm-lock.yaml` and its own as
    // `apps/api/pnpm-lock.yaml` — the file name decides.
    const onlyLockfile = changed.every((l) => isLockfile(l.slice(3)))
    findings.push({
      id: 'git',
      level: 'error',
      message: `tracked files are modified on the server:\n${changed.map((l) => `        ${l}`).join('\n')}`,
      fix: onlyLockfile
        ? 'only the lockfile — most likely rewritten by the package manager, not by a person: git checkout -- ' + changed.map((l) => l.slice(3)).join(' ') + ' (from the repository root)' + ', and commit a lockfile written by the same pnpm as this server'
        : 'git stash (or commit them where they belong); a deploy builds what is committed',
    })
  }
  return findings
}

const CREDENTIALS = /terminal prompts disabled|could not read (Username|Password)|Authentication failed|Permission denied \(publickey|Host key verification failed|Invalid username or (password|token)/i

/** Can the fetch reach the branch without asking anyone for anything? */
async function remoteFindings(ctx: DeployContext): Promise<Finding[]> {
  const { remote, branch, head } = gitTarget(ctx)
  const probe = await ctx.host.exec('git', ['ls-remote', '--exit-code', '--', remote, head], { cwd: ctx.dir, env: NO_PROMPT })
  if (probe.code === 0) return []
  if (probe.code === 2) return [{ id: 'git', level: 'error', message: `the branch "${branch}" does not exist on ${remote}` }]
  const reason = probe.stderr.trim().split('\n').find((l) => l.trim()) ?? `exit ${probe.code}`
  if (CREDENTIALS.test(probe.stderr)) {
    const fix = 'store them once: git config credential.helper store && git fetch (or a read-only deploy key and an ssh remote)'
    return ctx.host.interactive()
      ? [{ id: 'git', level: 'warning', message: `${remote} needs credentials: the fetch will ask for them`, fix }]
      : [{ id: 'git', level: 'error', message: `${remote} needs credentials and nobody can type them here (no terminal)`, fix }]
  }
  return [{ id: 'git', level: 'warning', message: `could not reach ${remote}: ${reason}`, fix: '--skip=fetch deploys the code already in the checkout' }]
}

function stopOnErrors(ctx: DeployContext, findings: Finding[], what: string): void {
  report(ctx.host, findings)
  const blocking = errors(findings)
  if (blocking.length > 0) throw new DeployError(`${what}: ${blocking.length} problem(s) above — nothing was changed`, blocking, 'preflight')
}

/** The questions nobody answered: the command stops before anything is written. */
function missingAnswers(missing: string[], protocol: boolean): DeployError {
  return new DeployError(
    `no answer for ${missing.join(', ')} (no terminal to ask): set them in the environment of this command`, [], 'answer-missing',
    protocol ? 'pass them with --answers=stdin (plan --json lists them), or in the environment of the command' : undefined,
  )
}

// ── what runs by default ───────────────────────────────────────────────────

/** `prisma migrate deploy` runs when asked to, or — unsaid — when the app generates a Prisma client. */
export function migratesCentral(config: DeployContext['config']): boolean {
  // An app migrating by its own command does not also get `prisma migrate deploy` unasked.
  if (config.migrate?.command) return config.migrate.central === true || typeof config.migrate.central === 'object'
  const central = config.migrate?.central
  if (central !== undefined) return central !== false
  return (config.build?.prisma?.length ?? 0) > 0
}

/** `--config <file>` when the central plane migrates through its own Prisma config. */
function centralConfigArgs(config: DeployContext['config']): string[] {
  const central = config.migrate?.central
  return typeof central === 'object' && central !== null ? ['--config', central.config] : []
}

const migratesAnything = (config: DeployContext['config']) =>
  Boolean(config.migrate?.command) || migratesCentral(config) || Boolean(config.migrate?.tenants)

/**
 * The `.env` as the migration and the dump see it — they run on the host:
 * container addresses (`@myapp-pg:5432`) become the published 127.0.0.1 ones,
 * then `migrate.env` on top.
 */
export function migrationValues(config: DeployContext['config'], values: Map<string, string>, hostUrls: Array<[string, string]> = []): Map<string, string> {
  const onHost = new Map([...values].map(([key, value]) => {
    let rewritten = value
    for (const [from, to] of hostUrls) rewritten = rewritten.replace(`@${from}`, `@${to}`).replace(`//${from}`, `//${to}`)
    return [key, rewritten] as const
  }))
  const extra = config.migrate?.env?.(onHost) ?? {}
  return new Map([...onHost, ...definedEntries(extra)])
}

/**
 * Whether the pre-migration dump runs, and why not when it does not. Unsaid,
 * it runs when there is something to migrate AND a Postgres to dump: the
 * dedicated one, or a `postgres…` URL in the `.env`. Explicitly on, a missing
 * database is the backup step's error to report.
 */
export function backupDecision(config: DeployContext['config'], values: Map<string, string>, skip: Iterable<string> = []):
  { run: true } | { run: false; why: string } {
  if ([...skip].includes('backup')) return { run: false, why: '--skip=backup' }
  const wanted = config.backup?.beforeMigrate
  if (wanted === false) return { run: false, why: 'backup.beforeMigrate is false' }
  if (wanted === true) return { run: true }
  if (!migratesAnything(config)) return { run: false, why: 'nothing to migrate' }
  if (config.infra?.kind === 'docker' && config.infra.postgres) return { run: true }
  if (dumpContainer(config)) return { run: true }
  const url = migrationValues(config, values).get(dumpUrlKey(config)) ?? ''
  return /^postgres(ql)?:\/\//.test(url) ? { run: true } : { run: false, why: 'no Postgres database in the .env' }
}

// ── the building blocks ────────────────────────────────────────────────────

async function prepareEnv(ctx: DeployContext, port: number): Promise<{ env: EnvPlan; infra: InfraPlan }> {
  const document = await readEnv(ctx)
  const infra = await planInfra(ctx, allValues(document))
  const env = planEnv(ctx, document, port, infra.env)
  ctx.hostUrls = infra.hostUrls ?? []
  ctx.values = env.values
  return { env, infra }
}

async function build(ctx: DeployContext, values: Map<string, string>, sha: string): Promise<void> {
  const { host, pm } = ctx
  const run = async (args: string[], options: { env?: Map<string, string>; unset?: string[] } = {}) => {
    host.out.info(`${pm} ${args.join(' ')}`)
    const result = await host.exec(pm, args, {
      cwd: ctx.dir, stream: true,
      ...(options.env ? { env: Object.fromEntries(options.env) } : {}),
      ...(options.unset ? { unset: options.unset } : {}),
    })
    if (result.code !== 0) throw new DeployError(`${pm} ${args.join(' ')} failed (exit ${result.code})`)
  }
  // NODE_ENV unset: the build needs devDependencies (tsc, prisma, vite).
  // Never a flag for it — they change between majors (pnpm 11 refused --prod=false).
  const frozen = pm === 'npm' ? ['ci'] : pm === 'yarn' ? ['install', '--immutable'] : ['install', '--frozen-lockfile']
  await run(frozen, { unset: ['NODE_ENV'] })
  for (const config of ctx.config.build?.prisma ?? []) await run(['exec', 'prisma', 'generate', '--config', config], { env: values })
  if (ctx.config.build?.script) await run(['run', ctx.config.build.script], { env: values })
  if (ctx.config.build?.web) await run(['--dir', ctx.config.build.web, 'run', 'build'], { env: values })
  if (isCompose(ctx)) await composeBuild(ctx, sha)
}

/**
 * The deploy leaves the checkout as committed. pnpm ≥ 12 may rewrite the
 * lockfile's `packageManagerDependencies` during `exec`/`run` when the
 * committed one was written by another pnpm; left there, it blocked the
 * NEXT deploy's dirty check. Put back, and said — the fix belongs in the
 * repository, not on the server.
 */
export async function settleLockfile(ctx: DeployContext, said?: { warned: boolean }): Promise<void> {
  // The app's own lockfiles and the workspace root's (an app in a subfolder):
  // a bare `pnpm-lock.yaml` pathspec is relative to the folder git runs in, so
  // it never saw a root lockfile, and the next deploy stopped on a dirty tree.
  const pathspecs = [...LOCKFILES, ...LOCKFILES.map(topPath)]
  const status = await ctx.host.exec('git', ['status', '--porcelain', '--untracked-files=no', '--', ...pathspecs], { cwd: ctx.dir })
  const rewritten = [...new Set(status.stdout.split('\n').map((l) => l.slice(3).trim()).filter(Boolean))]
  if (status.code !== 0 || rewritten.length === 0) return
  // Porcelain paths are relative to the repository root; `:(top)` reads them so from the app's folder.
  await git(ctx, ['checkout', '--', ...rewritten.map(topPath)])
  if (said?.warned) return
  if (said) said.warned = true
  report(ctx.host, [{
    id: 'C11',
    level: 'warning',
    message: `${ctx.pm} rewrote ${rewritten.join(', ')} during the deploy; put back to the committed version`,
    fix: `regenerate it with the ${ctx.pm} this server runs (${ctx.pm} install --lockfile-only) and commit it, or every deploy rewrites it`,
  }])
}

async function validate(ctx: DeployContext, values: Map<string, string>): Promise<Finding[]> {
  const schema = await checkSchema(ctx, values)
  return [...schema.findings, ...coercionFindings(values, schema.trueKeys), ...policyFindings(ctx, values)]
}

async function migrate(ctx: DeployContext, raw: Map<string, string>): Promise<void> {
  const { host, pm } = ctx
  const values = migrationValues(ctx.config, raw, ctx.hostUrls)
  const env = { cwd: ctx.dir, stream: true, env: Object.fromEntries(values) }
  const command = ctx.config.migrate?.command
  if (command) {
    host.out.info(command.join(' '))
    const result = await host.exec(command[0] as string, command.slice(1), env)
    if (result.code !== 0) throw new DeployError(`${command.join(' ')} failed (exit ${result.code})`)
  }
  if (migratesCentral(ctx.config)) {
    const args = ['exec', 'prisma', 'migrate', 'deploy', ...centralConfigArgs(ctx.config)]
    host.out.info(`${pm} ${args.join(' ')}`)
    const central = await host.exec(pm, args, env)
    if (central.code !== 0) throw new DeployError('prisma migrate deploy failed')
  }
  const tenants = ctx.config.migrate?.tenants
  if (tenants) {
    const args = Array.isArray(tenants) ? ['run', ...tenants] : ['run', 'basalt', ...(pm === 'npm' ? ['--'] : []), 'tenant:migrate']
    host.out.info(`${pm} ${args.join(' ')}`)
    const result = await host.exec(pm, args, env)
    if (result.code !== 0) throw new DeployError('the tenant migrations failed')
  }
  if (!migratesAnything(ctx.config)) host.out.info('nothing to migrate (no build.prisma, no migrate.tenants, no migrate.command)')
}

/** Compose: the upstream service healthy and nothing restarting; then, any runtime, the loopback URL. */
async function healthCheck(ctx: DeployContext, port: number, sha: string, socket?: string, colour?: Colour): Promise<{ ok: true } | { ok: false; why: string }> {
  if (isCompose(ctx)) {
    const services = await composeHealthy(ctx, sha, colour ? colourService(ctx, colour) : undefined)
    if (!services.ok) return services
    ctx.host.out.ok(`${colour ? colourService(ctx, colour) : composeOf(ctx).upstream.service} healthy; no service restarting`)
  }
  if (!(await healthy(ctx, port, socket))) return { ok: false, why: `the app does not answer on ${socket ?? `http://127.0.0.1:${port}`}${ctx.config.health?.path ?? '/health'}` }
  // Every extra pm2 process answers too (BK-019), each on its own port.
  for (const extra of extraProcesses(ctx.config)) {
    if (extra.health === false) continue
    const path = extra.health ?? '/'
    if (!(await healthy(ctx, extra.port, undefined, path))) return { ok: false, why: `${extra.processName} does not answer on http://127.0.0.1:${extra.port}${path}` }
    ctx.host.out.ok(`${extra.processName} answers on ${extra.port}${path}`)
  }
  return { ok: true }
}

/** Where the deploy reaches the app itself: the loopback port, or (zero-downtime) a colour's socket. */
const local = (port: number, path: string, socket?: string): [string, { socketPath?: string }] =>
  socket ? [`http://localhost${path}`, { socketPath: socket }] : [`http://127.0.0.1:${port}${path}`, {}]

async function healthy(ctx: DeployContext, port: number, socket?: string, path = ctx.config.health?.path ?? '/health'): Promise<boolean> {
  const { host, config } = ctx
  const deadline = host.now().getTime() + (config.health?.timeoutSeconds ?? 60) * 1000
  do {
    const [url, via] = local(port, path, socket)
    const answer = await host.httpGet(url, { host: config.domain, ...via })
    if ('status' in answer && answer.status >= 200 && answer.status < 400) return true
    await host.sleep(2000)
  } while (host.now().getTime() < deadline)
  return false
}

/** `verify.logs` and `verify.http` (RFC 0007 §6); throws what failed, which rolls the release back. */
async function verifyDeclared(ctx: DeployContext, sha: string, port: number, since: Date, socket?: string): Promise<void> {
  const verify = ctx.config.verify
  if (!verify) return
  const problems: string[] = []
  if (verify.logs && Object.keys(verify.logs).length) {
    if (!isCompose(ctx)) throw new DeployError('verify.logs reads compose service logs: it needs runtime: compose(…)')
    const found = await logFindings(ctx, sha, since)
    problems.push(...found)
    if (found.length === 0) ctx.host.out.ok(`logs of ${Object.keys(verify.logs).join(', ')}: clean since the release`)
  }
  for (const check of verify.http ?? []) {
    const expect = check.expect ?? 200
    const [url, via] = local(port, check.path, socket)
    const answer = await ctx.host.httpGet(url, { host: ctx.config.domain, ...via })
    if ('status' in answer && answer.status === expect) ctx.host.out.ok(`${check.path}: ${expect}`)
    else problems.push(`${check.path}: ${'status' in answer ? `HTTP ${answer.status}` : answer.error}, expected ${expect}`)
  }
  if (problems.length > 0) throw new DeployError(`verify: ${problems.join('; ')}`)
}

async function publicHealthy(ctx: DeployContext): Promise<Finding | undefined> {
  const { config } = ctx
  if (config.health?.public === false || (config.proxy?.kind !== 'apache' && config.proxy?.kind !== 'caddy')) return undefined
  const url = `https://${config.domain}${config.proxy.apiPrefix.replace(/\/$/, '')}${config.health?.path ?? '/health'}`
  const answer = await ctx.host.httpGet(url, { timeoutMs: 10_000 })
  if ('status' in answer && answer.status >= 200 && answer.status < 400) {
    ctx.host.out.ok(url)
    return undefined
  }
  return {
    id: 'health',
    level: 'error',
    message: `the app answers on 127.0.0.1 but not at ${url} (${'status' in answer ? `HTTP ${answer.status}` : answer.error}) — the proxy, DNS or TLS, not the code`,
    fix: config.proxy.kind === 'caddy' ? 'the [C1]/[C2]/[C8] findings above, then: journalctl -u caddy -n 50' : 'the [C1]/[C2]/[vhost] findings above, then: apachectl -S',
  }
}

/** Puts the code on disk back to `sha` and rebuilds it. Does not restart anything. */
async function restoreCode(ctx: DeployContext, sha: string, values: Map<string, string>): Promise<void> {
  await stepped(ctx, 'restore', async () => {
    await git(ctx, ['reset', '--hard', sha])
    await build(ctx, values, sha)
    await settleLockfile(ctx)
  }, `restoring the code to ${sha.slice(0, 7)}`)
}

/** The env step's summary: what changed, or that nothing did. */
function reportEnv(ctx: DeployContext, plan: EnvPlan): void {
  const lines = describeEnv(plan)
  if (lines.length === 0) ctx.host.out.ok(`${ctx.config.env.file ?? '.env'} unchanged`)
  for (const line of lines) ctx.host.out.info(line)
}

/** Writes the `.env` and puts its mode (and its mirrors') back to 0600. */
async function writeEnvSecure(ctx: DeployContext, plan: EnvPlan): Promise<void> {
  await writeEnv(ctx, plan)
  // pm2({ user }): the app user's group reads the .env even when nothing in it changed.
  const shared = new Set(await shareWithApp(ctx))
  for (const file of await secureEnvModes(ctx)) ctx.host.out.ok(`${file} is ${shared.has(file) ? '0640' : '0600'} again (other users could read it)`)
}

async function infraStep(ctx: DeployContext, infra: InfraPlan, values: Map<string, string>): Promise<void> {
  stopOnErrors(ctx, await applyInfra(ctx, infra), 'infra')
  const external = externalOf(ctx.config)
  const adopted = [external?.postgres?.container, external?.redis?.container].filter(Boolean)
  if (infra.services.length > 0) ctx.host.out.ok(`${infra.services.map((s) => s.container).join(', ')} healthy; credentials accepted`)
  else if (adopted.length > 0) ctx.host.out.ok(`${adopted.join(', ')} running (external)`)
  else ctx.host.out.ok('nothing to start (external infra)')
  for (const line of await maintainServices(ctx, infra, values)) ctx.host.out.ok(line)
}

/** The app role on every company schema, after the companies' migrations (RFC 0007 §11.3). */
async function tenantGrants(ctx: DeployContext, infra: InfraPlan, values: Map<string, string>): Promise<void> {
  const role = appRoleOf(ctx.config)
  if (!role || !ctx.config.migrate?.tenants) return
  const pg = ctx.config.infra?.kind === 'docker' ? dockerPostgres(infra) : externalPostgres(ctx, values)
  if (pg) ctx.host.out.ok(await grantTenantSchemas(ctx, pg, role))
}

async function validateStep(ctx: DeployContext, values: Map<string, string>): Promise<void> {
  stopOnErrors(ctx, await validate(ctx, values), 'validate')
  const schema = ctx.config.env.schema
  ctx.host.out.ok(schema ? `${ctx.config.env.file ?? '.env'} is valid for ${schema}` : `${ctx.config.env.file ?? '.env'}: syntax and policy only (no env.schema configured)`)
}

// ── commands ───────────────────────────────────────────────────────────────

export async function plan(ctx: DeployContext, options: RunOptions = {}): Promise<number> {
  const checked = await step(ctx, 'preflight', () => preflight(ctx, options))
  report(ctx.host, checked.findings)
  const { env, infra } = await prepareEnv(ctx, checked.port)
  report(ctx.host, infra.findings)
  const { host, config, pm } = ctx
  const environment = await collectEnvironment(ctx, { light: true }).then((e) => environmentLine(e.environment), () => undefined)
  const lines = await stepped(ctx, 'plan', async () => planLines(ctx, options, checked, env, infra, environment), 'plan — nothing below has run')
  const commits = await planCommits(ctx, options)
  host.out.info(describeCommits(commits))
  // What the policies would say of the commit a run would bring.
  const policy = commits.ok && commits.range.to ? await commitFindings(ctx, commits.range.to) : []
  report(host, policy)
  const blocking = errors([...checked.findings, ...infra.findings, ...policy]).length > 0
  host.out.result?.('plan', {
    findings: [...checked.findings, ...infra.findings, ...policy],
    lines: lines.map((line) => {
      const at = line.indexOf(': ')
      return at === -1 ? { step: '', text: line } : { step: line.slice(0, at), text: line.slice(at + 2) }
    }),
    // What env/run would ask now — the deploy's own environment answers first, as it does there.
    questions: questionDescriptors(config, env.questions.filter((key) => host.env[key] === undefined)),
    blocking,
    commits,
    ...(config.policy?.confirm ? { confirm: { app: config.app } } : {}),
    ...(config.policy?.approval ? { approval: await planApproval(ctx, commits) } : {}),
  })
  return blocking ? 1 : 0
}

/** What a run would deploy, marked when a rollback held that commit. Never a finding: a list it cannot get stops nothing. */
async function planCommits(ctx: DeployContext, options: RunOptions): Promise<Commits> {
  const commits = await incomingCommits(ctx, gitTarget(ctx), options.skip?.includes('fetch') ?? false)
  if (!commits.ok) return commits
  const hold = await readHold(ctx)
  return hold?.sha === commits.range.to && commits.range.relation !== 'same' ? { ok: true, range: { ...commits.range, held: true } } : commits
}

/** One line for the terminal; the list itself is in the result (--json). */
export function describeCommits(commits: Commits): string {
  if (!commits.ok) return `commits: the list is unavailable (${commits.reason})`
  const { range } = commits
  const span = `${range.from.slice(0, 7)} → ${range.to.slice(0, 7)}`
  switch (range.relation) {
    case 'same': return `commits: nothing new (${range.to.slice(0, 7)})`
    case 'ahead': return `commits: ${range.addedTotal} to go out (${span})${range.held ? ' — held by a rollback' : ''}`
    case 'behind': return `commits: ${range.removedTotal} would leave (${span})`
    case 'diverged': return `commits: the branch was rewritten — ${range.addedTotal} new, ${range.removedTotal} only here (${span}); run refuses it (--ff-only)`
  }
}

/** What `plan` prints, one line per thing a run would do. */
function planLines(ctx: DeployContext, options: RunOptions, checked: Preflight, env: EnvPlan, infra: InfraPlan, environment?: string): string[] {
  const { host, config, pm } = ctx
  const lines = [
    // 0.13.6: what the server runs the app with, before what a run would do.
    ...(environment ? [`environment: ${environment}`] : []),
    options.skip?.includes('fetch') ? 'fetch: skipped' : ((t) => `fetch: git ${fetchArgs(t).filter((a) => a !== '--quiet').join(' ')} && git merge --ff-only ${t.tracking}`)(gitTarget(ctx)),
    ...describeEnv(env).map((l) => `env: ${l}`),
    ...describeSystem(config.system?.packages ?? [], checked.system).map((l) => `system: ${l}`),
    ...describeInfra(infra).map((l) => `infra: ${l}`),
    ...describeServices(config).map((l) => `infra: ${l}`),
    `build: ${pm} install (frozen), ${(config.build?.prisma ?? []).map((c) => `prisma generate --config ${c}`).join(', ') || 'no prisma'}${config.build?.script ? `, ${pm} run ${config.build.script}` : ''}${config.build?.web ? `, ${config.build.web} build` : ''}${isCompose(ctx) ? `, docker build ${composeOf(ctx).images.map((i) => i.tag).join(', ')} (skipped when the commit's tag exists)` : ''}`,
    ...(config.hooks?.infra ?? []).map((h) => `infra hook: ${h.join(' ')}`),
    `validate: ${config.env.schema ?? '(no schema configured)'} against the new .env`,
    ((decision) => decision.run
      ? `backup: pg_dump${dumpContainer(config) ? ` inside ${dumpContainer(config)}` : ''} → ${backupDir(ctx)} (keep ${config.backup?.keep ?? 10})`
      : `backup: skipped (${decision.why})`)(backupDecision(config, checked.values, options.skip ?? [])),
    `migrate: ${[config.migrate?.command?.join(' ') ?? '', migratesCentral(config) ? 'prisma migrate deploy' : '', config.migrate?.tenants ? 'tenant:migrate' : ''].filter(Boolean).join(' + ') || 'nothing configured'}`,
    ...(isCompose(ctx) && composeOf(ctx).attach ? [`attach: ${Object.entries(composeOf(ctx).attach ?? {}).map(([c, n]) => `${c} → ${n.join(', ')}`).join('; ')}`] : []),
    ...(isCompose(ctx) ? (composeOf(ctx).jobs ?? []).map((j) => `job: ${j.service}${j.command ? ` ${j.command.join(' ')}` : ''}${j.once ? ` (unless ${j.once.exists} exists)` : ''}`) : []),
    `release: ${describeRelease(ctx, checked.port)}`,
    `health: http://127.0.0.1:${checked.port}${config.health?.path ?? '/health'} (Host: ${config.domain})${(config.proxy?.kind === 'apache' || config.proxy?.kind === 'caddy') && config.health?.public !== false ? `, then https://${config.domain}${config.proxy.apiPrefix}${config.health?.path ?? '/health'}` : ''}`,
  ]
  for (const hook of config.hooks?.verify ?? []) lines.push(`verify hook: ${hook.join(' ')}`)
  if (config.verify?.logs) lines.push(`verify: no ${[...new Set(Object.values(config.verify.logs).flat())].join(' / ')} in the logs of ${Object.keys(config.verify.logs).join(', ')}`)
  for (const check of config.verify?.http ?? []) lines.push(`verify: ${check.path} answers ${check.expect ?? 200}`)
  for (const line of lines) host.out.info(line)
  return lines
}

/** `basalt-deploy env` — the .env and the infra only (first setup, before `install`). */
export async function envCommand(ctx: DeployContext, options: RunOptions = {}): Promise<number> {
  return locked(ctx, 'env', options, true, () => envLocked(ctx, options))
}

/**
 * The env step: plan the `.env`, ask what is missing, write it (0600). The
 * questions are asked inside the step, before anything is written.
 */
async function envStep(ctx: DeployContext, port: number, options: RunOptions): Promise<{ env: EnvPlan; infra: InfraPlan; changes: EnvResult['changes'] }> {
  const prepared = await prepareEnv(ctx, port)
  stopOnErrors(ctx, prepared.infra.findings, 'infra')
  const protocol = options.protocol !== undefined
  const missing = await answerQuestions(ctx, prepared.env, { secretsNeverDefault: protocol })
  options.protocol?.afterAnswers?.()
  if (missing.length > 0) throw missingAnswers(missing, protocol)
  reportEnv(ctx, prepared.env)
  const changes = prepared.env.changes.map((c) => ({ kind: c.kind, key: c.key, reason: c.reason }))
  await writeEnvSecure(ctx, prepared.env)
  return { ...prepared, changes }
}

async function envLocked(ctx: DeployContext, options: RunOptions): Promise<number> {
  const document = await readEnv(ctx)
  stopOnErrors(ctx, [
    ...syntaxFindings(document, ctx.config.env.file ?? '.env'),
    ...(document.privileged ? syntaxFindings(document.privileged.document, document.privileged.file) : []),
    ...privilegedFindings(ctx, document),
    ...await envModeFindings(ctx),
  ], '.env')
  const port = await resolvePort(ctx, envValues(document))
  const { env, infra, changes } = await step(ctx, 'env', () => envStep(ctx, port, options))
  await step(ctx, 'infra', () => infraStep(ctx, infra, env.values))
  await step(ctx, 'validate', () => validateStep(ctx, env.values))
  ctx.host.out.ok(isCompose(ctx) ? `${envFile(ctx)} ready` : `.env ready (PORT=${port})`)
  ctx.host.out.result?.('env', { file: envFile(ctx), changes, ...(isCompose(ctx) ? {} : { port }) })
  return 0
}

export async function run(ctx: DeployContext, options: RunOptions = {}): Promise<number> {
  return locked(ctx, 'run', options, true, () => runLocked(ctx, options))
}

async function runLocked(ctx: DeployContext, options: RunOptions): Promise<number> {
  const { host, config } = ctx
  const skip = new Set(options.skip ?? [])
  checkOverride(options.override)

  const checked = await step(ctx, 'preflight', async () => {
    const found = await preflight(ctx, options)
    stopOnErrors(ctx, found.findings, 'preflight')
    await confirmDeploy(ctx, options.yes, host.interactive() && !options.protocol)
    return found
  })
  const { port } = checked

  const previous = await git(ctx, ['rev-parse', 'HEAD'])
  let heldOverride = false
  let approved: ApprovalRequest | undefined
  // Two-person approval (RFC 0011 G): never overridden; consumed once the commit is in the checkout.
  const gate = async (commit: string) => {
    if (!config.policy?.approval) return
    const found = await approvalFor(ctx, commit)
    if ('finding' in found) stopOnErrors(ctx, [found.finding], 'policy')
    else {
      approved = found.request
      host.out.ok(`approved: request ${found.request.id} by ${found.request.requestedBy.actor}, approved by ${found.request.approvedBy?.actor ?? '?'}`)
    }
  }
  if (!skip.has('fetch')) {
    const target = gitTarget(ctx)
    await step(ctx, 'fetch', async () => {
      await git(ctx, fetchArgs(target), { noPrompt: !host.interactive() })
      const incoming = await git(ctx, ['rev-parse', '--verify', '--end-of-options', `${target.tracking}^{commit}`])
      heldOverride = await refuseHeld(ctx, incoming, options)
      // Before the merge: a commit the policies refuse never reaches the checkout.
      stopOnErrors(ctx, applyOverride(await commitFindings(ctx, incoming), options.override), 'policy')
      await gate(incoming)
      await git(ctx, ['merge', '--ff-only', target.tracking])
    })
  } else {
    heldOverride = await refuseHeld(ctx, previous, options)
    stopOnErrors(ctx, applyOverride(await commitFindings(ctx, previous), options.override), 'policy')
    await gate(previous)
  }
  const sha = await git(ctx, ['rev-parse', 'HEAD'])
  host.out.info(sha === previous ? `already at ${sha.slice(0, 7)}` : `${previous.slice(0, 7)} → ${sha.slice(0, 7)}`)
  const applied = sha === previous ? [] : migrationNames((await git(ctx, ['diff', '--name-only', previous, sha])).split('\n'))
  const record: Release = { sha, previous, at: host.now().toISOString(), user: host.env['USER'] ?? String(host.uid()), status: 'failed', migrations: applied, action: 'run', ...(options.override ? { override: options.override.trim() } : {}) }
  if (approved) {
    await consumeRequest(ctx, approved)
    record.approval = `${approved.id} by ${approved.requestedBy.actor}, approved by ${approved.approvedBy?.actor ?? '?'}`
  }
  const lead = sha === previous ? undefined : await leadTime(ctx, previous, sha)
  if (lead) record.lead = lead
  const { status: _status, ...starting } = releasePayload(ctx, { ...ctx.audit, ...record })
  await notifyQuietly(ctx, { ...starting, event: 'started' })
  /** The payload, once the release is recorded (RFC 0008 §4.3). */
  const result = (url?: string) => host.out.result?.('run', runResult(record, heldOverride, url))

  // From here a failure puts the code on disk back before it is reported.
  const lockfileSaid = { warned: false }
  let values = checked.values
  let infra: InfraPlan = { services: [], env: [], findings: [], secrets: {} }
  let migrating = false
  try {
    // Again on the code the fetch brought: preflight saw the commit before it.
    if (sha !== previous) stopOnErrors(ctx, await lockfileFindings(ctx), `the incoming commit ${sha.slice(0, 7)}`)
    const prepared = await step(ctx, 'env', () => envStep(ctx, port, options))
    infra = prepared.infra
    values = prepared.env.values

    await step(ctx, 'infra', async () => { await infraStep(ctx, infra, values); await runHooks(ctx, 'infra', values, sha) })
    await step(ctx, 'build', async () => { await build(ctx, values, sha); await settleLockfile(ctx, lockfileSaid) })
    await step(ctx, 'validate', () => validateStep(ctx, values))
    const backup = backupDecision(config, values, skip)
    if (backup.run) {
      const dumpValues = migrationValues(config, values, infra.hostUrls)
      record.backup = await step(ctx, 'backup', async () => {
        const file = await backupDatabase(ctx, dumpValues, infra, sha)
        host.out.ok(file)
        // A dump that does not read back protects nothing: stop before the migration (RFC 0011 F).
        if (config.backup?.verify !== false) host.out.ok(await verifyDump(ctx, infra, dumpValues, file))
        try {
          const copied = await offsiteCopy(ctx, file)
          if (copied) host.out.ok(copied)
        } catch (error) {
          if (config.backup?.offsite?.required === false) host.out.warn(`${(error as Error).message} (offsite.required: false — going on)`)
          else throw error
        }
        return file
      })
    } else {
      host.out.step('backup', 'backup')
      host.out.info(`skipped: ${backup.why}`)
      host.out.stepEnd?.('backup', 'skipped', 0)
    }
    // The last point where a signal stops the deploy. Once a migration has
    // started, the old code may not run on the schema it leaves: the deploy
    // finishes (release, health, rollback rules) instead of putting it back.
    throwIfAborted(ctx)
    if (ctx.abort) ctx.abort.deferred = true
    migrating = true
    await step(ctx, 'migrate', async () => { await migrate(ctx, values); await tenantGrants(ctx, infra, values); await settleLockfile(ctx, lockfileSaid) })
  } catch (error) {
    if (sha !== previous) await restoreCode(ctx, previous, values).catch((e: unknown) => host.out.error(`could not restore the code: ${(e as Error).message}`))
    record.note = (error as Error).message
    const signal = ctx.abort?.signal
    if (migrating) {
      // The code is back; the database may not be — a migration does not undo itself.
      record.status = 'failed-migration'
      host.out.error(`the migration failed: the database may be part-way migrated, and the code is back on ${previous.slice(0, 7)}`)
      if (record.backup) host.out.info(`to put the database back as it was before this deploy: ${restoreCommand(ctx, infra, record.backup, values)}`)
      else host.out.warn('no dump was taken before this migration (backup skipped): restore from your own backups if needed')
    } else if (signal) record.status = 'aborted'
    await recordRelease(ctx, record).catch(() => undefined)
    result()
    // A terminal's SIGINT reaches the child too: its failure is the signal's.
    if (signal && !(error instanceof DeployAbortedError)) throw new DeployAbortedError(signal, (error as Error).message)
    throw error
  }

  const destructive = applied.filter((name) => config.destructive?.includes(name))
  // Zero-downtime (RFC 0012): the colour this release starts, and the one that keeps serving meanwhile.
  let cut: Cutover | undefined
  const recover = async (why: string): Promise<number> => {
    host.out.error(why)
    if (cut && !(destructive.length > 0 && cut.switched)) {
      // The old colour (or the legacy process) never stopped: undo the link, stop the new one, put the code back.
      const wasSwitched = cut.switched
      await zeroUndo(ctx, cut)
      if (destructive.length > 0) host.out.error(`${destructive.join(', ')} ${destructive.length === 1 ? 'is' : 'are'} marked destructive: the previous release keeps serving on the migrated schema`)
      if (sha !== previous) await restoreCode(ctx, previous, values).catch((e: unknown) => host.out.error(`could not restore the code: ${(e as Error).message}`))
      record.status = 'rolled-back'
      record.note = `${why} — ${wasSwitched ? `switched back to ${cut.from ?? 'the previous process'}` : `never served: ${cut.from ? colourName(ctx, cut.from) : 'the previous process'} kept serving`}`
      await recordRelease(ctx, record)
      result()
      return 1
    }
    if (destructive.length > 0 || sha === previous) {
      if (destructive.length > 0) host.out.error(`not rolled back automatically: ${destructive.join(', ')} ${destructive.length === 1 ? 'is' : 'are'} marked destructive`)
      if (record.backup) host.out.info(`database before this release: ${restoreCommand(ctx, infra, record.backup, values)}`)
      record.note = why
      await recordRelease(ctx, record)
      result()
      return 1
    }
    const back = await rollbackTo(ctx, previous, values, port)
    record.status = 'rolled-back'
    record.note = why
    await recordRelease(ctx, record)
    if (!back.ok) {
      // The previous commit does not answer either: never a rollback target again.
      const { lead: _lead, ...rest } = record
      await recordRelease(ctx, { ...rest, sha: previous, previous: sha, at: host.now().toISOString(), status: 'rollback-unhealthy', migrations: [], action: 'rollback', note: back.why })
    }
    result()
    return 1
  }

  const releasedAt = host.now()
  try {
    if (zeroDowntime(ctx)) {
      // The cut-over is known before the colour starts: a failure mid-start still stops that colour.
      cut = await step(ctx, 'release', () => zeroStart(ctx, values, port, sha, (planned) => { cut = planned }))
    } else {
      host.out.ok(await step(ctx, 'release', () => release(ctx, values, sha)))
    }
  } catch (error) {
    return recover((error as Error).message)
  }
  const zeroCut = cut
  const health = await step(ctx, 'health', async () => {
    const checked = await healthCheck(ctx, port, sha, zeroCut ? socketPath(config.app, zeroCut.to) : undefined, zeroCut?.to)
    // Only a healthy colour gets the traffic: the link moves here, never before.
    if (checked.ok && zeroCut) await zeroSwitch(ctx, zeroCut)
    return checked
  })
  if (!health.ok) return recover(health.why)
  host.out.ok(cut ? `${socketPath(config.app, cut.to)} ${config.health?.path ?? '/health'}` : `http://127.0.0.1:${port}${config.health?.path ?? '/health'}`)
  // Through the proxy, under the health step: a failure here is the proxy,
  // DNS or TLS — reported at the end, never rolled back.
  const publicProblem = await publicHealthy(ctx)
  if (config.hooks?.verify?.length || config.verify) {
    try {
      await step(ctx, 'verify', async () => {
        await runHooks(ctx, 'verify', values, sha)
        await verifyDeclared(ctx, sha, port, releasedAt, cut ? currentSocket(config.app) : undefined)
      })
    } catch (error) {
      return recover((error as Error).message)
    }
  }

  record.status = publicProblem ? 'public-unreachable' : 'ok'
  // A healthy release on purpose: whatever a rollback held is behind us.
  await clearHold(ctx)
  // `pnpm run start`, launched by PM2 in the checkout, may rewrite it too.
  await settleLockfile(ctx, lockfileSaid)
  await step(ctx, 'record', () => recordRelease(ctx, record))
  if (cut) await zeroFinish(ctx, cut)
  if (isCompose(ctx) && !publicProblem) await retainImages(ctx)
  if (publicProblem) {
    report(host, [publicProblem])
    record.note = publicProblem.message
    result()
    return 1
  }
  result(`https://${config.domain}`)
  host.out.ok(`${config.app} ${sha.slice(0, 7)} is live at https://${config.domain}`)
  return 0
}

/** Compose: keep the images of the last `keepImages` healthy releases; remove older ones of these tags only. */
async function retainImages(ctx: DeployContext): Promise<void> {
  const keep = composeOf(ctx).keepImages
  const releases = await readReleases(ctx)
  const shas = [...new Set([...releases].reverse().filter((r) => r.status === 'ok').map((r) => r.sha))].slice(0, keep)
  const removed = await pruneImages(ctx, shas)
  if (removed.length > 0) ctx.host.out.info(`removed ${removed.length} image(s) of releases older than the last ${keep}: ${removed.join(', ')}`)
}

function runResult(record: Release, heldOverride: boolean, url?: string): RunResult {
  return {
    sha: record.sha, previous: record.previous ?? '', status: record.status, migrations: record.migrations,
    ...(record.backup ? { backup: record.backup } : {}),
    ...(url ? { url } : {}),
    ...(heldOverride ? { heldOverride: true as const } : {}),
    ...(record.note ? { note: record.note } : {}),
  }
}

/** DORA's lead time for changes: from each commit this run brings to now (the median), at most 500 commits. */
async function leadTime(ctx: DeployContext, previous: string, sha: string): Promise<Release['lead']> {
  const log = await ctx.host.exec('git', ['log', '--format=%ct', '--max-count=500', `${previous}..${sha}`], { cwd: ctx.dir })
  if (log.code !== 0) return undefined
  const now = Math.floor(ctx.host.now().getTime() / 1000)
  const ages = log.stdout.split('\n').map(Number).filter((t) => Number.isFinite(t) && t > 0).map((t) => Math.max(0, now - t)).sort((a, b) => a - b)
  if (ages.length === 0) return undefined
  const mid = Math.floor(ages.length / 2)
  const median = ages.length % 2 ? ages[mid] as number : Math.round(((ages[mid - 1] as number) + (ages[mid] as number)) / 2)
  return { commits: ages.length, medianSeconds: median }
}

/** `run` will not redeploy the commit a manual rollback left, unless asked to (`--unhold`). True when it was held and deployed anyway. */
async function refuseHeld(ctx: DeployContext, incoming: string, options: RunOptions): Promise<boolean> {
  const hold = await readHold(ctx)
  if (!hold || hold.sha !== incoming) return false
  if (options.unhold) {
    ctx.host.out.warn(`deploying ${incoming.slice(0, 7)} although a rollback held it (--unhold)`)
    return true
  }
  throw new DeployError(`${incoming.slice(0, 7)} is held: ${hold.note} by ${hold.actor || 'someone'} at ${hold.at} — nothing was changed. Push a fix (the hold ends when the branch moves on), or deploy it anyway with --unhold`, [], 'held')
}

// ── zero-downtime (RFC 0012) ───────────────────────────────────────────────

interface Cutover {
  /** The colour serving before this release; none on the first zero-downtime release. */
  from?: Colour
  to: Colour
  /** `current.sock` points at `to`. */
  switched: boolean
}

/** Start the idle colour on its socket; the serving one keeps serving. */
async function zeroStart(ctx: DeployContext, values: Map<string, string>, port: number, sha: string, planned?: (cut: Cutover) => void): Promise<Cutover> {
  requireSocketDir(await socketDirProblem(ctx), ctx)
  const from = await activeColour(ctx)
  const to = from ? other(from) : 'blue'
  const cut: Cutover = { ...(from ? { from } : {}), to, switched: false }
  planned?.(cut)
  ctx.host.out.ok(isCompose(ctx) ? await composeStartColour(ctx, sha, to) : await pm2StartColour(ctx, values, colourName(ctx, to), listenEnv(ctx, to, port)))
  ctx.host.out.info(from ? `${colourLabel(ctx, from)} keeps serving until ${to} is healthy` : 'the first zero-downtime release: nothing served on the socket yet')
  return cut
}

async function zeroSwitch(ctx: DeployContext, cut: Cutover): Promise<void> {
  await switchTo(ctx, cut.to)
  cut.switched = true
  ctx.host.out.ok(`${currentSocket(ctx.config.app)} → ${cut.to}.sock: the next request reaches ${colourLabel(ctx, cut.to)}`)
}

/** Back as before: the link on the old colour, the new one stopped. */
async function zeroUndo(ctx: DeployContext, cut: Cutover): Promise<void> {
  if (cut.switched && cut.from) {
    await switchTo(ctx, cut.from)
    cut.switched = false
    ctx.host.out.ok(`${currentSocket(ctx.config.app)} → ${cut.from}.sock again`)
  }
  if (await stopColour(ctx, cut.to)) ctx.host.out.info(`${colourLabel(ctx, cut.to)} stopped`)
}

/** A colour's name as its runtime knows it: the pm2 process, or the compose service. */
const colourLabel = (ctx: DeployContext, colour: Colour) => (isCompose(ctx) ? colourService(ctx, colour) : colourName(ctx, colour))
const stopColour = (ctx: DeployContext, colour: Colour) => (isCompose(ctx) ? composeStopService(ctx, colourService(ctx, colour)) : pm2Retire(ctx, colourName(ctx, colour), 'stop'))

/**
 * After the record: the old colour finishes what it was serving, then stops.
 * The legacy process (from before zeroDowntime) goes once the proxy targets the socket.
 */
async function zeroFinish(ctx: DeployContext, cut: Cutover): Promise<void> {
  const drain = drainSeconds(ctx)
  if (cut.from) {
    if (drain > 0) {
      ctx.host.out.info(`${colourLabel(ctx, cut.from)} drains for ${drain}s`)
      await ctx.host.sleep(drain * 1000)
    }
    if (await stopColour(ctx, cut.from)) ctx.host.out.ok(`${colourLabel(ctx, cut.from)} stopped`)
  }
  const legacy = isCompose(ctx) ? composeOf(ctx).upstream.service : processName(ctx.config)
  if (await proxyUsesSocket(ctx)) {
    const retired = isCompose(ctx) ? await composeStopService(ctx, legacy) : await pm2Retire(ctx, legacy, 'delete')
    if (retired) ctx.host.out.ok(`${legacy} ${isCompose(ctx) ? 'stopped' : 'deleted'}: the proxy now targets ${currentSocket(ctx.config.app)}`)
  } else {
    const proxy = ctx.config.proxy
    const unmanaged = proxy?.kind === 'apache' && proxy.managed === false
    ctx.host.out.warn(unmanaged
      // install never writes an unmanaged vhost: the operator moves its ProxyPass lines.
      ? `the proxy still targets the TCP port (served by ${legacy}): in ${(proxy.vhosts ?? []).join(' and ') || 'your vhosts'}, point the API at "unix:${currentSocket(ctx.config.app)}|http://localhost/" (basalt-deploy vhost prints the lines), then apachectl configtest and reload (RFC 0012 §2)`
      : `the proxy still targets the TCP port (served by ${legacy}): to move it to ${currentSocket(ctx.config.app)}, run install-plan, then the root command it prints (RFC 0012 §2)`)
  }
}


async function rollbackTo(ctx: DeployContext, sha: string, values: Map<string, string>, port: number): Promise<{ ok: true } | { ok: false; why: string }> {
  // Compose: the images of `sha` exist (kept by retention), so the rebuild
  // inside restoreCode skips them — a rollback is not a new build.
  await restoreCode(ctx, sha, values)
  if (zeroDowntime(ctx)) {
    // The same cut-over as a run: the rolled-back code starts in the idle colour, then takes the traffic.
    return stepped(ctx, 'release', async () => {
      const cut = await zeroStart(ctx, values, port, sha)
      const health = await healthCheck(ctx, port, sha, socketPath(ctx.config.app, cut.to), cut.to)
      if (!health.ok) {
        await zeroUndo(ctx, cut)
        ctx.host.out.error(`${sha.slice(0, 7)} does not answer either (${health.why}) — ${logsHint(ctx)}`)
        return health
      }
      await zeroSwitch(ctx, cut)
      await zeroFinish(ctx, cut)
      ctx.host.out.ok(`back on ${sha.slice(0, 7)}`)
      return health
    }, `release ${sha.slice(0, 7)}`)
  }
  return stepped(ctx, 'release', async () => {
    ctx.host.out.ok(await release(ctx, values, sha))
    const health = await healthCheck(ctx, port, sha)
    if (health.ok) ctx.host.out.ok(`back on ${sha.slice(0, 7)}`)
    else ctx.host.out.error(`${sha.slice(0, 7)} does not answer either (${health.why}) — ${logsHint(ctx)}`)
    return health
  }, `release ${sha.slice(0, 7)}`)
}

/** `basalt-deploy rollback [--to=<sha>]` — code only; the database stays as it is. */
export async function rollback(ctx: DeployContext, to?: string, options: RunOptions = {}): Promise<number> {
  return locked(ctx, 'rollback', options, false, () => rollbackLocked(ctx, to, options))
}

async function rollbackLocked(ctx: DeployContext, to: string | undefined, options: RunOptions): Promise<number> {
  // The reset below would discard edits on the server, as a deploy would.
  stopOnErrors(ctx, await dirtyFindings(ctx), 'rollback')
  const current = await git(ctx, ['rev-parse', 'HEAD'])
  const releases = await readReleases(ctx)
  let wanted: string | undefined
  if (to !== undefined) {
    if (!/^[0-9a-f]{7,40}$/.test(to)) throw new DeployError(`--to=${to}: a commit sha (7 to 40 hex digits)`)
    const resolved = await ctx.host.exec('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${to}^{commit}`], { cwd: ctx.dir })
    if (resolved.code !== 0) throw new DeployError(`--to=${to} is not a commit in this checkout`)
    wanted = resolved.stdout.trim()
  }
  // The last healthy release before this one; on the first recorded deploy,
  // the commit it was deployed over.
  const target = rollbackTarget(releases, current, wanted)
  if (!target || target === current) throw new DeployError('no earlier release to go back to; pass --to=<sha>')
  const document = await readEnv(ctx)
  const values = allValues(document)
  const port = await resolvePort(ctx, values)
  const since = migrationNames((await git(ctx, ['diff', '--name-only', target, current])).split('\n'))
  if (since.length > 0) {
    ctx.host.out.warn(`the database keeps the migrations applied since ${target.slice(0, 7)}: ${since.join(', ')}`)
    const destructive = since.filter((name) => ctx.config.destructive?.includes(name))
    if (destructive.length > 0) throw new DeployError(`refused: ${destructive.join(', ')} marked destructive — ${target.slice(0, 7)} cannot run on this schema`)
  }
  const back = await rollbackTo(ctx, target, values, port)
  const at = ctx.host.now().toISOString()
  const note = `manual rollback from ${current.slice(0, 7)}`
  await recordRelease(ctx, {
    sha: target, previous: current, at, user: ctx.host.env['USER'] ?? '', migrations: [], action: 'rollback',
    status: back.ok ? 'ok' : 'rollback-unhealthy',
    note: back.ok ? note : `${note}; ${target.slice(0, 7)} does not answer either: ${back.why}`,
  })
  // Whatever the outcome, the commit rolled away from is not redeployed by the next scheduled run.
  await writeHold(ctx, { sha: current, at, actor: ctx.audit?.actor ?? '', note: `rolled back to ${target.slice(0, 7)}` })
  ctx.host.out.info(`${current.slice(0, 7)} is held: \`run\` will not deploy it again until the branch moves on (or --unhold)`)
  ctx.host.out.result?.('rollback', { from: current, to: target, status: back.ok ? 'ok' : 'rollback-unhealthy', held: current })
  if (!back.ok) {
    ctx.host.out.error(`the rollback did not bring a healthy release: ${target.slice(0, 7)} is recorded as rollback-unhealthy — try another with --to=<sha>`)
    return 1
  }
  return 0
}

export async function status(ctx: DeployContext): Promise<number> {
  const { host } = ctx
  const releases = (await readReleases(ctx)).slice(-10).reverse()
  host.out.step(`${ctx.config.app} — last ${releases.length} release(s)`)
  const source = await remoteSource(ctx, gitTarget(ctx))
  host.out.info(`source: ${source.remote}/${source.branch}${source.url ? ` (${source.url})` : ''}`)
  const lock = await readLock(host, ctx.stateDir)
  if (!lock) host.out.info('no deploy running')
  else if (lock.corrupt) host.out.warn(`${lock.path} is not a deploy lock (empty or unreadable): deploys are refused until it is removed`)
  else if (lock.stale) host.out.warn(`stale lock: ${describeHolder(lock.holder!)} — that process is gone; the next deploy takes it over`)
  else host.out.info(`deploy running: ${describeHolder(lock.holder!)}`)
  const hold = await readHold(ctx)
  if (hold) host.out.warn(`held: ${hold.sha.slice(0, 7)} (${hold.note}, by ${hold.actor || 'someone'} at ${hold.at}) — run will not deploy it again; --unhold to override`)
  for (const r of releases) host.out.info(`${r.at}  ${r.sha.slice(0, 7)}  ${r.status.padEnd(18)} ${r.actor && r.actor !== r.user ? `${r.actor} (${r.user})` : r.user}${r.client ? ` from ${r.client}` : ''}${r.migrations.length ? `  +${r.migrations.length} migration(s)` : ''}${r.note ? `  — ${r.note}` : ''}`)
  let running: StatusResult['process']
  if (isCompose(ctx)) {
    const head = (await ctx.host.exec('git', ['rev-parse', 'HEAD'], { cwd: ctx.dir })).stdout.trim()
    const lines = await composeStatus(ctx, head)
    for (const line of lines) host.out.info(line)
    running = { kind: 'compose', lines }
  } else {
    const listed = await pm2List(ctx)
    const process = listed?.find((p) => p.name === processName(ctx.config))
    host.out.info(process ? `pm2 ${process.name}: ${process.status} (pid ${process.pid}, ${process.cwd})` : `pm2 ${processName(ctx.config)}: not running`)
    for (const extra of extraProcesses(ctx.config)) {
      const other = listed?.find((p) => p.name === extra.processName)
      host.out.info(other ? `pm2 ${other.name}: ${other.status} (pid ${other.pid}, port ${extra.port})` : `pm2 ${extra.processName}: not running`)
    }
    running = {
      kind: 'pm2', name: processName(ctx.config), running: process?.status === 'online',
      ...(process?.status ? { status: process.status } : {}),
      ...(typeof process?.pid === 'number' ? { pid: process.pid } : {}),
    }
  }
  if (host.out.result) {
    const active = activeRun(host, lock)
    const last = await lastRun(host, ctx.stateDir)
    host.out.result('status', {
      app: ctx.config.app,
      stateDir: ctx.stateDir,
      lock: lock ? { ...(lock.holder ? { holder: lock.holder } : {}), stale: lock.stale, corrupt: lock.corrupt } : null,
      ...(active ? { activeRun: active } : {}),
      ...(last ? { lastRun: last } : {}),
      hold: hold ?? null,
      releases,
      process: running,
      source,
      ...await subjectsOf(ctx, releases),
      ...linksOf(ctx.config),
    })
  }
  return 0
}

async function subjectsOf(ctx: DeployContext, releases: Release[]): Promise<Pick<StatusResult, 'subjects'>> {
  const subjects = await commitSubjects(ctx, releases.map((r) => r.sha))
  return subjects ? { subjects } : {}
}

/**
 * `basalt-deploy commits --from=<sha> --to=<sha>` — what changed between two
 * commits; `commits --rollback [--to=<sha>]` — what `rollback` would take
 * out of production, to the commit it would choose. Read-only: no lock, no
 * fetch. A list it cannot get is an answer (`unavailable`), not a failure.
 */
export async function commitsCommand(ctx: DeployContext, request: { from: string; to: string } | { rollback: true; to?: string }): Promise<number> {
  const { host } = ctx
  let result: CommitsResult
  if ('rollback' in request) {
    const current = await resolveCommit(ctx, 'HEAD')
    const wanted = request.to === undefined ? undefined : await resolveCommit(ctx, request.to)
    const target = current && (request.to === undefined || wanted) ? rollbackTarget(await readReleases(ctx), current, wanted) : undefined
    result = {
      purpose: 'rollback',
      ...(current ? { from: current } : {}),
      ...(target ? { to: target } : {}),
      commits: !current ? { ok: false, reason: 'git-failed' }
        : request.to !== undefined && !wanted ? { ok: false, reason: 'missing-commit' }
        : !target || target === current ? { ok: false, reason: 'no-previous' }
        : await commitRange(ctx, current, target),
    }
  } else {
    const [from, to] = [await resolveCommit(ctx, request.from), await resolveCommit(ctx, request.to)]
    result = { purpose: 'range', ...(from ? { from } : {}), ...(to ? { to } : {}), commits: from && to ? await commitRange(ctx, from, to) : { ok: false, reason: 'missing-commit' } }
  }
  host.out.info(describeCommits(result.commits))
  if (result.commits.ok) {
    for (const [label, list] of [['+', result.commits.range.added], ['-', result.commits.range.removed]] as const) {
      for (const c of list) host.out.info(`${label} ${c.sha.slice(0, 7)} ${c.subject} (${c.author}${c.at ? `, ${c.at}` : ''})${c.merge ? ' [merge]' : ''}`)
    }
  }
  host.out.result?.('commits', result)
  return 0
}

/**
 * `basalt-deploy restore-drill [--dump=<file>]` (RFC 0011 F): the newest dump
 * (or the one named) restored into a scratch database beside the real one,
 * its tables counted, the scratch database dropped. Under the deploy lock — a
 * drill and a migration never overlap — and recorded in the audit log.
 */
export async function drill(ctx: DeployContext, dump: string | undefined, options: RunOptions = {}): Promise<number> {
  return locked(ctx, 'restore-drill', options, false, async () => {
    const { host } = ctx
    const file = dump ?? await latestDump(ctx)
    if (!file) throw new DeployError(`no dump in ${backupDir(ctx)} yet: a deploy that migrates takes one (or set backup.beforeMigrate: true)`)
    if (dump !== undefined && (!dump.startsWith(backupDir(ctx) + '/') || !dump.endsWith('.dump') || dump.includes('/../'))) throw new DeployError(`--dump must be a .dump in ${backupDir(ctx)}`)
    const values = allValues(await readEnv(ctx))
    const infra = await planInfra(ctx, values)
    const sha = (await host.exec('git', ['rev-parse', 'HEAD'], { cwd: ctx.dir })).stdout.trim()
    host.out.step('restore drill', 'backup')
    let outcome
    try {
      outcome = await restoreDrill(ctx, infra, migrationValues(ctx.config, values, infra.hostUrls), file)
    } catch (error) {
      await appendAudit(ctx, { at: host.now().toISOString(), kind: 'drill', sha, status: 'failed', actor: ctx.audit?.actor ?? '', user: host.env['USER'] ?? String(host.uid()), ...(ctx.audit?.via ? { via: ctx.audit.via } : {}), ...(ctx.audit?.key ? { key: ctx.audit.key } : {}), note: `${file}: ${(error as Error).message}` })
      host.out.result?.('restore-drill', { dump: file, ok: false, error: (error as Error).message })
      throw error
    }
    host.out.stepEnd?.('backup', 'ok', outcome.seconds * 1000)
    host.out.ok(`${file} restores: ${outcome.tables} table(s) in ${outcome.seconds}s (scratch database ${outcome.database}, dropped)`)
    await appendAudit(ctx, { at: host.now().toISOString(), kind: 'drill', sha, status: 'ok', actor: ctx.audit?.actor ?? '', user: host.env['USER'] ?? String(host.uid()), ...(ctx.audit?.via ? { via: ctx.audit.via } : {}), ...(ctx.audit?.key ? { key: ctx.audit.key } : {}), note: `${file}: ${outcome.tables} tables restored in ${outcome.seconds}s` })
    host.out.result?.('restore-drill', { dump: file, ok: true, tables: outcome.tables, seconds: outcome.seconds })
    return 0
  })
}

/**
 * `basalt-deploy request [--note=…]` (RFC 0011 G): fetch, pin the branch's
 * tip, and record a request someone else approves. Changes no code.
 */
export async function requestCommand(ctx: DeployContext, note: string | undefined, options: RunOptions = {}): Promise<number> {
  return locked(ctx, 'request', options, false, async () => {
    const { host } = ctx
    if (!ctx.config.policy?.approval) throw new DeployError('this app has no policy.approval: a run needs no request')
    const target = gitTarget(ctx)
    await git(ctx, fetchArgs(target), { noPrompt: !host.interactive() })
    const sha = await git(ctx, ['rev-parse', '--verify', '--end-of-options', `${target.tracking}^{commit}`])
    const request = await createRequest(ctx, sha, note)
    host.out.ok(`request ${request.id} for ${sha.slice(0, 7)} (${target.branch}), by ${request.requestedBy.actor}${request.requestedBy.key ? ` (${request.requestedBy.key})` : ''}; expires ${request.expiresAt}`)
    if (!request.requestedBy.key) host.out.warn('no SSH key fingerprint (ExposeAuthInfo yes in sshd): the approval tells people apart by their declared name only')
    host.out.info(`someone else approves it: basalt-deploy approve ${request.id}`)
    host.out.result?.('approvals', approvalsResult(ctx, [request]))
    return 0
  })
}

/** `basalt-deploy approve <id>`. */
export async function approveCommand(ctx: DeployContext, id: string | undefined, options: RunOptions = {}): Promise<number> {
  if (!id) throw new DeployError('approve <id>: basalt-deploy approvals lists the requests')
  return locked(ctx, 'approve', options, false, async () => {
    const request = await approveRequest(ctx, id)
    ctx.host.out.ok(`request ${request.id} for ${request.sha.slice(0, 7)} approved by ${request.approvedBy?.actor}: the next run deploys it (until ${request.expiresAt})`)
    ctx.host.out.result?.('approvals', approvalsResult(ctx, [request]))
    return 0
  })
}

/** `basalt-deploy approvals`: the requests and their state; read-only. */
export async function approvalsCommand(ctx: DeployContext): Promise<number> {
  const result = approvalsResult(ctx, await listRequests(ctx))
  if (result.requests.length === 0) ctx.host.out.info(result.required ? 'no approval requests yet: basalt-deploy request' : 'this app has no policy.approval')
  for (const r of result.requests.slice(-20)) {
    ctx.host.out.info(`${r.id} ${r.state.padEnd(8)} ${r.sha.slice(0, 7)} by ${r.requestedBy.actor}${r.approvedBy ? `, approved by ${r.approvedBy.actor}` : ''}${r.note ? ` — ${r.note}` : ''}`)
  }
  ctx.host.out.result?.('approvals', result)
  return 0
}

/** What `plan` says of the approval: the commit a run would bring and its request. */
async function planApproval(ctx: DeployContext, commits: Commits): Promise<{ required: true; sha?: string; request?: ApprovalRequest }> {
  // The commit list may be unreadable; the remote branch's tip still says what a run would bring.
  let sha = commits.ok ? commits.range.to : undefined
  if (!sha) {
    const tip = await ctx.host.exec('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${gitTarget(ctx).tracking}^{commit}`], { cwd: ctx.dir })
    sha = tip.code === 0 && /^[0-9a-f]{40}$/.test(tip.stdout.trim()) ? tip.stdout.trim() : undefined
  }
  if (!sha) return { required: true }
  const result = approvalsResult(ctx, (await listRequests(ctx)).filter((r) => r.sha === sha))
  const request = result.requests.find((r) => r.state === 'approved') ?? result.requests.find((r) => r.state === 'pending')
  return { required: true, sha, ...(request ? { request } : {}) }
}

/** The app's public addresses (0.13.5): behind apache() or caddy() only — no proxy, no public address. */
export function appLinks(config: DeployContext['config']): AppLinks | undefined {
  const proxy = config.proxy
  if (proxy?.kind !== 'apache' && proxy?.kind !== 'caddy') return undefined
  const base = `https://${config.domain}`
  const prefix = proxy.apiPrefix.replace(/\/$/, '')
  return {
    app: `${base}/`,
    ...(prefix ? { api: `${base}${prefix}/` } : {}),
    health: `${base}${prefix}${config.health?.path ?? '/health'}`,
    ...(config.tenants === 'subdomain' ? { tenants: `https://*.${config.domain}/` } : {}),
  }
}

const linksOf = (config: DeployContext['config']): { links?: AppLinks } => {
  const links = appLinks(config)
  return links ? { links } : {}
}

export { proxyUsesSocket } from './zero.js'
