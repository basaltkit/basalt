import type { App } from './app.js'
import { confirmDialog } from './dialog.js'
import { button, card, el, emptyState, pageHead, pill, replace, when, type Child } from './dom.js'
import { t, type MessageKey } from './i18n.js'
import { icon } from './icons.js'
import { banner, describe } from './reply.js'
import { clean } from './sanitize.js'

/** What the local server reports of a fleet deploy (fleet.ts). */
export interface FleetRunView {
  id: string
  fleet: string
  startedAt: string
  endedAt?: string
  state: 'planning' | 'running' | 'ok' | 'failed' | 'stopped'
  batch: number
  targets: Array<{ name: string; state: 'waiting' | 'planning' | 'ready' | 'running' | 'ok' | 'failed' | 'skipped'; runId?: string; exitCode?: number; message?: string }>
  message?: string
}

const TONE = { waiting: 'skip', planning: 'warn', ready: 'skip', running: 'warn', ok: 'ok', failed: 'err', skipped: 'skip' } as const
const RUN_TONE = { planning: 'warn', running: 'warn', ok: 'ok', failed: 'err', stopped: 'skip' } as const

/**
 * Fleet (RFC 0013): several targets of one app, deployed batch by batch from
 * this machine. Every plan first; the first failure stops the batches after it.
 */
export function renderFleet(app: App): HTMLElement {
  const fleets = app.targets.fleets ?? []
  const message = el('div', { aria: { live: 'polite' } })
  return el('section', { aria: { labelledby: 'fleet-title' } },
    pageHead('fleet-title', t('screen.fleet'), t('fleet.sub')),
    fleets.length === 0 ? emptyState('fleet', t('fleet.none'), t('fleet.noneText', { path: app.targets.path })) : null,
    ...fleets.map((f) => card(f.name, [
      el('p', {}, t('fleet.members', { count: f.targets.length, batch: f.batch ?? 1 })),
      el('p', { class: 'mono' }, f.targets.join(' → ')),
    ], { actions: [f.protected ? el('span', { class: 'badge badge-protected' }, icon('shield'), t('protected.badge')) : null], foot: [button(t('fleet.deploy'), () => { void start(app, f, message) }, { class: 'primary', disabled: app.fleetRuns.some((r) => r.fleet === f.name && (r.state === 'planning' || r.state === 'running')) })] })),
    message,
    ...[...app.fleetRuns].reverse().map((run) => runCard(app, run)))
}

async function start(app: App, fleet: NonNullable<App['targets']['fleets']>[number], message: HTMLElement): Promise<void> {
  const ok = await confirmDialog({
    title: t('fleet.confirmTitle', { name: fleet.name }),
    context: fleet.targets.join(' · '),
    lines: [t('fleet.confirmLine', { batch: fleet.batch ?? 1 })],
    confirmLabel: t('fleet.deploy'),
    danger: true,
    ...(fleet.protected ? { typeToConfirm: fleet.name } : {}),
  })
  if (!ok) return
  try {
    await app.api.post('fleet/start', { fleet: fleet.name, confirm: true, ...(fleet.protected ? { confirmName: fleet.name } : {}) })
    replace(message)
  } catch (error) {
    replace(message, banner('err', t('fleet.refused'), [describe(error)]))
    return
  }
  void app.pollFleets()
}

function runCard(app: App, run: FleetRunView): HTMLElement {
  const active = run.state === 'planning' || run.state === 'running'
  const rows = run.targets.map((target) => el('tr', {},
    el('td', { class: 'mono' }, clean(target.name)),
    el('td', {}, pill(TONE[target.state], t(`fleet.state.${target.state}` as MessageKey))),
    el('td', { class: 'mono' }, target.runId ? clean(target.runId) : '—'),
    el('td', {}, target.message ? clean(target.message) : '')))
  const head: Child[] = [pill(RUN_TONE[run.state], t(`fleet.run.${run.state}` as MessageKey)), el('span', { class: 'muted' }, ` ${when(run.startedAt)}`)]
  return card(t('fleet.runTitle', { name: run.fleet }), [
    el('p', { class: 'lead' }, ...head),
    run.message ? banner(run.state === 'ok' ? 'ok' : run.state === 'failed' ? 'err' : 'warn', clean(run.message)) : null,
    el('div', { class: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ...(['fleet.target', 'fleet.status', 'fleet.runId', 'fleet.note'] as const).map((k) => el('th', { scope: 'col' }, t(k))))),
      el('tbody', {}, ...rows))),
  ], {
    bodyClass: 'flush',
    actions: [active ? button(t('fleet.stop'), () => { void app.api.post('fleet/stop', { id: run.id }).then(() => app.pollFleets()) }) : null],
    foot: [el('p', { class: 'muted' }, t('fleet.note'))],
  })
}
