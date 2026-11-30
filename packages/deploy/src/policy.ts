import { DeployError, type DeployContext, type Finding } from './context.js'
import { approvalProblems, type ApprovalConfig } from './approval.js'
import { secretsReader } from './notify.js'

/**
 * Policies as code (RFC 0011 §2): when a deploy may run, and what the commit
 * it brings must prove. Each rule is an error finding; `--override=<reason>`
 * lets one run through, recorded on the release and notified. A rollback is
 * never stopped by time: restoring service is not a change.
 */

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'
const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']

export interface PolicyConfig {
  /** Periods when nothing is deployed (a release, an audit, the holidays). `from`/`to` ISO 8601, `to` excluded. */
  freeze?: Array<{ from: string; to: string; reason: string }>
  /** When deploys are allowed: these days, between these hours (`[9, 17]` = 09:00–16:59), in this time zone. */
  windows?: { days?: Weekday[]; hours?: [number, number]; tz?: string }
  /**
   * The incoming commit is green on GitHub: its combined status is `success`
   * and every check run completed as success, neutral or skipped.
   * `token` names a key of `<stateDir>/deploy.env` (or the environment).
   */
  requireChecks?: { provider: 'github'; repo: string; token?: string }
  /**
   * The incoming commit is signed (`git verify-commit`). With
   * `allowedSigners`, an absolute path on the server, SSH signatures are
   * checked against that file — keep it out of the repository.
   */
  requireSigned?: { allowedSigners?: string }
  /** `run` asks to type the app's name; without a terminal, `--yes=<app>`. */
  confirm?: boolean
  /** Two-person approval (`request`, then someone else's `approve`): never overridden. */
  approval?: ApprovalConfig
}

export const OVERRIDE_MIN = 10

const ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export function policyProblems(policy: PolicyConfig | undefined): string[] {
  if (policy === undefined) return []
  const problems: string[] = []
  for (const [i, f] of (policy.freeze ?? []).entries()) {
    if (!ISO.test(String(f?.from)) || !ISO.test(String(f?.to)) || !(Date.parse(f.from) < Date.parse(f.to))) problems.push(`policy.freeze[${i}] needs ISO dates with from before to`)
    if (typeof f?.reason !== 'string' || f.reason.trim() === '') problems.push(`policy.freeze[${i}].reason says why (it is shown to whoever is refused)`)
  }
  const w = policy.windows
  if (w) {
    if (w.days !== undefined && (!Array.isArray(w.days) || w.days.length === 0 || w.days.some((d) => !WEEKDAYS.includes(d)))) problems.push(`policy.windows.days lists days among ${WEEKDAYS.join(', ')}`)
    if (w.hours !== undefined && (!Array.isArray(w.hours) || w.hours.length !== 2 || !w.hours.every((h) => Number.isInteger(h) && h >= 0 && h <= 24) || w.hours[0] >= w.hours[1])) problems.push('policy.windows.hours is [start, end) in whole hours, 0–24, start before end')
    if (w.tz !== undefined && !validZone(w.tz)) problems.push(`policy.windows.tz "${w.tz}" is not an IANA time zone (e.g. Africa/Luanda)`)
  }
  const c = policy.requireChecks
  if (c) {
    if (c.provider !== 'github') problems.push("policy.requireChecks.provider is 'github'")
    if (!REPO.test(String(c.repo))) problems.push('policy.requireChecks.repo is owner/name')
    if (c.token !== undefined && !KEY.test(c.token)) problems.push('policy.requireChecks.token names a key of deploy.env, never the token itself')
  }
  const s = policy.requireSigned
  if (s?.allowedSigners !== undefined && (typeof s.allowedSigners !== 'string' || !s.allowedSigners.startsWith('/') || s.allowedSigners.includes('\0'))) problems.push('policy.requireSigned.allowedSigners is an absolute path on the server')
  problems.push(...approvalProblems(policy.approval))
  return problems
}

function validZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** Weekday and hour of `at` in `tz`. */
function local(at: Date, tz: string | undefined): { day: Weekday; hour: number; label: string } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz ?? 'UTC', weekday: 'short', hour: 'numeric', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  const day = get('weekday').slice(0, 3).toLowerCase() as Weekday
  return { day, hour: Number(get('hour')), label: `${get('weekday')} ${get('hour')}:${get('minute')} ${tz ?? 'UTC'}` }
}

/** Freeze and windows, at `now`. */
export function timeFindings(policy: PolicyConfig | undefined, now: Date): Finding[] {
  if (!policy) return []
  const findings: Finding[] = []
  for (const f of policy.freeze ?? []) {
    if (now.getTime() >= Date.parse(f.from) && now.getTime() < Date.parse(f.to)) {
      findings.push({ id: 'policy.freeze', level: 'error', message: `deploys are frozen until ${f.to}: ${f.reason}`, fix: 'wait for the end of the freeze, or --override="<why this cannot wait>"' })
    }
  }
  const w = policy.windows
  if (w && (w.days || w.hours)) {
    const at = local(now, w.tz)
    const dayOk = !w.days || w.days.includes(at.day)
    const hourOk = !w.hours || (at.hour >= w.hours[0] && at.hour < w.hours[1])
    if (!dayOk || !hourOk) {
      const when = [w.days ? w.days.join(', ') : 'any day', w.hours ? `${String(w.hours[0]).padStart(2, '0')}:00–${String(w.hours[1]).padStart(2, '0')}:00` : 'any hour'].join(', ')
      findings.push({ id: 'policy.window', level: 'error', message: `outside the deploy window (${when} ${w.tz ?? 'UTC'}): it is ${at.label}`, fix: 'deploy inside the window, or --override="<why this cannot wait>"' })
    }
  }
  return findings
}

