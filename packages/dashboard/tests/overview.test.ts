import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineResource } from '@basaltkit/admin'
import type { PlanDefinition, SubscriptionRecord } from '@basaltkit/subscriptions'
import { buildOverview, changeTone, computeBillingMetrics, standardDashboard, type Kpi } from '../src/index.js'

const plans: Record<string, PlanDefinition> = {
  free: { price: 0, features: {} },
  pro: { price: { monthly: 29, yearly: 290 }, features: {} },
  scale: { price: { monthly: 99, yearly: 990 }, features: {} },
}
const subs: SubscriptionRecord[] = [
  { billableId: 'a', plan: 'scale', period: 'monthly', status: 'active' },
  { billableId: 'b', plan: 'pro', period: 'yearly', status: 'active' },
  { billableId: 'c', plan: 'pro', period: 'monthly', status: 'active' },
  { billableId: 'd', plan: 'pro', period: 'monthly', status: 'trialing' },
  { billableId: 'e', plan: 'pro', period: 'monthly', status: 'past_due' },
  { billableId: 'f', plan: 'free', period: 'monthly', status: 'canceled' },
]

const kpi = (m: ReturnType<typeof buildOverview>, label: string) => m.kpis.find((k) => k.label === label)!

describe('buildOverview', () => {
  it('assembles money + count KPIs with grouped currency', () => {
    const m = buildOverview({ subscriptions: subs, plans, currency: '$' })
    // MRR = 99 + 290/12 + 29 = 99 + 24.17 + 29 = 152.17
    expect(kpi(m, 'MRR').value).toBe('$152.17')
    expect(kpi(m, 'ARR').value).toBe('$1,826')
    expect(kpi(m, 'Active').value).toBe('3')
    expect(kpi(m, 'Active').tone).toBe('positive')
    expect(kpi(m, 'Trialing').value).toBe('1')
  })

  it('flags past-due as a warning only when non-zero', () => {
    expect(kpi(buildOverview({ subscriptions: subs, plans }), 'Past due').tone).toBe('warning')
    const clean = buildOverview({ subscriptions: subs.filter((s) => s.status !== 'past_due'), plans })
    expect(kpi(clean, 'Past due').tone).toBe('default')
  })

  it('adds a churn KPI when activeAtStart is given', () => {
    const m = buildOverview({ subscriptions: subs, plans, activeAtStart: 4 }) // 1 canceled / 4 = 25%
    expect(kpi(m, 'Churn').value).toBe('25%')
    expect(kpi(m, 'Churn').tone).toBe('warning')
  })

  it('adds a critical Failed-jobs KPI and the queue summary', () => {
    const m = buildOverview({ subscriptions: subs, plans, queue: { failed: 2, waiting: 5 } })
    expect(kpi(m, 'Failed jobs').value).toBe('2')
    expect(kpi(m, 'Failed jobs').tone).toBe('critical')
    expect(m.queue).toMatchObject({ failed: 2, waiting: 5, healthy: false })
  })

  it('sorts byPlan and filters byStatus to non-zero, and tops events', () => {
    const m = buildOverview({
      subscriptions: subs,
      plans,
      audit: [{ event: 'login' }, { event: 'login' }, { event: 'delete' }],
    })
    expect(m.byPlan[0]).toEqual({ plan: 'pro', count: 4 })
    expect(m.byStatus.map((s) => s.status)).toEqual(['active', 'trialing', 'past_due', 'canceled'])
    expect(m.topEvents![0]).toEqual({ event: 'login', count: 2 })
  })
})

describe('buildOverview — links, change and trend', () => {
  it('keys every KPI and leaves the optional fields out by default', () => {
    const m = buildOverview({ subscriptions: subs, plans, activeAtStart: 4, queue: { failed: 0 } })
    expect(m.kpis.map((k) => k.key)).toEqual(['mrr', 'arr', 'active', 'trialing', 'pastDue', 'churn', 'failedJobs'])
    for (const k of m.kpis) {
      expect(k).not.toHaveProperty('href')
      expect(k).not.toHaveProperty('change')
      expect(k).not.toHaveProperty('trend')
    }
  })

  it('computes a change against the previous period', () => {
    const previous = computeBillingMetrics(subs.filter((s) => s.billableId !== 'a'), plans)
    const m = buildOverview({ subscriptions: subs, plans, previous, activeAtStart: 4, previousChurn: 0.5 })
    expect(kpi(m, 'Active').change).toEqual({ previous: 2, current: 3, delta: 1, pct: 0.5 })
    expect(kpi(m, 'MRR').change!.delta).toBe(99)
    expect(kpi(m, 'Past due').change).toEqual({ previous: 1, current: 1, delta: 0, pct: 0 })
    expect(kpi(m, 'Churn').change).toEqual({ previous: 0.5, current: 0.25, delta: -0.25, pct: -0.5 })
  })

  it('marks the KPIs where lower is better', () => {
    const m = buildOverview({ subscriptions: subs, plans, activeAtStart: 4, queue: {} })
    expect(m.kpis.filter((k) => k.better === 'down').map((k) => k.key)).toEqual(['pastDue', 'churn', 'failedJobs'])
  })

  it('attaches links and a copy of each trend', () => {
    const trend = [100, 120, 152]
    const m = buildOverview({
      subscriptions: subs,
      plans,
      links: { pastDue: '/subscriptions?status=past_due' },
      trends: { mrr: trend },
    })
    expect(kpi(m, 'Past due').href).toBe('/subscriptions?status=past_due')
    expect(kpi(m, 'MRR').trend).toEqual(trend)
    expect(kpi(m, 'MRR').trend).not.toBe(trend)
    expect(kpi(m, 'ARR')).not.toHaveProperty('href')
  })

  it('accepts an app-defined KPI with the same type', () => {
    const k: Kpi = { key: 'overdue', label: 'Overdue invoices', value: '4', href: '/invoices?overdue=1', better: 'down' }
    expect(k.better).toBe('down')
  })
})

describe('changeTone', () => {
  it('colours a change by the direction that is good', () => {
    expect(changeTone(5)).toBe('positive')
    expect(changeTone(-5)).toBe('critical')
    expect(changeTone(5, 'down')).toBe('critical')
    expect(changeTone(-5, 'down')).toBe('positive')
    expect(changeTone(0)).toBe('default')
    expect(changeTone(Number.NaN)).toBe('default')
    expect(changeTone({ previous: 1, current: 3, delta: 2, pct: 2 }, 'down')).toBe('critical')
  })
})

describe('standardDashboard', () => {
  const projects = defineResource({ name: 'projects', schema: z.object({ id: z.string(), name: z.string() }), columns: ['name'] })

  it('assembles Overview → resources → Queues → Audit in order', () => {
    const d = standardDashboard({ title: 'Ops', resources: [projects], queues: true, audit: true })
    expect(d.title).toBe('Ops')
    expect(d.nav().map((n) => n.key)).toEqual(['overview', 'projects', 'queues', 'audit'])
    expect(d.section('overview')!.kind).toBe('metrics')
    expect(d.section('projects')!.kind).toBe('resource')
  })

  it('omits optional sections and can drop the billing overview', () => {
    const d = standardDashboard({ resources: [projects], billing: false })
    expect(d.nav().map((n) => n.key)).toEqual(['projects'])
  })
})
