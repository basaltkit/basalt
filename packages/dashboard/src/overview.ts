import type { PlanDefinition, SubscriptionRecord } from '@basaltkit/subscriptions'
import {
  churnRate,
  computeBillingMetrics,
  summarizeAudit,
  summarizeQueue,
  type BillingMetrics,
  type QueueCounts,
  type QueueSummary,
} from './metrics.js'
import { change, type Change } from './analytics.js'

/** Semantic tone a shell maps to colour (green/amber/red/neutral). */
export type KpiTone = 'default' | 'positive' | 'warning' | 'critical'

/** Which way a number should move to be good news. */
export type KpiDirection = 'up' | 'down'

/**
 * A single headline number for an overview page. Only `label` and `value` are
 * required; everything else is optional, so an app can use the same type for
 * its own KPIs (open cases, overdue invoices, hours this week…).
 */
export interface Kpi {
  /** Stable id: `buildOverview` sets it (`'mrr'`, `'pastDue'`…); apps choose their own. */
  key?: string
  label: string
  value: string
  hint?: string
  tone?: KpiTone
  /** Where the card leads, e.g. the list filtered to the items it counts. */
  href?: string
  /** Period-over-period change of the number behind `value` (see `change()`). */
  change?: Change
  /** Which direction is good. Default `'up'`; `'down'` for past-due, churn, failures. */
  better?: KpiDirection
  /** Recent values, oldest first, for a sparkline. */
  trend?: number[]
}

/** Keys of the KPIs `buildOverview` produces. */
export type OverviewKpiKey = 'mrr' | 'arr' | 'active' | 'trialing' | 'pastDue' | 'churn' | 'failedJobs'

/**
 * The tone of a change: `'positive'` when it moved the good way, `'critical'`
 * when it moved the bad way, `'default'` when flat. Lets a shell colour the
 * delta without knowing which numbers are better low.
 */
export function changeTone(delta: Change | number, better: KpiDirection = 'up'): KpiTone {
  const d = typeof delta === 'number' ? delta : delta.delta
  if (d === 0 || !Number.isFinite(d)) return 'default'
  return (d > 0) === (better === 'up') ? 'positive' : 'critical'
}

/** The fully-assembled Overview view-model a shell renders directly. */
export interface OverviewModel {
  kpis: Kpi[]
  byPlan: { plan: string; count: number }[]
  byStatus: { status: string; count: number }[]
  /** Present when queue counts were supplied. */
  queue?: QueueSummary
  /** Top audit events, present when an audit log was supplied. */
  topEvents?: { event: string; count: number }[]
}

export interface OverviewInput {
  subscriptions: SubscriptionRecord[]
  plans: Record<string, PlanDefinition>
  /** Job counts → a Queue health KPI + the queue summary. */
  queue?: QueueCounts
  /** Recent audit entries → the "top events" list. */
  audit?: { event: string }[]
  /** Active subscriptions at the period start → a Churn KPI. */
  activeAtStart?: number
  /** Currency prefix for money KPIs. Default `$`. */
  currency?: string
  /** Metrics for the previous period → a `change` on MRR, ARR, active, trialing and past-due. */
  previous?: BillingMetrics
  /** Churn rate of the previous period (a ratio) → a `change` on the Churn KPI. */
  previousChurn?: number
  /** A link per KPI, e.g. `{ pastDue: '/subscriptions?status=past_due' }`. */
  links?: Partial<Record<OverviewKpiKey, string>>
  /** Recent values per KPI, oldest first, for sparklines. */
  trends?: Partial<Record<OverviewKpiKey, number[]>>
}

/** Groups an integer's thousands (locale-independent, for stable output). */
function group(n: number): string {
  const [whole, frac] = String(n).split('.')
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return frac ? `${grouped}.${frac}` : grouped
}

const pct = (fraction: number): string => `${Math.round(fraction * 100)}%`

/**
 * Assembles the Overview page from a snapshot: billing metrics (MRR/ARR/counts),
 * optional churn, and optional queue health — into KPI cards plus breakdowns for
 * charts. Pure: a shell renders the returned model, deciding nothing itself.
 */
export function buildOverview(input: OverviewInput): OverviewModel {
  const currency = input.currency ?? '$'
  const money = (value: number): string => `${currency}${group(value)}`
  const m = computeBillingMetrics(input.subscriptions, input.plans)

  const kpis: Kpi[] = []
  const add = (key: OverviewKpiKey, kpi: Omit<Kpi, 'key'>, previous?: number, current?: number): void => {
    const href = input.links?.[key]
    const trend = input.trends?.[key]
    kpis.push({
      key,
      ...kpi,
      ...(previous !== undefined && current !== undefined ? { change: change(previous, current) } : {}),
      ...(href !== undefined ? { href } : {}),
      ...(trend !== undefined ? { trend: [...trend] } : {}),
    })
  }
  const p = input.previous

  add('mrr', { label: 'MRR', value: money(m.mrr), hint: 'monthly recurring' }, p?.mrr, m.mrr)
  add('arr', { label: 'ARR', value: money(m.arr), hint: 'annual run rate' }, p?.arr, m.arr)
  add(
    'active',
    { label: 'Active', value: String(m.active), hint: 'paying subscriptions', tone: m.active > 0 ? 'positive' : 'default' },
    p?.active,
    m.active,
  )
  add('trialing', { label: 'Trialing', value: String(m.trialing), hint: 'in trial' }, p?.trialing, m.trialing)
  add(
    'pastDue',
    { label: 'Past due', value: String(m.pastDue), hint: 'payment failed', tone: m.pastDue > 0 ? 'warning' : 'default', better: 'down' },
    p?.pastDue,
    m.pastDue,
  )

  if (input.activeAtStart !== undefined) {
    const churn = churnRate(m.canceled, input.activeAtStart)
    add(
      'churn',
      { label: 'Churn', value: pct(churn), hint: 'this period', tone: churn > 0.05 ? 'warning' : 'default', better: 'down' },
      input.previousChurn,
      churn,
    )
  }

  let queue: QueueSummary | undefined
  if (input.queue) {
    queue = summarizeQueue(input.queue)
    add('failedJobs', {
      label: 'Failed jobs',
      value: String(queue.failed),
      hint: 'dead-letter',
      tone: queue.failed > 0 ? 'critical' : 'positive',
      better: 'down',
    })
  }

  const byPlan = Object.entries(m.byPlan)
    .map(([plan, count]) => ({ plan, count }))
    .sort((a, b) => b.count - a.count || a.plan.localeCompare(b.plan))

  const byStatus = [
    { status: 'active', count: m.active },
    { status: 'trialing', count: m.trialing },
    { status: 'past_due', count: m.pastDue },
    { status: 'canceled', count: m.canceled },
  ].filter((s) => s.count > 0)

  return {
    kpis,
    byPlan,
    byStatus,
    ...(queue ? { queue } : {}),
    ...(input.audit ? { topEvents: summarizeAudit(input.audit).slice(0, 5) } : {}),
  }
}
