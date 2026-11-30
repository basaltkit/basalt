import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { DeployContext } from './context.js'
import type { Host } from './host.js'
import type { AuditEntry, AuditResult, Hold, Release } from './protocol.js'

/**
 * An audit you can prove (RFC 0011 §3). `<stateDir>/audit.log` keeps one
 * NDJSON line per release and per hold, forever (releases.json keeps the
 * last 100), each carrying the SHA-256 of the line before it: an edit, a
 * deleted line or a reordering breaks the chain, and `audit --verify` names
 * the first line that no longer follows.
 *
 * It proves the log was not rewritten by someone who did not rewrite every
 * line after the change too — so ship it off the server (`audit.syslog`, a
 * notification webhook) if the server's own account is in your threat model.
 */

export const auditLogFile = (ctx: DeployContext) => join(ctx.stateDir, 'audit.log')
export const GENESIS = '0'.repeat(64)
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * The SSH key that opened this session, as `SHA256:<base64>` — what
 * `ssh-keygen -lf` prints. Needs `ExposeAuthInfo yes` in sshd_config: sshd
 * then names a file in `$SSH_USER_AUTH` listing the methods that
 * authenticated the session (`publickey ssh-ed25519 AAAA…`).
 */
export async function sshKeyFingerprint(host: Host): Promise<string | undefined> {
  const path = host.env['SSH_USER_AUTH']
  if (!path || !path.startsWith('/') || path.includes('\0')) return undefined
  const text = await host.readFile(path).catch(() => undefined)
  if (!text) return undefined
  const keys = text.split('\n').map((line) => line.trim().split(/\s+/)).filter((words) => words[0] === 'publickey' && words.length >= 3)
  const blob = keys.at(-1)?.[2]
  if (!blob || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) return undefined
  return `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`
}

/** The entry without its own hash, in a fixed key order: what `hash` covers. */
function body(entry: AuditEntry): string {
  const ordered: Record<string, unknown> = {}
  for (const key of ['v', 'seq', 'at', 'kind', 'app', 'sha', 'previous', 'status', 'action', 'lead', 'approval', 'actor', 'user', 'via', 'client', 'key', 'override', 'note', 'prev'] as const) {
    if (entry[key] !== undefined) ordered[key] = entry[key]
  }
  return JSON.stringify(ordered)
}

/** The line as written: the body, then `hash` — so an edit to any line, the last one too, shows. */
function line(entry: AuditEntry): string {
  const text = body(entry)
  return `${text.slice(0, -1)},"hash":"${sha256(text)}"}`
}

/** The last line of the log, and its seq — the next one chains to it. */
async function tail(ctx: DeployContext): Promise<{ hash: string; seq: number }> {
  const text = await ctx.host.readFile(auditLogFile(ctx))
  const last = text?.trimEnd().split('\n').at(-1)
  if (!last) return { hash: GENESIS, seq: 0 }
  try {
    const entry = JSON.parse(last) as Partial<AuditEntry>
    return { hash: typeof entry.hash === 'string' ? entry.hash : sha256(last), seq: Number(entry.seq ?? 0) }
  } catch {
    // A damaged last line still chains: the next entry carries a hash, verify says where.
    return { hash: sha256(last), seq: 0 }
  }
}

/** Append one entry, chained. Under the deploy lock (every caller holds it), so no two appends race. */
export async function appendAudit(ctx: DeployContext, entry: Omit<AuditEntry, 'v' | 'seq' | 'prev' | 'app' | 'hash'>): Promise<string> {
  const { hash, seq } = await tail(ctx)
  const full: AuditEntry = { v: 1, seq: seq + 1, app: ctx.config.app, ...entry, prev: hash }
  const written = line(full)
  await ctx.host.mkdir(ctx.stateDir, 0o700)
  await ctx.host.appendFile(auditLogFile(ctx), `${written}\n`, 0o600)
  return (JSON.parse(written) as AuditEntry).hash as string
}

export function releaseEntry(release: Release): Omit<AuditEntry, 'v' | 'seq' | 'prev' | 'app' | 'hash'> {
  return {
    at: release.at, kind: 'release', sha: release.sha, ...(release.previous ? { previous: release.previous } : {}), status: release.status,
    ...(release.action ? { action: release.action } : {}), ...(release.lead ? { lead: release.lead } : {}), ...(release.approval ? { approval: release.approval } : {}),
    ...(release.actor ? { actor: release.actor } : {}), user: release.user, ...(release.via ? { via: release.via } : {}),
    ...(release.client ? { client: release.client } : {}), ...(release.key ? { key: release.key } : {}),
    ...(release.override ? { override: release.override } : {}), ...(release.note ? { note: release.note } : {}),
  }
}

