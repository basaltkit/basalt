/**
 * The machine protocol of `basalt-deploy` (RFC 0008): the NDJSON events a
 * command writes under `--json`, the answer lines `--answers=stdin` reads,
 * and the parsers for both.
 *
 * This module is pure: types, constants and two parsers, no Node API and no
 * import that runs code. A program that drives the CLI (the phase-2 local UI)
 * imports it as `@basaltkit/deploy/protocol` without loading the CLI.
 */

// ── the data the payloads carry ────────────────────────────────────────────
// Declared here, and re-exported where the code uses them, so that this
// module imports nothing: its declarations need no Node types (a renderer or
// browser UI type-checks against them without @types/node).

export interface Finding {
  /** The RFC 0006 §5 check id (`C1`…`C12`) or a step name. */
  id: string
  level: 'error' | 'warning'
  message: string
  /** One line the operator can act on. */
  fix?: string
}

/** Who holds `deploy.lock`. */
export interface LockHolder {
  pid: number
  host: string
  startedAt: string
  actor: string
  command: string
  /** The run this deploy writes its events to (`--json`, RFC 0008 §8.3): what `attach` and `cancel` name. */
  runId?: string
}

/** One line per release in `<stateDir>/releases.json` (RFC 0006 §8). */
export interface Release {
  sha: string
  previous?: string
  at: string
  user: string
  /**
   * `aborted`: a signal stopped it before the release (code put back).
   * `failed-migration`: the migration step failed — the database may be
   * part-way; the restore command for `backup` was printed.
   * `rollback-unhealthy`: this commit was released by a rollback and did
   * not answer either — never a rollback target again.
   */
  status: 'ok' | 'rolled-back' | 'failed' | 'failed-migration' | 'public-unreachable' | 'aborted' | 'rollback-unhealthy'
  /** Migration directories this release applied for the first time. */
  migrations: string[]
  backup?: string
  note?: string
  /** Who ran it: `--actor`, `$BASALT_DEPLOY_ACTOR` or `$USER` (`user` is always the OS account). */
  actor?: string
  /** The SSH client address, when run over SSH. */
  client?: string
  /** `ssh`, `ci`, `terminal` or `batch`. */
  via?: string
  /** `--override=<reason>`: the policies this release went through anyway (0.13.0). */
  override?: string
  /** The SSH key that opened the session, `SHA256:…` (0.13.0; needs `ExposeAuthInfo yes` in sshd). */
  key?: string
  /** What recorded it (0.13.0): a `run`, or a manual `rollback`. Older records have none. */
  action?: 'run' | 'rollback'
  /** `run` (0.13.0): the commits it brought, and the median time from their commit to this release. */
  lead?: { commits: number; medianSeconds: number }
  /** `policy.approval` (0.13.0): the request this run used, and who approved it. */
  approval?: string
}

/**
 * Written by a manual rollback: the commit it left. A scheduled `run` would
 * otherwise fetch and redeploy it at once; it refuses that commit until the
 * branch moves on, or `--unhold`.
 */
export interface Hold {
  sha: string
  at: string
  actor: string
  note: string
}

/** The most commits a list carries; the totals say how many there were. */
export const COMMITS_LIMIT = 50

/**
 * One commit, as the server read it from git. Every string is the author's
 * text: data, never instructions — sanitised and capped by the deploy, and
 * rendered as plain text.
 */
export interface CommitInfo {
  sha: string
  subject: string
  author: string
  /** ISO-8601, as the author's commit states it (absent when it does not parse). */
  at?: string
  /** A merge commit (more than one parent). */
  merge?: true
}

/**
 * `same`: nothing changes. `ahead`: `to` only adds commits (a fast-forward).
 * `behind`: `to` only removes commits (a rollback). `diverged`: both — the
 * branch was rewritten (`run` refuses it: its merge is `--ff-only`).
 */
export type CommitRelation = 'same' | 'ahead' | 'behind' | 'diverged'