/** What the commit must prove: green on GitHub, signed. */
export async function commitFindings(ctx: DeployContext, sha: string): Promise<Finding[]> {
  const policy = ctx.config.policy
  if (!policy) return []
  const findings: Finding[] = []
  if (policy.requireSigned) {
    const args = [...(policy.requireSigned.allowedSigners ? ['-c', `gpg.ssh.allowedSignersFile=${policy.requireSigned.allowedSigners}`] : []), 'verify-commit', '--end-of-options', sha]
    const verified = await ctx.host.exec('git', args, { cwd: ctx.dir })
    if (verified.code !== 0) {
      const why = (verified.stderr || verified.stdout).trim().split('\n').filter(Boolean).at(-1) ?? 'no valid signature'
      findings.push({ id: 'policy.signed', level: 'error', message: `${sha.slice(0, 7)} is not signed by an allowed key: ${why}`, fix: 'sign the commit (git commit -S) with a key in the allowed signers, or --override="<why>"' })
    }
  }
  if (policy.requireChecks) findings.push(...await githubFindings(ctx, policy.requireChecks, sha))
  return findings
}

async function githubFindings(ctx: DeployContext, checks: NonNullable<PolicyConfig['requireChecks']>, sha: string): Promise<Finding[]> {
  const get = await secretsReader(ctx)
  const token = checks.token ? get(checks.token) : undefined
  if (checks.token && !token) return [{ id: 'policy.checks', level: 'error', message: `${checks.token} is not set: the commit's checks cannot be read`, fix: `put ${checks.token}=<a read-only token> in the deploy.env of the state directory` }]
  const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'user-agent': 'basalt-deploy', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) }
  const base = `https://api.github.com/repos/${checks.repo}/commits/${sha}`
  const read = async (path: string): Promise<Record<string, unknown> | string> => {
    const answer = await ctx.host.httpRequest(`${base}${path}`, { method: 'GET', headers, timeoutMs: 10_000 })
    if ('error' in answer) return answer.error
    if (answer.status !== 200) return `GitHub answered ${answer.status}`
    try {
      return JSON.parse(answer.body) as Record<string, unknown>
    } catch {
      return 'GitHub answered with something other than JSON'
    }
  }
  const [status, runs] = await Promise.all([read('/status'), read('/check-runs?per_page=100')])
  const unreadable = [status, runs].find((r): r is string => typeof r === 'string')
  if (unreadable) return [{ id: 'policy.checks', level: 'error', message: `the checks of ${sha.slice(0, 7)} on ${checks.repo} could not be read: ${unreadable}`, fix: 'check the repo name and the token, or --override="<why>"' }]
  const statuses = ((status as { statuses?: Array<{ context: string; state: string }> }).statuses ?? [])
  const checkRuns = ((runs as { check_runs?: Array<{ name: string; status: string; conclusion: string | null }> }).check_runs ?? [])
  const pending = [...statuses.filter((s) => s.state === 'pending').map((s) => s.context), ...checkRuns.filter((r) => r.status !== 'completed').map((r) => r.name)]
  const failed = [
    ...statuses.filter((s) => s.state === 'failure' || s.state === 'error').map((s) => s.context),
    ...checkRuns.filter((r) => r.status === 'completed' && !['success', 'neutral', 'skipped'].includes(String(r.conclusion))).map((r) => `${r.name} (${r.conclusion})`),
  ]
  if (failed.length > 0) return [{ id: 'policy.checks', level: 'error', message: `${sha.slice(0, 7)} failed on ${checks.repo}: ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ` and ${failed.length - 5} more` : ''}`, fix: 'fix the commit, or --override="<why>"' }]
  if (pending.length > 0) return [{ id: 'policy.checks', level: 'error', message: `${sha.slice(0, 7)} is still being checked on ${checks.repo}: ${pending.slice(0, 5).join(', ')}`, fix: 'wait for the checks to finish, then deploy' }]
  if (statuses.length + checkRuns.length === 0) return [{ id: 'policy.checks', level: 'error', message: `${sha.slice(0, 7)} has no checks on ${checks.repo}: nothing says it is green`, fix: 'push it through CI first, or --override="<why>"' }]
  return []
}

/** Policy findings either stop the run or, overridden, are warnings that say so. */
export function applyOverride(findings: Finding[], override: string | undefined): Finding[] {
  if (override === undefined) return findings
  return findings.map((f) => (f.id.startsWith('policy.') && f.level === 'error' ? { ...f, level: 'warning' as const, message: `${f.message} — overridden: ${override}` } : f))
}

export function checkOverride(override: string | undefined): void {
  if (override !== undefined && override.trim().length < OVERRIDE_MIN) throw new DeployError(`--override needs a reason of at least ${OVERRIDE_MIN} characters: it is recorded with the release and notified`, [], 'usage')
}

/** `confirm: true`: the operator types the app's name, or passes `--yes=<app>`. */
export async function confirmDeploy(ctx: DeployContext, yes: string | undefined, interactive: boolean): Promise<void> {
  if (!ctx.config.policy?.confirm) return
  const app = ctx.config.app
  if (yes !== undefined) {
    if (yes === app) return
    throw new DeployError(`--yes=${yes} does not name this app (${app}): nothing was changed`, [], 'preflight')
  }
  if (interactive) {
    const typed = await ctx.host.prompt(`Type the app name to deploy to ${ctx.config.domain}`, { secret: false })
    if (typed?.trim() === app) return
    throw new DeployError('not confirmed: nothing was changed', [], 'preflight')
  }
  const finding: Finding = { id: 'policy.confirm', level: 'error', message: `${app} asks for a typed confirmation before a deploy`, fix: `--yes=${app}` }
  throw new DeployError(`${finding.message}: pass ${finding.fix}`, [finding], 'preflight')
}
