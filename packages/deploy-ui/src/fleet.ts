import type { DetachResult, PlanResult } from '@basaltkit/deploy/protocol'
import type { CommandReply } from './client/messages.js'
import type { Fleet, Target } from './targets.js'

/**
 * A fleet deploy (RFC 0013), driven from the operator's machine like every
 * other command: `plan` on every server first — nothing is deployed unless
 * every plan is clean — then `run --detach` batch by batch, each run followed
 * to its real exit code; the first failure stops the batches after it.
 *
 * What already went out stays out: a fleet is several releases, each with its
 * own health check and rollback on its own server. The page says which
 * servers run the new release and which do not.
 */

export type FleetTargetState = 'waiting' | 'planning' | 'ready' | 'running' | 'ok' | 'failed' | 'skipped'

export interface FleetTargetRun {
  name: string
  state: FleetTargetState
  runId?: string
  exitCode?: number
  /** Why it failed, or was skipped. */
  message?: string
}

export interface FleetRun {
  id: string
  fleet: string
  startedAt: string
  endedAt?: string
  state: 'planning' | 'running' | 'ok' | 'failed' | 'stopped'
  batch: number
  targets: FleetTargetRun[]
  /** Why the fleet stopped. */
  message?: string
}

export interface FleetDeps {
  plan(target: Target): Promise<CommandReply>
  /** `run --detach` (with `--yes=<app>` when the plan asks for it). */
  run(target: Target, yes: string | undefined): Promise<CommandReply>
  /** Follows the run to its end; the run's exit code, or why it could not be followed. */
  follow(target: Target, runId: string, signal: AbortSignal): Promise<{ exitCode?: number; reason?: string }>
  now(): Date
}

/** At most this many plans at once (each is an ssh session). */
const PLAN_CONCURRENCY = 4

/** Why a target's plan stops the fleet, or what `run` must be given. */
export function planVerdict(reply: CommandReply): { ok: true; yes?: string } | { ok: false; message: string } {
  const plan = reply.result as PlanResult | undefined
  if (!plan) return { ok: false, message: reply.error?.message ?? reply.failure?.message ?? 'the plan did not answer' }
  if (plan.blocking) {
    const first = plan.findings.find((f) => f.level === 'error')
    return { ok: false, message: `the plan blocks${first ? `: [${first.id}] ${first.message}` : ''}` }
  }
  if (plan.questions.length > 0) return { ok: false, message: `it asks ${plan.questions.length} question(s): answer them in Plan & deploy for this target first` }
  if (plan.approval && plan.approval.request?.state !== 'approved') return { ok: false, message: 'it needs an approved request (policy.approval): request and approve it for this target first' }
  return { ok: true, ...(plan.confirm ? { yes: plan.confirm.app } : {}) }
}

async function inBatches<T>(items: T[], size: number, each: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(each))
}

export class FleetRunner {
  readonly run: FleetRun
  private readonly controller = new AbortController()
  private stopRequested = false

  constructor(id: string, private readonly fleet: Fleet, private readonly targets: Target[], private readonly deps: FleetDeps) {
    this.run = {
      id, fleet: fleet.name, startedAt: deps.now().toISOString(), state: 'planning', batch: fleet.batch ?? 1,
      targets: fleet.targets.map((name) => ({ name, state: 'waiting' })),
    }
  }

  /** Stop after the batch that runs now: those runs go on on their servers; nothing new starts. */
  stop(): void {
    this.stopRequested = true
  }

  /** Stop watching too (the UI is closing): the runs go on on the servers. */
  abort(): void {
    this.stopRequested = true
    this.controller.abort()
  }

  private entry(name: string): FleetTargetRun {
    return this.run.targets.find((t) => t.name === name) as FleetTargetRun
  }

  private end(state: FleetRun['state'], message?: string): void {
    this.run.state = state
    this.run.endedAt = this.deps.now().toISOString()
    if (message) this.run.message = message
    for (const t of this.run.targets) {
      if (t.state === 'waiting' || t.state === 'ready' || t.state === 'planning') {
        t.state = 'skipped'
        t.message ??= state === 'stopped' ? 'stopped before its batch' : 'not started: the fleet stopped'
      }
    }
  }

  async go(): Promise<FleetRun> {
    const byName = new Map(this.targets.map((t) => [t.name, t]))
    // 1. Every plan, before anything changes anywhere.
    const yes = new Map<string, string | undefined>()
    await inBatches(this.fleet.targets, PLAN_CONCURRENCY, async (name) => {
      const entry = this.entry(name)
      entry.state = 'planning'
      const verdict = planVerdict(await this.deps.plan(byName.get(name) as Target).catch((error: unknown) => ({ ok: false, diagnostics: [], failure: { code: 'local', message: (error as Error).message } }) as CommandReply))
      if (verdict.ok) {
        entry.state = 'ready'
        yes.set(name, verdict.yes)
      } else {
        entry.state = 'failed'
        entry.message = verdict.message
      }
    })
    const refused = this.run.targets.filter((t) => t.state === 'failed')
    if (refused.length > 0) {
      this.end('failed', `nothing was deployed: ${refused.map((t) => t.name).join(', ')} ${refused.length === 1 ? 'is' : 'are'} not ready`)
      return this.run
    }

    // 2. Batch by batch; the first failure stops the batches after it.
    this.run.state = 'running'
    for (let i = 0; i < this.fleet.targets.length; i += this.run.batch) {
      if (this.stopRequested) { this.end('stopped', 'stopped by the operator'); return this.run }
      const batch = this.fleet.targets.slice(i, i + this.run.batch)
      await Promise.all(batch.map((name) => this.deployOne(byName.get(name) as Target, yes.get(name))))
      const failed = batch.filter((name) => this.entry(name).state === 'failed')
      if (failed.length > 0) {
        this.end('failed', `${failed.join(', ')} failed: the servers after ${failed.length === 1 ? 'it' : 'them'} were not deployed`)
        return this.run
      }
    }
    this.end(this.stopRequested && this.run.targets.some((t) => t.state === 'skipped') ? 'stopped' : 'ok')
    return this.run
  }

  private async deployOne(target: Target, yes: string | undefined): Promise<void> {
    const entry = this.entry(target.name)
    entry.state = 'running'
    let reply: CommandReply
    try {
      reply = await this.deps.run(target, yes)
    } catch (error) {
      entry.state = 'failed'
      entry.message = (error as Error).message
      return
    }
    const runId = (reply.result as DetachResult | undefined)?.runId
    if (!reply.ok || !runId) {
      entry.state = 'failed'
      entry.message = reply.error?.message ?? reply.failure?.message ?? 'the run did not start'
      return
    }
    entry.runId = runId
    const ended = await this.deps.follow(target, runId, this.controller.signal)
    if (ended.exitCode === undefined) {
      entry.state = 'failed'
      entry.message = `could not follow ${runId} to its end${ended.reason ? `: ${ended.reason}` : ''} — check it in the Run screen`
      return
    }
    entry.exitCode = ended.exitCode
    entry.state = ended.exitCode === 0 ? 'ok' : 'failed'
    if (ended.exitCode !== 0) entry.message = `the release failed on this server (exit ${ended.exitCode}); its own rollback rules applied`
  }
}