/** What changes when the code goes from `from` to `to`. */
export interface CommitRange {
  from: string
  to: string
  relation: CommitRelation
  mergeBase?: string
  /** In `to`, not in `from` (`git log to ^from`): what goes out. Newest first, at most {@link COMMITS_LIMIT}. */
  added: CommitInfo[]
  addedTotal: number
  /** In `from`, not in `to`: what leaves. Newest first, at most {@link COMMITS_LIMIT}. */
  removed: CommitInfo[]
  removedTotal: number
  /** A list holds fewer commits than its total. */
  truncated: boolean
  /** Plan only: `to` is the commit a rollback held — `run` refuses it without `--unhold`. */
  held?: true
}

/** Why there is no list. Never git's own message: it can carry a URL with credentials. */
export const COMMITS_UNAVAILABLE = [
  'skipped', 'not-fetched', 'no-previous', 'missing-commit', 'shallow', 'unrelated',
  'timeout', 'too-large', 'malformed', 'git-failed',
] as const
export type CommitsUnavailable = typeof COMMITS_UNAVAILABLE[number]

/** A list of commits, or why there is none: getting it never stops a command. */
export type Commits = { ok: true; range: CommitRange } | { ok: false; reason: CommitsUnavailable }

export type PlanProxy =
  | { kind: 'none' }
  | { kind: 'apache'; managed: boolean; vhost: string; webRoot: string; apiPrefix: string; certName?: string; root?: string; headers?: Record<string, string | false> }
  | { kind: 'caddy'; managed: boolean; webRoot: string; apiPrefix: string; onDemandTls?: { ask: string }; extra?: string; root?: string }

/** What `install` needs, written by `install-plan` as plain JSON (RFC 0006 §11.4): data only, validated again by root. */
export interface InstallPlan {
  kind: 'basalt-deploy/install-plan'
  version: 1
  app: string
  domain: string
  tenants: 'subdomain' | 'none'
  /** The checkout, absolute. install checks it is the app user's own directory. */
  dir: string
  /** The upstream port the proxy site points at. */
  port: number
  proxy: PlanProxy
  /** The `.env` and mirrors OUTSIDE the checkout — always directly in `/etc/<app>/`. */
  envFiles: string[]
  /** The app uses Docker (dedicated infra or the compose runtime). */
  docker: boolean
  /** `bootstrap` settings, for `bootstrap` only. */
  bootstrap?: { swapGb?: number; firewall?: boolean }
  /** `system.packages`: apt package names root installs when missing (bootstrap, install). */
  system?: { packages: string[] }
  /** `pm2({ zeroDowntime: true })` (0.13.0): install makes /run/basalt/<app> for the sockets (RFC 0012). */
  zeroDowntime?: boolean
  /**
   * `pm2({ user })` (BK-U25): the system user the app runs as. install creates
   * it when missing (no login, its own group), puts the deploy user in that
   * group and lets the deploy user — only it — run commands as it, without a password.
   */
  appUser?: string
  /** The @basaltkit/deploy version that wrote the plan (informational). */
  tool: string
}

/** The protocol version: `--json` and `--json=1`. */
export const PROTOCOL_VERSION = 1

/** The steps a command reports, a closed set (`step-start`/`step-end`). */
export const STEP_IDS = [
  'lock', 'preflight', 'fetch', 'env', 'infra', 'build', 'validate', 'backup', 'migrate',
  'release', 'health', 'verify', 'record', 'restore', 'plan', 'check',
] as const
export type StepId = typeof STEP_IDS[number]

export const ERROR_CODES = [
  'locked', 'aborted', 'config', 'refused-root', 'preflight', 'held', 'release-failed', 'failed',
  'answer-missing', 'answer-invalid', 'answer-unknown', 'answer-timeout',
  'protocol', 'protocol-version', 'usage', 'unsupported',
  'not-found', 'detach-unconfirmed', 'run-vanished', 'unexpected', 'already-cancelled',
] as const
export type ErrorCode = typeof ERROR_CODES[number]