export function holdEntry(ctx: DeployContext, hold: Hold): Omit<AuditEntry, 'v' | 'seq' | 'prev' | 'app' | 'hash'> {
  const audit = ctx.audit
  return {
    at: hold.at, kind: 'hold', sha: hold.sha, actor: hold.actor, user: ctx.host.env['USER'] ?? String(ctx.host.uid()),
    ...(audit?.via ? { via: audit.via } : {}), ...(audit?.client ? { client: audit.client } : {}), ...(audit?.key ? { key: audit.key } : {}), note: hold.note,
  }
}

/** Walk the chain: every line parses, follows the one before by hash, and counts up by one. */
export function verifyAudit(text: string | undefined): { entries: AuditEntry[]; verified: AuditResult['verified'] } {
  const lines = (text ?? '').split('\n').filter((l) => l !== '')
  const entries: AuditEntry[] = []
  let prev = GENESIS
  let seq = 0
  for (const [i, raw] of lines.entries()) {
    const at = i + 1
    let entry: AuditEntry
    try {
      entry = JSON.parse(raw) as AuditEntry
    } catch {
      return { entries, verified: { ok: false, lines: lines.length, brokenAt: at, reason: 'not JSON' } }
    }
    if (line(entry) !== raw) return { entries, verified: { ok: false, lines: lines.length, brokenAt: at, reason: 'the line does not match its own hash: it was edited' } }
    if (entry.prev !== prev) return { entries, verified: { ok: false, lines: lines.length, brokenAt: at, reason: 'does not follow the line before (prev hash differs): a line was removed, inserted or reordered' } }
    if (entry.seq !== seq + 1) return { entries, verified: { ok: false, lines: lines.length, brokenAt: at, reason: `seq ${String(entry.seq)} after ${seq}` } }
    entries.push(entry)
    prev = entry.hash as string
    seq = entry.seq
  }
  return { entries, verified: { ok: true, lines: lines.length, ...(lines.length ? { head: prev } : {}) } }
}

const CSV_COLUMNS = ['seq', 'at', 'kind', 'app', 'sha', 'previous', 'status', 'actor', 'user', 'via', 'client', 'key', 'override', 'note'] as const

function csvCell(value: unknown): string {
  if (value === undefined || value === null) return ''
  let text = String(value)
  // A spreadsheet runs a cell that starts with = + - @ as a formula: quote it as text.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function toCsv(entries: AuditEntry[]): string {
  return [CSV_COLUMNS.join(','), ...entries.map((e) => CSV_COLUMNS.map((c) => csvCell(e[c])).join(','))].join('\n') + '\n'
}

export interface AuditRequest {
  verify: boolean
  format?: 'csv' | 'json'
  since?: string
  /** Where an export goes: stdout (the human messages go to stderr). */
  write: (text: string) => void
}

/** The most entries a `--json` result carries; the export carries them all. */
export const AUDIT_RESULT_LIMIT = 500

/** `basalt-deploy audit [--verify] [--format=csv|json] [--since=<date>]` — read-only, no lock. */
export async function auditCommand(ctx: DeployContext, request: AuditRequest): Promise<number> {
  const { host } = ctx
  if (request.since !== undefined && Number.isNaN(Date.parse(request.since))) throw new Error(`--since=${request.since} is not a date`)
  const text = await host.readFile(auditLogFile(ctx))
  const { entries, verified } = verifyAudit(text)
  const since = request.since === undefined ? undefined : Date.parse(request.since)
  const shown = since === undefined ? entries : entries.filter((e) => Date.parse(e.at) >= since)

  if (request.format === 'csv') request.write(toCsv(shown))
  else if (request.format === 'json') request.write(shown.map((e) => JSON.stringify(e)).join('\n') + (shown.length ? '\n' : ''))
  else if (!request.verify) {
    for (const e of shown.slice(-50)) {
      host.out.info(`${e.seq} ${e.at} ${e.kind} ${e.sha.slice(0, 7)}${e.status ? ` ${e.status}` : ''} by ${e.actor ?? e.user}${e.via ? ` (${e.via})` : ''}${e.key ? ` key ${e.key}` : ''}${e.override ? ` — overridden: ${e.override}` : ''}`)
    }
    if (shown.length > 50) host.out.info(`… ${shown.length - 50} earlier entries: --format=csv exports them all`)
  }

  if (text === undefined) host.out.info(`no audit log yet: ${auditLogFile(ctx)} starts with the next release`)
  else if (verified.ok) host.out.ok(`audit log intact: ${verified.lines} entries chained, head ${verified.head?.slice(0, 16) ?? '-'} (compare with the chain= of the last syslog line), ${auditLogFile(ctx)}`)
  else host.out.error(`audit log broken at line ${verified.brokenAt} of ${verified.lines}: ${verified.reason}`)
  host.out.result?.('audit', { path: auditLogFile(ctx), entries: shown.slice(-AUDIT_RESULT_LIMIT), total: shown.length, verified })
  return verified.ok ? 0 : 1
}
