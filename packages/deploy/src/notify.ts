import { createHmac } from 'node:crypto'
import { join } from 'node:path'
import type { DeployContext } from './context.js'
import { envValues, parseEnv } from './dotenv.js'
import type { NotifyResult, Release } from './protocol.js'

/**
 * Notifications (RFC 0011 §1): Slack, Teams or a signed webhook, on a run's
 * start and on every release it records. Best effort and bounded — a
 * notification never changes a release or an exit code.
 */

export type NotifyEvent = 'started' | Release['status']
export const NOTIFY_EVENTS: readonly NotifyEvent[] = ['started', 'ok', 'failed', 'failed-migration', 'rolled-back', 'rollback-unhealthy', 'public-unreachable', 'aborted']

export interface NotifyTarget {
  kind: 'slack' | 'teams' | 'webhook'
  /**
   * The KEY holding the URL — never the URL: a Slack or Teams webhook URL posts
   * to the channel. Read from `<stateDir>/deploy.env` (0600), then the process
   * environment.
   */
  url: string
  /** `webhook` only: the KEY of the HMAC secret; the body is then signed (`x-basalt-signature`). */
  secret?: string
  /** Which events. Default: every release status, not `started`. */
  on?: NotifyEvent[]
  /** A name for the reports (`notify`, warnings). Default: the kind and the key. */
  name?: string
}

/** The webhook body, versioned. */
export interface NotifyPayload {
  v: 1
  event: NotifyEvent | 'test'
  app: string
  domain: string
  host: string
  sha: string
  previous?: string
  status?: Release['status']
  actor?: string
  via?: string
  client?: string
  note?: string
  /** `--override=<reason>`: the policies this run went through anyway. */
  override?: string
  /** The SSH key fingerprint (webhook only, like `client`). */
  key?: string
  at: string
  url?: string
}

const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const TIMEOUT_MS = 5_000
const DEFAULT_ON: readonly NotifyEvent[] = NOTIFY_EVENTS.filter((e) => e !== 'started')

export const deployEnvFile = (ctx: DeployContext) => join(ctx.stateDir, 'deploy.env')

/** Config problems, for `validateConfig`. */
export function notifyProblems(notify: unknown): string[] {
  if (notify === undefined) return []
  if (!Array.isArray(notify)) return ['notify must be a list of targets']
  const problems: string[] = []
  notify.forEach((raw: unknown, i) => {
    const at = `notify[${i}]`
    const t = (raw ?? {}) as Partial<NotifyTarget>
    if (t.kind !== 'slack' && t.kind !== 'teams' && t.kind !== 'webhook') problems.push(`${at}.kind must be slack, teams or webhook`)
    if (typeof t.url !== 'string' || !KEY.test(t.url)) {
      problems.push(`${at}.url must name the key that holds the URL (e.g. 'SLACK_DEPLOY_WEBHOOK'), never the URL itself: it is a credential, and deploy.config.ts is committed`)
    }
    if (t.secret !== undefined && (t.kind !== 'webhook' || typeof t.secret !== 'string' || !KEY.test(t.secret))) problems.push(`${at}.secret is the key of a webhook's signing secret (kind: 'webhook' only)`)
    if (t.on !== undefined && (!Array.isArray(t.on) || t.on.length === 0 || t.on.some((e) => !NOTIFY_EVENTS.includes(e)))) problems.push(`${at}.on must list events among ${NOTIFY_EVENTS.join(', ')}`)
    if (t.name !== undefined && (typeof t.name !== 'string' || !/^[\w .:-]{1,40}$/.test(t.name))) problems.push(`${at}.name must be 1–40 letters, digits, spaces or . _ : -`)
  })
  return problems
}

/** `https://`, or plain http to this machine only (a local relay). */
export function notifyUrlProblem(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'is not a URL'
  }
  if (parsed.protocol === 'https:') return undefined
  if (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return undefined
  return 'must be https:// (or http:// to 127.0.0.1)'
}

/** The deploy's own secrets: `<stateDir>/deploy.env`, then the environment. Values never leave this module except to their target. */
export async function secretsReader(ctx: DeployContext): Promise<(key: string) => string | undefined> {
  const text = await ctx.host.readFile(deployEnvFile(ctx))
  const file = text === undefined ? new Map<string, string>() : envValues(parseEnv(text))
  return (key) => {
    const value = file.get(key) ?? ctx.host.env[key]
    return value === undefined || value.trim() === '' ? undefined : value.trim()
  }
}

const nameOf = (t: NotifyTarget) => t.name ?? `${t.kind}:${t.url}`

const SHORT: Record<NotifyEvent | 'test', string> = {
  started: 'deploy started',
  ok: 'deployed',
  failed: 'deploy failed',
  'failed-migration': 'deploy failed during the migration',
  'rolled-back': 'deploy failed and was rolled back',
  'rollback-unhealthy': 'rolled back, and the previous release does not answer either',
  'public-unreachable': 'deployed, but the public URL does not answer',
  aborted: 'deploy stopped',
  test: 'test notification',
}
const GOOD = new Set<NotifyEvent | 'test'>(['ok', 'started', 'test'])

export function headline(p: NotifyPayload): string {
  return `${GOOD.has(p.event) ? '✅' : p.event === 'public-unreachable' ? '⚠️' : '❌'} ${p.app} ${p.sha.slice(0, 7)}: ${SHORT[p.event]}`
}

function facts(p: NotifyPayload): Array<[string, string]> {
  return [
    ['Server', p.host],
    ...(p.previous && p.previous !== p.sha ? [['Commits', `${p.previous.slice(0, 7)} → ${p.sha.slice(0, 7)}`] as [string, string]] : []),
    ...(p.actor ? [['By', p.via ? `${p.actor} (${p.via})` : p.actor] as [string, string]] : []),
    ...(p.override ? [['Policy overridden', p.override.slice(0, 300)] as [string, string]] : []),
    ...(p.note ? [['Why', p.note.slice(0, 500)] as [string, string]] : []),
    ...(p.url ? [['Live at', p.url] as [string, string]] : []),
  ]
}