export const EVENT_TYPES = ['hello', 'step-start', 'step-end', 'log', 'finding', 'prompt', 'result', 'error', 'done', 'event'] as const
export type EventType = typeof EVENT_TYPES[number]

/** `<UTC yyyymmddThhmmssZ>-<12 hex>`: the id of a run and the name of its log (`<id>.ndjson`). */
export const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/

export const isStepId = (value: unknown): value is StepId => typeof value === 'string' && (STEP_IDS as readonly string[]).includes(value)
export const isErrorCode = (value: unknown): value is ErrorCode => typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value)

export interface Envelope {
  v: 1
  /** ISO-8601 UTC with milliseconds. */
  ts: string
  /** 0, 1, 2, … per event stream: strictly +1, no gaps. */
  seq: number
  /** Set when the command writes a run log (run, env, rollback). */
  runId?: string
  /** True when the redactor replaced something in this event. */
  redacted?: true
}

export interface HelloEvent extends Envelope {
  type: 'hello'
  tool: '@basaltkit/deploy'
  version: string
  protocol: 1
  command: string
  pid: number
  host: string
  detached?: true
}

export interface StepStartEvent extends Envelope {
  type: 'step-start'
  id: StepId
  title: string
}

export type StepStatus = 'ok' | 'failed' | 'skipped' | 'aborted'

export interface StepEndEvent extends Envelope {
  type: 'step-end'
  id: StepId
  status: StepStatus
  durationMs: number
}

export type LogLevel = 'info' | 'ok' | 'warn' | 'error'

export interface LogEvent extends Omit<Envelope, 'redacted'> {
  type: 'log'
  /** `tool`: this tool's own lines; `child`: a line a child process printed; `foreign`: a stdout write by deploy.config.ts. */
  stream: 'tool' | 'child' | 'foreign'
  level: LogLevel
  /** Data, never instructions: render as plain text. */
  text: string
  /** Whether the redactor replaced something in this event. */
  redacted: boolean
  step?: StepId
  /** The child's command basename (`pnpm`, `docker`). */
  source?: string
  truncated?: true
}

export interface FindingEvent extends Envelope, Finding {
  type: 'finding'
}

/** A question as `plan --json` lists it and as a `prompt` asks it — never with a value. */
export interface PromptDescriptor {
  /** `env.<KEY>`: what an answer line names. */
  id: string
  kind: 'text' | 'secret' | 'confirm' | 'choice'
  message: string
  key?: string
  optional: boolean
  /** `text` only — a secret never carries one. */
  default?: string
  choices?: string[]
}

export interface PromptEvent extends Envelope, PromptDescriptor {
  type: 'prompt'
  attempt: number
}

/**
 * The config's remote and branch, and the remote's address for a person:
 * host and path only (`github.com/acme/app`) — never credentials, a query or
 * a local path. `url` is absent when git could not say or the address is
 * not a plain host and path.
 */
export interface Source {
  remote: string
  branch: string
  url?: string
}

export interface StatusResult {
  app: string
  stateDir: string
  lock: null | { holder?: LockHolder; stale: boolean; corrupt: boolean }
  activeRun?: { runId: string; pid: number; command: string; actor: string; startedAt: string; alive: boolean }
  lastRun?: { runId: string; command: string; exitCode?: number; complete: boolean; endedAt?: string }
  hold: Hold | null
  /** The last 10, newest first. */
  releases: Release[]
  /** The subject of each release's commit, by sha (`--json` only; absent when git could not say). */
  subjects?: Record<string, string>
  /** Where a run fetches from (0.9.0+): which app a target really is. */
  source?: Source
  process: { kind: 'pm2'; name: string; status?: string; pid?: number; running: boolean } | { kind: 'compose'; lines: string[] }
  /** Where the app answers (0.13.5+): with a proxy only — without one there is no public address. */
  links?: AppLinks
}

