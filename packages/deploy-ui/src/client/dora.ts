import type { AuditEntry } from '@basaltkit/deploy/protocol'

/**
 * The four DORA metrics, from the deploy's audit log (deploy 0.13+). Computed
 * on this page from what the server already records: nothing new is stored.
 *
 * - **Deployment frequency**: runs that reached production (ok, public-unreachable, rolled-back), per week.
 * - **Lead time for changes**: the median, over those runs, of each run's median commit → release time.
 * - **Change failure rate**: the share of them that failed in production — rolled back by the
 *   deploy, or rolled back by hand later.
 * - **Time to restore**: from that release to the release that put a healthy one back.
 */

export type Tier = 'elite' | 'high' | 'medium' | 'low'

export interface Dora {
  days: number
  deploys: number
  perWeek: number
  /** Seconds; undefined without lead data (runs before deploy 0.13). */
  leadSeconds?: number
  failures: number
  /** 0–1; undefined without deploys. */
  failureRate?: number
  /** Seconds; undefined without a restored failure. */
  restoreSeconds?: number
  tiers: { frequency?: Tier; lead?: Tier; failure?: Tier; restore?: Tier }
}

const DAY = 86_400
const REACHED = new Set(['ok', 'public-unreachable', 'rolled-back'])

/** A record made by `run`: 0.13+ says so; before, a manual rollback's note starts with "manual rollback". */
const isRun = (e: AuditEntry) => e.action === 'run' || (e.action === undefined && !(e.note ?? '').startsWith('manual rollback') && e.status !== 'rollback-unhealthy')

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

/** DORA's 2023 performance clusters, by the metric's own thresholds. */
export function tierOf(metric: keyof Dora['tiers'], value: number): Tier {
  switch (metric) {
    case 'frequency': return value >= 7 ? 'elite' : value >= 1 ? 'high' : value >= 0.25 ? 'medium' : 'low'
    case 'lead': return value < DAY ? 'elite' : value < 7 * DAY ? 'high' : value < 30 * DAY ? 'medium' : 'low'
    case 'failure': return value <= 0.05 ? 'elite' : value <= 0.1 ? 'high' : value <= 0.15 ? 'medium' : 'low'
    case 'restore': return value < 3600 ? 'elite' : value < DAY ? 'high' : value < 7 * DAY ? 'medium' : 'low'
  }
}

export function dora(entries: AuditEntry[], now: Date, days = 30): Dora {
  const since = now.getTime() - days * DAY * 1000
  const releases = entries.filter((e) => e.kind === 'release').sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const inWindow = releases.filter((e) => Date.parse(e.at) >= since)
  const deploys = inWindow.filter((e) => isRun(e) && REACHED.has(String(e.status)))

  const leads = deploys.filter((e) => e.status !== 'rolled-back' && e.lead).map((e) => e.lead!.medianSeconds)
  const restores: number[] = []
  let failures = 0
  for (const d of deploys) {
    const at = Date.parse(d.at)
    const later = releases.filter((e) => Date.parse(e.at) >= at && e !== d)
    if (d.status === 'rolled-back') {
      failures++
      // The deploy put the previous release back within the same run.
      restores.push(0)
      continue
    }
    // A manual rollback away from this release, before anything else was deployed over it.
    const next = later.find((e) => isRun(e) || e.action === 'rollback' || (e.note ?? '').startsWith('manual rollback'))
    if (next && !isRun(next) && next.previous === d.sha) {
      failures++
      const healthy = next.status === 'ok' ? next : later.find((e) => Date.parse(e.at) >= Date.parse(next.at) && e.status === 'ok')
      if (healthy) restores.push(Math.max(0, (Date.parse(healthy.at) - at) / 1000))
    }
  }
  const perWeek = deploys.length / (days / 7)
  const leadSeconds = median(leads)
  const failureRate = deploys.length ? failures / deploys.length : undefined
  const restoreSeconds = median(restores)
  return {
    days, deploys: deploys.length, perWeek, failures,
    ...(leadSeconds !== undefined ? { leadSeconds } : {}),
    ...(failureRate !== undefined ? { failureRate } : {}),
    ...(restoreSeconds !== undefined ? { restoreSeconds } : {}),
    tiers: {
      ...(deploys.length ? { frequency: tierOf('frequency', perWeek) } : {}),
      ...(leadSeconds !== undefined ? { lead: tierOf('lead', leadSeconds) } : {}),
      ...(failureRate !== undefined ? { failure: tierOf('failure', failureRate) } : {}),
      ...(restoreSeconds !== undefined ? { restore: tierOf('restore', restoreSeconds) } : {}),
    },
  }
}

/** A duration as people say it: 45 min, 3.5 h, 2.1 days. */
export function duration(seconds: number): { value: string; unit: 'min' | 'h' | 'days' } {
  if (seconds < 3600) return { value: String(Math.max(0, Math.round(seconds / 60))), unit: 'min' }
  if (seconds < DAY) return { value: (seconds / 3600).toFixed(1), unit: 'h' }
  return { value: (seconds / DAY).toFixed(1), unit: 'days' }
}

const CSV_COLUMNS = ['seq', 'at', 'kind', 'app', 'sha', 'previous', 'status', 'action', 'actor', 'user', 'via', 'client', 'key', 'override', 'note'] as const

/** The entries as CSV; a cell a spreadsheet would run as a formula is quoted as text. */
export function auditCsv(entries: AuditEntry[]): string {
  const cell = (value: unknown) => {
    if (value === undefined || value === null) return ''
    let text = String(value)
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  return [CSV_COLUMNS.join(','), ...entries.map((e) => CSV_COLUMNS.map((c) => cell(e[c])).join(','))].join('\n') + '\n'
}
