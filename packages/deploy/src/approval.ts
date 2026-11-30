import { join } from 'node:path'
import { appendAudit } from './audit-log.js'
import { DeployError, type DeployContext, type Finding } from './context.js'
import type { ApprovalRequest, ApprovalsResult } from './protocol.js'

/**
 * Two-person approval (RFC 0011 G): with `policy.approval`, a production
 * deploy needs a request for the exact commit, approved by someone else.
 *
 *   basalt-deploy request [--note=…]   fetch, pin the branch's tip, write the request
 *   basalt-deploy approve <id>         another person (another SSH key) approves it
 *   basalt-deploy run                  runs only that commit, once, before it expires
 *
 * Who is who: the SSH key fingerprint when sshd exposes it (`ExposeAuthInfo
 * yes`, RFC 0011 §3) — the only identity the server can check; else the
 * declared actor, which attributes but does not authenticate (said at every
 * request). `--override` never replaces an approval.
 */

export interface ApprovalConfig {
  /**
   * Who may approve: actor names or SSH key fingerprints (`SHA256:…`).
   * Unset: anyone but the requester.
   */
  approvers?: string[]
  /** How long a request stays approvable and usable. @default 24 */
  expiresHours?: number
}

export const approvalsDir = (ctx: DeployContext) => join(ctx.stateDir, 'approvals')
const ID = /^[0-9a-f]{12}$/
const requestFile = (ctx: DeployContext, id: string) => join(approvalsDir(ctx), `${id}.json`)

export function approvalProblems(approval: ApprovalConfig | undefined): string[] {
  if (approval === undefined) return []
  const problems: string[] = []
  if (approval.approvers !== undefined && (!Array.isArray(approval.approvers) || approval.approvers.some((a) => typeof a !== 'string' || !/^([A-Za-z0-9._@+-]{1,64}|SHA256:[A-Za-z0-9+/]{43})$/.test(a)))) {
    problems.push('policy.approval.approvers lists actor names or SSH key fingerprints (SHA256:…)')
  }
  const hours = approval.expiresHours
  if (hours !== undefined && (!Number.isInteger(hours) || hours < 1 || hours > 168)) problems.push('policy.approval.expiresHours is 1–168')
  return problems
}

/** The person: the SSH key when the server can see it, else the declared name. */
function who(ctx: DeployContext): { actor: string; key?: string } {
  const actor = ctx.audit?.actor ?? ctx.host.env['USER'] ?? String(ctx.host.uid())
  return { actor, ...(ctx.audit?.key ? { key: ctx.audit.key } : {}) }
}

async function readRequest(ctx: DeployContext, id: string): Promise<ApprovalRequest | undefined> {
  if (!ID.test(id)) throw new DeployError(`${id} is not a request id (12 hex digits)`)
  const text = await ctx.host.readFile(requestFile(ctx, id))
  if (!text) return undefined
  try {
    return JSON.parse(text) as ApprovalRequest
  } catch {
    return undefined
  }
}

async function writeRequest(ctx: DeployContext, request: ApprovalRequest): Promise<void> {
  await ctx.host.mkdir(approvalsDir(ctx), 0o700)
  await ctx.host.writeFile(requestFile(ctx, request.id), `${JSON.stringify(request, null, 2)}\n`, 0o600)
}

export async function listRequests(ctx: DeployContext): Promise<ApprovalRequest[]> {
  const out: ApprovalRequest[] = []
  for (const name of (await ctx.host.list(approvalsDir(ctx))).filter((n) => n.endsWith('.json')).sort()) {
    const request = await readRequest(ctx, name.replace(/\.json$/, '')).catch(() => undefined)
    if (request) out.push(request)
  }
  return out
}

const expired = (ctx: DeployContext, r: ApprovalRequest) => Date.parse(r.expiresAt) <= ctx.host.now().getTime()
export const requestState = (ctx: DeployContext, r: ApprovalRequest): ApprovalRequest['state'] =>
  r.state === 'pending' || r.state === 'approved' ? (expired(ctx, r) ? 'expired' : r.state) : r.state