/** The app's public addresses, from the config: what the UI links to. */
export interface AppLinks {
  /** `https://<domain>/`. */
  app: string
  /** `https://<domain><apiPrefix>/`, when the API has a prefix. */
  api?: string
  /** The health check through the proxy. */
  health: string
  /** `tenants: 'subdomain'`: the pattern, not a link (`https://*.<domain>/`). */
  tenants?: string
}

export interface CheckResult {
  file: string
  app: string
  runtime: 'pm2' | 'compose'
  proxy?: string
  types: 'ok' | 'failed' | 'not-typescript' | 'no-tsc'
}

export interface PlanResult {
  findings: Finding[]
  /** The lines `plan` prints, split at the first ': '. */
  lines: Array<{ step: string; text: string }>
  /** What `env`/`run` would ask now: send the answers with `--answers=stdin`. */
  questions: PromptDescriptor[]
  /** `plan` exits 1. */
  blocking: boolean
  /** What a run would deploy: from the checkout's HEAD to the branch's tip on the remote. */
  commits?: Commits
  /** `policy.confirm` (0.13.0): a run needs `--yes=<app>` (the UI asks to type the name). */
  confirm?: { app: string }
  /** `policy.approval` (0.13.0): the commit a run would bring, and its request, if any. */
  approval?: { required: true; sha?: string; request?: ApprovalRequest }
}

/** `commits`: the commits between two releases, or what a rollback would take out of production. */
export interface CommitsResult {
  /** `range`: `--from`/`--to`. `rollback`: from HEAD to the commit `rollback` would go back to. */
  purpose: 'range' | 'rollback'
  from?: string
  to?: string
  commits: Commits
}

export interface RunResult {
  sha: string
  previous: string
  status: Release['status']
  migrations: string[]
  backup?: string
  url?: string
  heldOverride?: true
  /** Why it did not end `ok` (a key or a step, never a value). */
  note?: string
}

export interface RollbackResult {
  from: string
  to: string
  status: 'ok' | 'rollback-unhealthy'
  held: string
}

export interface EnvResult {
  file: string
  changes: Array<{ kind: 'set' | 'remove'; key: string; reason: string }>
  port?: number
}

export interface DetachResult {
  runId: string
  pid: number
  log: string
}

export interface CancelResult {
  runId: string
  pid: number
  signal: 'SIGTERM'
  second: boolean
}

export interface InstallPlanResult {
  plan: InstallPlan
  path?: string
  rootCommand: string
}

/**
 * `metrics` (0.12.0+): what the server has left — read-only, no lock. Sizes in
 * bytes. Other applications' images are summed, never named.
 */
export interface MetricsResult {
  app: string
  host: string
  at: string
  /** One per mount the deploy writes to (checkout, state, Docker's root), deduplicated. */
  disks: Array<{ mount: string; paths: string[]; sizeBytes: number; usedBytes: number; availBytes: number; usedPercent: number }>
  /** Linux only. */
  memory?: { totalBytes: number; availableBytes: number; swapTotalBytes: number; swapFreeBytes: number }
  load?: { one: number; five: number; fifteen: number; cpus?: number }
  uptimeSeconds?: number
  /** When the app uses Docker (dedicated infra or the compose runtime). */
  docker?:
    | {
      ok: true
      images?: DockerSpace
      buildCache?: DockerSpace
      volumes?: DockerSpace
      containers: Array<{ name: string; image: string; state: string; status: string }>
      /** This app's images (`<tag>:<sha>`), and whether a running container uses each. */
      appImages: Array<{ ref: string; sizeBytes: number; created: string; inUse: boolean }>
      otherImages: { count: number; sizeBytes: number }
    }
    | { ok: false; reason: string }
  /** What the server runs the app with (0.13.6): Node and where it comes from, the tools, the OS, the addresses, zero-downtime, TLS. */
  environment?: EnvironmentInfo
  /** What `plan`/`run` refuse (error) and warn about. */
  thresholds: { disk: { error: { freeBytes: number; usedPercent: number }; warning: { freeBytes: number; usedPercent: number } } }
  findings: Finding[]
}

