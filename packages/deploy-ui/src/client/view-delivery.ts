import type { AuditEntry, AuditResult } from '@basaltkit/deploy/protocol'
import type { App } from './app.js'
import { button, card, el, emptyState, pageHead, pill, when, type Child } from './dom.js'
import { auditCsv, dora, duration, type Tier } from './dora.js'
import { t, type MessageKey } from './i18n.js'
import { icon } from './icons.js'
import { banner, problem } from './reply.js'
import { clean, short } from './sanitize.js'

const TONE: Record<Tier, 'ok' | 'warn' | 'err'> = { elite: 'ok', high: 'ok', medium: 'warn', low: 'err' }
const WINDOWS = [30, 90] as const

/**
 * Delivery: the four DORA metrics and the audit log, from `basalt-deploy audit`
 * (deploy 0.13+), read-only. The numbers are computed here; the server stores
 * nothing for them.
 */
export function renderDelivery(app: App): HTMLElement {
  const reply = app.auditReply
  const result = reply?.result as AuditResult | undefined
  const said = reply ? [reply.error?.message, reply.failure?.message, ...reply.diagnostics].filter(Boolean).join('\n') : ''
  const older = reply && !result && /unknown command "audit"/.test(said)
  return el('section', { aria: { labelledby: 'delivery-title' } },
    pageHead('delivery-title', t('screen.delivery'), t('delivery.sub'),
      el('button', { type: 'button', disabled: app.auditBusy, on: { click: () => { void app.refreshAudit() } } }, icon('refresh'), app.auditBusy ? t('refreshing') : t('refresh'))),
    !reply && app.auditBusy ? emptyState('refresh', t('delivery.asking'), t('status.askingText')) : null,
    older ? banner('warn', t('delivery.older'), [t('delivery.olderHelp')]) : null,
    reply && !result && !older ? problem(reply) : null,
    ...(result ? panels(app, result) : []))
}

function tile(label: string, value: string, unit: string, tier: Tier | undefined, hint: string): HTMLElement {
  return el('div', { class: 'metric' },
    el('p', { class: 'muted' }, label),
    el('p', { class: 'lead' }, el('strong', { class: 'num' }, value), unit ? ` ${unit}` : '', tier ? ' ' : '', tier ? pill(TONE[tier], t(`delivery.tier.${tier}` as MessageKey)) : null),
    el('p', { class: 'muted' }, hint))
}

function panels(app: App, result: AuditResult): Child[] {
  const out: Child[] = []
  const v = result.verified
  if (result.total === 0) out.push(emptyState('history', t('delivery.empty'), t('delivery.emptyText')))
  else if (v.ok) out.push(banner('ok', t('delivery.intact', { count: v.lines, head: v.head?.slice(0, 16) ?? '—' })))
  else out.push(banner('err', t('delivery.broken', { line: v.brokenAt ?? 0, count: v.lines }), [clean(v.reason ?? '')]))
  if (result.total === 0) return out

  const days = app.deliveryDays
  const d = dora(result.entries, new Date(), days)
  const lead = d.leadSeconds === undefined ? undefined : duration(d.leadSeconds)
  const restore = d.restoreSeconds === undefined ? undefined : duration(d.restoreSeconds)
  const unit = (u: 'min' | 'h' | 'days') => t(`delivery.unit.${u}` as MessageKey)
  out.push(card(t('delivery.dora', { days }), [
    el('div', { class: 'metrics-grid' },
      tile(t('delivery.frequency'), d.perWeek.toFixed(1), t('delivery.perWeek'), d.tiers.frequency, t('delivery.frequencyHint', { count: d.deploys })),
      tile(t('delivery.lead'), lead?.value ?? '—', lead ? unit(lead.unit) : '', d.tiers.lead, t('delivery.leadHint')),
      tile(t('delivery.failure'), d.failureRate === undefined ? '—' : `${Math.round(d.failureRate * 100)}%`, '', d.tiers.failure, t('delivery.failureHint', { count: d.failures })),
      tile(t('delivery.restore'), restore?.value ?? '—', restore ? unit(restore.unit) : '', d.tiers.restore, t('delivery.restoreHint'))),
  ], {
    actions: WINDOWS.map((w) => el('button', { type: 'button', class: w === days ? 'primary' : '', on: { click: () => { app.deliveryDays = w; app.refresh() } } }, t('delivery.days', { days: w }))),
    foot: [el('p', { class: 'muted' }, t('delivery.doraNote'))],
  }))

  out.push(card(t('delivery.log'), [el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, ...(['delivery.when', 'delivery.what', 'delivery.who', 'delivery.key'] as const).map((k) => el('th', { scope: 'col' }, t(k))))),
    el('tbody', {}, ...[...result.entries].reverse().slice(0, 50).map((e) => row(e)))))],
  {
    bodyClass: 'flush',
    actions: [el('span', { class: 'muted num' }, t('delivery.total', { count: result.total })), button(t('delivery.csv'), () => download(app, result.entries))],
  }))
  return out
}

function row(e: AuditEntry): HTMLElement {
  const what = e.kind === 'hold' ? t('delivery.hold', { sha: short(e.sha) }) : `${short(e.sha)} ${clean(e.status ?? '')}${e.action === 'rollback' ? ` (${t('delivery.rollback')})` : ''}`
  return el('tr', {},
    el('td', {}, when(e.at)),
    el('td', { class: 'mono' }, what, e.override ? el('div', { class: 'muted' }, t('delivery.overridden', { reason: clean(e.override) })) : null),
    el('td', {}, clean(e.actor ?? e.user ?? ''), e.via ? el('span', { class: 'muted' }, ` (${clean(e.via)})`) : null),
    el('td', { class: 'mono' }, e.key ? clean(e.key) : '—'))
}

/** The entries this page has (the server sends the last 500), as a CSV file; the full log: `audit --format=csv`. */
function download(app: App, entries: AuditEntry[]): void {
  const blob = new Blob([auditCsv(entries)], { type: 'text/csv' })
  const url = URL.createObjectURL(blob)
  const link = el('a', {}) as HTMLAnchorElement
  link.href = url
  link.download = `${app.current?.name ?? 'deploy'}-audit.csv`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