/** The request each kind sends. `client` (an IP) goes to the signed webhook only. */
export function render(target: NotifyTarget, payload: NotifyPayload, secret: string | undefined, now: Date): { body: string; headers: Record<string, string> } {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'basalt-deploy' }
  if (target.kind === 'slack') {
    const text = headline(payload)
    const body = {
      text,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*${text}*` } },
        { type: 'section', fields: facts(payload).map(([k, v]) => ({ type: 'mrkdwn', text: `*${k}*\n${v}` })) },
      ],
    }
    return { body: JSON.stringify(body), headers }
  }
  if (target.kind === 'teams') {
    const card = {
      type: 'AdaptiveCard', $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', version: '1.4',
      body: [
        { type: 'TextBlock', text: headline(payload), weight: 'Bolder', wrap: true },
        { type: 'FactSet', facts: facts(payload).map(([title, value]) => ({ title, value })) },
      ],
    }
    return { body: JSON.stringify({ type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: card }] }), headers }
  }
  const body = JSON.stringify(payload)
  if (secret) {
    const t = Math.floor(now.getTime() / 1000)
    headers['x-basalt-signature'] = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`
  }
  return { body, headers }
}

/** Send `payload` to every target that listens for its event; one line each, never a throw. */
export async function notify(ctx: DeployContext, payload: NotifyPayload, options: { test?: boolean } = {}): Promise<NotifyResult['targets']> {
  const targets = (ctx.config.notify ?? []).filter((t) => options.test || (t.on ?? DEFAULT_ON).includes(payload.event as NotifyEvent))
  if (targets.length === 0) return []
  const get = await secretsReader(ctx)
  return Promise.all(targets.map(async (target) => {
    const name = nameOf(target)
    const url = get(target.url)
    if (!url) return { name, ok: false, error: `${target.url} is not set (in ${deployEnvFile(ctx)} or the environment)` }
    const bad = notifyUrlProblem(url)
    if (bad) return { name, ok: false, error: `${target.url} ${bad}` }
    const secret = target.secret ? get(target.secret) : undefined
    if (target.secret && !secret) return { name, ok: false, error: `${target.secret} is not set: the webhook would go unsigned` }
    const { body, headers } = render(target, payload, secret, ctx.host.now())
    const answer = await ctx.host.httpRequest(url, { method: 'POST', headers, body, timeoutMs: TIMEOUT_MS })
    if ('error' in answer) return { name, ok: false, error: answer.error }
    return answer.status >= 200 && answer.status < 300 ? { name, ok: true, status: answer.status } : { name, ok: false, status: answer.status, error: `answered ${answer.status}` }
  }))
}

/** The payload for a recorded release. */
export function releasePayload(ctx: DeployContext, release: Release, url?: string): NotifyPayload {
  return {
    v: 1, event: release.status, app: ctx.config.app, domain: ctx.config.domain, host: ctx.host.hostname(),
    sha: release.sha, ...(release.previous ? { previous: release.previous } : {}), status: release.status,
    ...(release.actor ?? release.user ? { actor: release.actor ?? release.user } : {}),
    ...(release.via ? { via: release.via } : {}), ...(release.client ? { client: release.client } : {}),
    ...(release.note ? { note: release.note } : {}), ...(release.override ? { override: release.override } : {}), ...(release.key ? { key: release.key } : {}), at: release.at,
    ...(release.status === 'ok' ? { url: url ?? `https://${ctx.config.domain}` } : {}),
  }
}

/** For the pipeline: send, then say what failed as warnings. */
export async function notifyQuietly(ctx: DeployContext, payload: NotifyPayload): Promise<void> {
  if (!ctx.config.notify?.length) return
  try {
    for (const r of await notify(ctx, payload)) if (!r.ok) ctx.host.out.warn(`notification ${r.name} not sent: ${r.error}`)
  } catch (error) {
    ctx.host.out.warn(`notifications not sent: ${(error as Error).message}`)
  }
}

/** `basalt-deploy notify [--event=<e>]`: a test message to every target, each one's answer. */
export async function notifyCommand(ctx: DeployContext, event: string | undefined): Promise<number> {
  const { host, config } = ctx
  if (event !== undefined && !NOTIFY_EVENTS.includes(event as NotifyEvent)) throw new Error(`--event must be one of ${NOTIFY_EVENTS.join(', ')}`)
  if (!config.notify?.length) {
    host.out.warn('no notify targets in deploy.config.ts')
    host.out.result?.('notify', { targets: [] })
    return 1
  }
  const sha = (await host.exec('git', ['rev-parse', 'HEAD'], { cwd: ctx.dir })).stdout.trim() || '0000000'
  const payload: NotifyPayload = {
    v: 1, event: (event as NotifyEvent | undefined) ?? 'test', app: config.app, domain: config.domain, host: host.hostname(),
    sha, actor: ctx.audit?.actor ?? host.env['USER'] ?? 'unknown', ...(ctx.audit?.via ? { via: ctx.audit.via } : {}),
    note: 'a test sent by basalt-deploy notify', at: host.now().toISOString(),
  }
  const targets = await notify(ctx, payload, { test: true })
  for (const r of targets) {
    if (r.ok) host.out.ok(`${r.name}: sent (${r.status})`)
    else host.out.error(`${r.name}: ${r.error}`)
  }
  host.out.result?.('notify', { targets })
  return targets.every((r) => r.ok) ? 0 : 1
}