/** `metrics.environment` (0.13.6). Read on demand, in the same call; nothing is kept on the server. */
export interface EnvironmentInfo {
  /** The @basaltkit/deploy that answered. */
  deployVersion: string
  /** The `node` on PATH — the one the deploy builds with — and where it comes from. */
  node: { version: string; execPath: string; source: 'nvm' | 'volta' | 'fnm' | 'asdf' | 'system' | 'other'; user: string; engines?: string }
  packageManager?: { name: string; version: string }
  os?: { name?: string; kernel?: string }
  /** The server's own addresses (`hostname -I`). The public IP is not looked up: that would ask a third party. */
  addresses: string[]
  /** What the domain resolves to from the server (`getent ahosts`). */
  domain: { name: string; resolvesTo: string[] }
  /** Groups of the user running the deploy. */
  groups?: string[]
  /** pm2 runtime: its version and the Node each of this app's processes runs with. */
  pm2?: { version?: string; processes: Array<{ name: string; status: string; nodeVersion?: string; interpreter?: string }> }
  docker?: { version: string; rootless: boolean; compose?: string; userInGroup: boolean }
  proxy?: { kind: 'apache' | 'caddy'; version?: string }
  zeroDowntime?: { activeColour?: 'blue' | 'green'; currentSocket: boolean; proxyOnSocket: boolean }
  tls?: { validTo: string; daysLeft: number; trusted: boolean; names: string[] }
}
/** One line of `<stateDir>/audit.log` (0.13.0): chained by `prev`, the SHA-256 of the line before. */
export interface AuditEntry {
  v: 1
  seq: number
  at: string
  kind: 'release' | 'hold' | 'drill' | 'request' | 'approve'
  app: string
  sha: string
  previous?: string
  status?: Release['status']
  actor?: string
  user?: string
  via?: string
  client?: string
  key?: string
  override?: string
  note?: string
  action?: 'run' | 'rollback'
  lead?: { commits: number; medianSeconds: number }
  approval?: string
  /** SHA-256 of the line before (64 zeros for the first). */
  prev: string
  /** SHA-256 of this entry without `hash`: an edit to any line shows. */
  hash?: string
}

/** `audit` (0.13.0+): the log's entries (the last 500) and whether its chain holds. */
export interface AuditResult {
  path: string
  entries: AuditEntry[]
  total: number
  /** `head`: the last line's hash — what the syslog line's `chain=` anchors off the server. */
  verified: { ok: boolean; lines: number; head?: string; brokenAt?: number; reason?: string }
}

/** A two-person approval request (0.13.0), in `<stateDir>/approvals/<id>.json`. */
export interface ApprovalRequest {
  id: string
  /** The exact commit it allows. */
  sha: string
  state: 'pending' | 'approved' | 'used' | 'expired'
  requestedBy: { actor: string; key?: string }
  requestedAt: string
  expiresAt: string
  note?: string
  approvedBy?: { actor: string; key?: string }
  approvedAt?: string
  usedAt?: string
}

/** `request`, `approve`, `approvals` (0.13.0+). */
export interface ApprovalsResult {
  required: boolean
  requests: ApprovalRequest[]
}

/** `restore-drill` (0.13.0+): the dump restored into a scratch database, and what came back. */
export interface DrillResult {
  dump: string
  ok: boolean
  tables?: number
  seconds?: number
  error?: string
}

/** `notify` (0.13.0+): a test message to each target, and each one's answer. */
export interface NotifyResult {
  targets: Array<{ name: string; ok: boolean; status?: number; error?: string }>
}

export interface DockerSpace { sizeBytes: number; reclaimableBytes: number; count: number }