/** `request`: pin `sha` (the branch's tip, fetched) for someone else to approve. Under the lock. */
export async function createRequest(ctx: DeployContext, sha: string, note: string | undefined): Promise<ApprovalRequest> {
  const { host } = ctx
  const hours = ctx.config.policy?.approval?.expiresHours ?? 24
  const at = host.now()
  const request: ApprovalRequest = {
    id: host.randomHex(6), sha, state: 'pending', requestedBy: who(ctx), requestedAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + hours * 3_600_000).toISOString(), ...(note ? { note: note.slice(0, 300) } : {}),
  }
  await writeRequest(ctx, request)
  await appendAudit(ctx, { at: request.requestedAt, kind: 'request', sha, actor: request.requestedBy.actor, user: host.env['USER'] ?? '', ...(ctx.audit?.via ? { via: ctx.audit.via } : {}), ...(request.requestedBy.key ? { key: request.requestedBy.key } : {}), note: `request ${request.id}${note ? `: ${note.slice(0, 200)}` : ''}` })
  return request
}

/** `approve <id>`: someone else, allowed by the policy, approves a pending request. Under the lock. */
export async function approveRequest(ctx: DeployContext, id: string): Promise<ApprovalRequest> {
  const request = await readRequest(ctx, id)
  if (!request) throw new DeployError(`no request ${id}: basalt-deploy approvals lists them`)
  const state = requestState(ctx, request)
  if (state !== 'pending') throw new DeployError(`request ${id} is ${state}: only a pending request can be approved`)
  const me = who(ctx)
  const by = request.requestedBy
  // The same key, or (without keys) the same declared name: one person cannot approve their own deploy.
  if ((me.key && by.key && me.key === by.key) || me.actor === by.actor) {
    throw new DeployError(`request ${id} was made by ${by.actor}${by.key ? ` (${by.key})` : ''}: someone else approves it`)
  }
  const approvers = ctx.config.policy?.approval?.approvers
  if (approvers && !approvers.includes(me.actor) && !(me.key && approvers.includes(me.key))) {
    throw new DeployError(`${me.actor}${me.key ? ` (${me.key})` : ''} is not among policy.approval.approvers`)
  }
  // A declared name in the list proves nothing on its own: with keys in the list, the key must match.
  if (approvers?.some((a) => a.startsWith('SHA256:')) && !(me.key && approvers.includes(me.key))) {
    throw new DeployError(`policy.approval.approvers names SSH keys: approve over SSH with one of them (and ExposeAuthInfo yes in sshd)`)
  }
  const approved: ApprovalRequest = { ...request, state: 'approved', approvedBy: me, approvedAt: ctx.host.now().toISOString() }
  await writeRequest(ctx, approved)
  await appendAudit(ctx, { at: approved.approvedAt as string, kind: 'approve', sha: request.sha, actor: me.actor, user: ctx.host.env['USER'] ?? '', ...(ctx.audit?.via ? { via: ctx.audit.via } : {}), ...(me.key ? { key: me.key } : {}), note: `approved request ${id} by ${by.actor}` })
  return approved
}

/**
 * Before the merge of `incoming`: the approved, unexpired, unused request for
 * exactly that commit. Returns it (the run consumes it once released), or a
 * finding that stops the run.
 */
export async function approvalFor(ctx: DeployContext, incoming: string): Promise<{ request: ApprovalRequest } | { finding: Finding }> {
  const requests = (await listRequests(ctx)).filter((r) => r.sha === incoming)
  const approved = requests.find((r) => requestState(ctx, r) === 'approved')
  if (approved) return { request: approved }
  const pending = requests.find((r) => requestState(ctx, r) === 'pending')
  return {
    finding: {
      id: 'policy.approval',
      level: 'error',
      message: pending
        ? `${incoming.slice(0, 7)} waits for approval: request ${pending.id} by ${pending.requestedBy.actor}, not approved yet`
        : `${incoming.slice(0, 7)} needs a second person's approval (policy.approval), and there is no request for it`,
      fix: pending ? `someone else runs: basalt-deploy approve ${pending.id}` : 'basalt-deploy request, then someone else approves it',
    },
  }
}

/** The run used it: an approval deploys once. */
export async function consumeRequest(ctx: DeployContext, request: ApprovalRequest): Promise<void> {
  await writeRequest(ctx, { ...request, state: 'used', usedAt: ctx.host.now().toISOString() })
}

export function approvalsResult(ctx: DeployContext, requests: ApprovalRequest[]): ApprovalsResult {
  return { required: Boolean(ctx.config.policy?.approval), requests: requests.map((r) => ({ ...r, state: requestState(ctx, r) })) }
}
