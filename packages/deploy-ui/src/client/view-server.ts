import type { MetricsResult } from '@basaltkit/deploy/protocol'
import type { App } from './app.js'
import { card, el, emptyState, kv, pageHead, pill, when, type Child } from './dom.js'
import { t } from './i18n.js'
import { icon } from './icons.js'
import { banner, problem } from './reply.js'

/** Bytes as the page shows them: one decimal, binary units like df's (GB = 1024³). */
export function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const
  let value = n
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

/** A bar with its meaning in text (never the colour alone): the disk's use against the deploy's thresholds. */
function usageMeter(percent: number, warnAt: number, errorAt: number, label: string): HTMLElement {
  const meter = el('meter', { min: '0', max: '100', value: String(percent), aria: { label } })
  meter.setAttribute('low', String(warnAt))
  meter.setAttribute('high', String(errorAt))
  meter.setAttribute('optimum', '0')
  return meter
}

const tone = (percent: number, warnAt: number, errorAt: number) => (percent >= errorAt ? 'err' : percent >= warnAt ? 'warn' : 'ok')

/**
 * Server: what is left on it — from `basalt-deploy metrics` (deploy 0.12+), read-only. The page
 * suggests the commands that free space; it never runs them: on a shared server the images of
 * other applications are theirs.
 */
export function renderServer(app: App): HTMLElement {
  const reply = app.metricsReply
  const m = reply?.result as MetricsResult | undefined
  // A deploy before 0.12 refuses the command by name (its usage error, in the error or the diagnostics).
  const said = reply ? [reply.error?.message, reply.failure?.message, ...reply.diagnostics].filter(Boolean).join('\n') : ''
  const older = reply && !m && /unknown command "metrics"/.test(said)
  return el('section', { aria: { labelledby: 'server-title' } },
    pageHead('server-title', t('screen.server'), m ? t('server.sub', { host: m.host, at: when(m.at) }) : t('server.subEmpty'),
      el('button', { type: 'button', disabled: app.metricsBusy, on: { click: () => { void app.refreshMetrics() } } }, icon('refresh'), app.metricsBusy ? t('refreshing') : t('refresh'))),
    !reply && !app.metricsBusy ? emptyState('server', t('server.notLoaded'), t('server.notLoadedText')) : null,
    !reply && app.metricsBusy ? emptyState('refresh', t('server.asking'), t('status.askingText')) : null,
    older ? banner('warn', t('server.older'), [t('server.olderHelp')]) : null,
    reply && !m && !older ? problem(reply) : null,
    ...(m ? panels(m) : []))
}

function panels(m: MetricsResult): Child[] {
  const { error, warning } = m.thresholds.disk
  const out: Child[] = []
  for (const f of m.findings) out.push(banner(f.level === 'error' ? 'err' : 'warn', f.message, f.fix ? [f.fix] : [], [], f.id))

  out.push(card(t('server.disk'), m.disks.length === 0 ? [el('p', {}, t('server.noDisk'))] : m.disks.map((d) =>
    el('div', { class: 'metric' },
      el('p', { class: 'lead' }, pill(tone(d.usedPercent, warning.usedPercent, error.usedPercent), `${d.usedPercent}%`), el('span', { class: 'mono' }, d.mount)),
      usageMeter(d.usedPercent, warning.usedPercent, error.usedPercent, t('server.diskOf', { mount: d.mount })),
      kv([
        [t('server.free'), `${bytes(d.availBytes)} / ${bytes(d.sizeBytes)}`],
        [t('server.holds'), el('span', { class: 'mono' }, d.paths.join(', '))],
      ]))),
  { foot: [el('p', { class: 'muted' }, t('server.thresholds', { warn: warning.usedPercent, error: error.usedPercent, free: bytes(error.freeBytes) }))] }))

  const memory = m.memory
  const load = m.load
  if (memory || load) {
    out.push(card(t('server.machine'), [kv([
      memory ? [t('server.memory'), t('server.memoryValue', { available: bytes(memory.availableBytes), total: bytes(memory.totalBytes) })] : null,
      memory ? [t('server.swap'), memory.swapTotalBytes === 0 ? t('server.noSwap') : t('server.memoryValue', { available: bytes(memory.swapFreeBytes), total: bytes(memory.swapTotalBytes) })] : null,
      load ? [t('server.load'), `${load.one.toFixed(2)} · ${load.five.toFixed(2)} · ${load.fifteen.toFixed(2)}${load.cpus ? ` (${t('server.cpus', { count: load.cpus })})` : ''}`] : null,
      m.uptimeSeconds !== undefined ? [t('server.uptime'), t('server.days', { count: Math.floor(m.uptimeSeconds / 86_400) })] : null,
    ])]))
  }

  const docker = m.docker
  if (docker && !docker.ok) out.push(banner('warn', t('server.noDocker'), [docker.reason]))
  if (docker?.ok) {
    const spaceRow = (label: string, s: { sizeBytes: number; reclaimableBytes: number } | undefined): [string, Child] | null =>
      s ? [label, t('server.space', { size: bytes(s.sizeBytes), reclaimable: bytes(s.reclaimableBytes) })] : null
    out.push(card(t('server.docker'), [
      kv([
        spaceRow(t('server.images'), docker.images),
        spaceRow(t('server.buildCache'), docker.buildCache),
        spaceRow(t('server.volumes'), docker.volumes),
        [t('server.containers'), t('server.containersValue', { running: docker.containers.filter((c) => c.state === 'running').length, total: docker.containers.length })],
        [t('server.otherImages'), t('server.otherImagesValue', { count: docker.otherImages.count, size: bytes(docker.otherImages.sizeBytes) })],
      ]),
      docker.appImages.length > 0 ? el('div', { class: 'table-wrap' }, el('table', {},
        el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, t('server.image')), el('th', { scope: 'col', class: 'num' }, t('server.size')), el('th', { scope: 'col' }, t('server.created')), el('th', { scope: 'col' }, t('server.use')))),
        el('tbody', {}, ...docker.appImages.map((i) => el('tr', {},
          el('td', { class: 'mono' }, i.ref), el('td', { class: 'num' }, bytes(i.sizeBytes)), el('td', {}, i.created),
          el('td', {}, i.inUse ? pill('ok', t('server.inUse')) : pill('skip', t('server.notInUse')))))))) : null,
    ], {
      foot: [
        el('p', { class: 'muted' }, t('server.reclaimHelp')),
        el('pre', { class: 'diagnostics' }, ['docker system df', 'docker builder prune', ...docker.appImages.filter((i) => !i.inUse).map((i) => `docker rmi ${i.ref}`)].join('\n')),
        el('p', { class: 'muted' }, t('server.keepImages')),
      ],
    }))
  }
  return out
}