export interface ResultPayloads {
  status: StatusResult
  metrics: MetricsResult
  notify: NotifyResult
  audit: AuditResult
  'restore-drill': DrillResult
  approvals: ApprovalsResult
  check: CheckResult
  plan: PlanResult
  run: RunResult | DetachResult
  rollback: RollbackResult | DetachResult
  env: EnvResult
  cancel: CancelResult
  'install-plan': InstallPlanResult
  commits: CommitsResult
}
export type ResultCommand = keyof ResultPayloads

export type ResultEvent = Envelope & { type: 'result' } & { [C in ResultCommand]: { command: C; data: ResultPayloads[C] } }[ResultCommand]

export interface ErrorEvent extends Envelope {
  type: 'error'
  code: ErrorCode
  message: string
  hint?: string
  /** `locked` only: who holds the lock. */
  holder?: LockHolder
  /** The blocking findings (`preflight`). */
  findings?: Finding[]
}

export interface DoneEvent extends Envelope {
  type: 'done'
  exitCode: number
}

/** `attach`: one event of the run, as the run wrote it (`event.seq` is the resume key). */
export interface AttachedEvent extends Envelope {
  type: 'event'
  event: DeployEvent
}

export type DeployEvent =
  | HelloEvent | StepStartEvent | StepEndEvent | LogEvent | FindingEvent | PromptEvent
  | ResultEvent | ErrorEvent | DoneEvent | AttachedEvent

/** What the writer sets (`redacted` too, which a body may leave out). */
type EnvelopeKey = 'v' | 'ts' | 'seq' | 'runId'
type Body<E> = E extends unknown ? Omit<E, EnvelopeKey> : never
/** An event as a command emits it; the writer adds the envelope. */
export type EventBody = Body<DeployEvent>

// ── parsing ────────────────────────────────────────────────────────────────

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === 'string'
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const optional = (value: unknown, check: (v: unknown) => boolean) => value === undefined || check(value)
const LEVELS = ['info', 'ok', 'warn', 'error']
const STATUSES = ['ok', 'failed', 'skipped', 'aborted']

function findingShape(e: Record<string, unknown>): boolean {
  return isString(e['id']) && (e['level'] === 'error' || e['level'] === 'warning') && isString(e['message']) && optional(e['fix'], isString)
}

/** The fields each known type must have, with their types. Unknown fields are allowed (additive within v1). */
const SHAPES: Record<EventType, (e: Record<string, unknown>) => boolean> = {
  hello: (e) => e['tool'] === '@basaltkit/deploy' && isString(e['version']) && e['protocol'] === 1 && isString(e['command']) && isCount(e['pid']) && isString(e['host']),
  'step-start': (e) => isStepId(e['id']) && isString(e['title']),
  'step-end': (e) => isStepId(e['id']) && STATUSES.includes(e['status'] as string) && isCount(e['durationMs']),
  log: (e) => ['tool', 'child', 'foreign'].includes(e['stream'] as string) && LEVELS.includes(e['level'] as string) && isString(e['text'])
    && typeof e['redacted'] === 'boolean' && optional(e['step'], isStepId) && optional(e['source'], isString),
  finding: findingShape,
  prompt: (e) => isString(e['id']) && ['text', 'secret', 'confirm', 'choice'].includes(e['kind'] as string) && isString(e['message'])
    && typeof e['optional'] === 'boolean' && isCount(e['attempt']) && (e['kind'] !== 'secret' || e['default'] === undefined),
  result: (e) => isString(e['command']) && isObject(e['data']),
  error: (e) => isErrorCode(e['code']) && isString(e['message']) && optional(e['hint'], isString)
    && optional(e['findings'], (f) => Array.isArray(f) && f.every((x) => isObject(x) && findingShape(x))),
  done: (e) => isCount(e['exitCode']),
  event: (e) => isObject(e['event']) && checkEvent(e['event'], false).ok,
}

