export {
  computeBillingMetrics,
  churnRate,
  summarizeQueue,
  summarizeAudit,
  type BillingMetrics,
  type QueueCounts,
  type QueueSummary,
} from './metrics.js'
export {
  defineDashboard,
  standardDashboard,
  Dashboard,
  resourceSection,
  metricsSection,
  auditSection,
  queueSection,
  type DashboardConfig,
  type StandardDashboardOptions,
  type Section,
  type SectionKind,
} from './dashboard.js'
export {
  buildOverview,
  changeTone,
  type OverviewInput,
  type OverviewKpiKey,
  type KpiDirection,
  type OverviewModel,
  type Kpi,
  type KpiTone,
} from './overview.js'

export {
  mrrMovement,
  growth,
  change,
  type MrrMovement,
  type MetricsGrowth,
  type Change,
} from './analytics.js'

export {
  DEFAULT_BRANDING,
  MemoryBrandingStore,
  mergeBranding,
  resolveBranding,
  brandingCssVars,
  brandingStyleSheet,
  type Branding,
  type BrandColors,
  type BrandingStore,
} from './branding.js'
