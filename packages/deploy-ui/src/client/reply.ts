import type { ErrorEvent } from '@basaltkit/deploy/protocol'
import { button, el, quiet, type Child } from './dom.js'
import { serverText, t } from './i18n.js'
import { icon } from './icons.js'
import type { CommandReply, Failure } from './messages.js'
import { ApiError } from './api.js'

/** What went wrong, as a banner: a protocol error (code, message, hint), a failure of the connection, or the local server's refusal. */
export function problem(reply: CommandReply | undefined, error?: unknown): HTMLElement | null {
  if (error !== undefined) return banner('err', t('reply.uiRefused'), [describe(error)])
  if (!reply) return null
  if (reply.failure) return failureBanner(reply.failure, reply.diagnostics)
  if (reply.error) return errorBanner(reply.error, reply.diagnostics)
  if (!reply.ok) return banner('err', t('reply.commandFailed'), [t('reply.exitCode', { code: reply.exitCode ?? t('unknown') })], reply.diagnostics)
  return null
}

export function describe(error: unknown): string {
  if (error instanceof ApiError) return `${serverText(error.message)} (HTTP ${error.status})`
  return error instanceof Error ? error.message : String(error)
}

export function failureBanner(failure: Failure, diagnostics: string[] = []): HTMLElement {
  return banner('err', serverText(failure.message), failure.hint ? [serverText(failure.hint)] : [], diagnostics, failure.code)
}

/** Set by the App: watching a run from a banner (a refusal because that run holds the lock). */
let attachHandler: ((runId: string, command: string) => void) | undefined
export function setAttachHandler(handler: typeof attachHandler): void { attachHandler = handler }

export function errorBanner(error: ErrorEvent, diagnostics: string[] = []): HTMLElement {
  const lines: Child[] = []
  if (error.hint) lines.push(error.hint)
  if (error.holder) lines.push(t(error.holder.runId ? 'reply.heldByRun' : 'reply.heldBy', { ...error.holder }))
  // Refused because another run holds the lock: the way to see it, right here.
  const holder = error.holder
  if (error.code === 'locked' && holder?.runId && attachHandler) {
    const handler = attachHandler
    lines.push(el('span', { class: 'row' }, button(t('reply.watchHolder'), () => handler(holder.runId!, holder.command), { class: 'primary' })))
  }
  for (const finding of error.findings ?? []) lines.push(`${finding.level}: ${finding.message}${finding.fix ? ` — ${finding.fix}` : ''}`)
  return banner('err', error.message, lines, diagnostics, error.code)
}

export function banner(level: 'ok' | 'warn' | 'err', title: string, lines: Child[] = [], diagnostics: string[] = [], code?: string): HTMLElement {
  return el('div', { class: `banner ${level}`, role: level === 'err' ? 'alert' : 'status' },
    icon(level === 'ok' ? 'ok' : level === 'warn' ? 'alert' : 'error', 'icon banner-icon'),
    el('div', { class: 'banner-body' },
      el('strong', { class: 'banner-title' }, quiet(t(level === 'ok' ? 'level.ok' : level === 'warn' ? 'level.warn' : 'level.err')), title),
      code ? el('span', { class: 'banner-code' }, ` [${code}]`) : null,
      ...lines.filter((line) => line !== '' && line !== null && line !== undefined && line !== false).map((line) => el('p', {}, line)),
      diagnostics.length > 0 ? diagnosticsBlock(diagnostics) : null),
  )
}

export function diagnosticsBlock(lines: string[]): HTMLElement {
  return el('details', { class: 'disclosure' }, el('summary', {}, t('reply.diagnostics', { count: lines.length })), el('pre', { class: 'diagnostics' }, lines.join('\n')))
}