function checkEvent(value: unknown, allowWrapper: boolean): Parsed<DeployEvent> {
  if (!isObject(value)) return { ok: false, error: 'not a JSON object' }
  if (value['v'] !== PROTOCOL_VERSION) return { ok: false, error: `v is ${JSON.stringify(value['v'])}, not ${PROTOCOL_VERSION}` }
  if (!isString(value['type'])) return { ok: false, error: 'no type' }
  if (!isString(value['ts'])) return { ok: false, error: 'no ts' }
  if (!isCount(value['seq'])) return { ok: false, error: 'seq is not a whole number' }
  if (!optional(value['runId'], (r) => isString(r) && RUN_ID.test(r))) return { ok: false, error: 'runId is malformed' }
  // `redacted` is `true` or absent — except in a log event, where it is always a boolean.
  if (value['type'] !== 'log' && !optional(value['redacted'], (r) => r === true)) return { ok: false, error: 'redacted is not true' }
  const type = value['type'] as EventType
  const shape = SHAPES[type] as ((e: Record<string, unknown>) => boolean) | undefined
  // A type this reader does not know: valid, skipped by the caller (additive within v1).
  if (!shape) return { ok: true, value: value as unknown as DeployEvent }
  // An attached event never nests another one.
  if (!allowWrapper && type === 'event') return { ok: false, error: 'nested event' }
  if (!shape(value)) return { ok: false, error: `malformed ${type} event` }
  return { ok: true, value: value as unknown as DeployEvent }
}

/**
 * One NDJSON line of `--json` output, checked: the envelope, the version and
 * the fields of each known type. A line that does not pass is not an event —
 * a reader treats the stream as corrupt and stops. A type it does not know is
 * returned as is (`known: false`), to be skipped.
 */
export function parseEvent(line: string): Parsed<DeployEvent> & { known?: boolean } {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return { ok: false, error: 'not JSON' }
  }
  const checked = checkEvent(value, true)
  if (!checked.ok) return checked
  return { ...checked, known: (EVENT_TYPES as readonly string[]).includes(checked.value.type) }
}

// ── answers (--answers=stdin) ──────────────────────────────────────────────

export interface AnswerLine {
  v: 1
  type: 'answer'
  /** `env.<KEY>`. */
  id: string
  value: string
}

/** Per line, and in all. */
export const MAX_ANSWER_LINE_BYTES = 64 * 1024
export const MAX_ANSWER_LINES = 256
export const ANSWER_ID = /^env\.[A-Z_][A-Z0-9_]*$/

/**
 * One answer line, strictly: `v` 1, `type` `answer`, an `env.<KEY>` id and a
 * string value without NUL. Only these fields are read; others are ignored.
 * The error never quotes the value.
 */
export function parseAnswerLine(line: string): Parsed<AnswerLine> {
  if (new TextEncoder().encode(line).length > MAX_ANSWER_LINE_BYTES) return { ok: false, error: `an answer line is larger than ${MAX_ANSWER_LINE_BYTES} bytes` }
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return { ok: false, error: 'an answer line is not JSON' }
  }
  if (!isObject(value)) return { ok: false, error: 'an answer line is not a JSON object' }
  if (value['v'] !== PROTOCOL_VERSION) return { ok: false, error: `an answer line has v ${JSON.stringify(value['v']) ?? 'missing'}, not ${PROTOCOL_VERSION}` }
  if (value['type'] !== 'answer') return { ok: false, error: 'an answer line\'s type is not "answer"' }
  const id = value['id']
  if (!isString(id) || !ANSWER_ID.test(id)) return { ok: false, error: 'an answer line\'s id is not env.<KEY>' }
  const answer = value['value']
  if (!isString(answer)) return { ok: false, error: `the answer for ${id} is not a string` }
  if (answer.includes('\u0000')) return { ok: false, error: `the answer for ${id} contains NUL` }
  return { ok: true, value: { v: 1, type: 'answer', id, value: answer } }
}
