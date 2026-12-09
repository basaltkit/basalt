---
'@basaltkit/dashboard': minor
---

`Kpi` gains optional `key`, `href`, `change`, `better` and `trend`, so a KPI card can be clickable, show its period-over-period change and draw a sparkline. `buildOverview` keys every KPI (`mrr`, `arr`, `active`, `trialing`, `pastDue`, `churn`, `failedJobs`) and accepts `previous`, `previousChurn`, `links` and `trends` to fill them; past-due, churn and failed jobs are marked `better: 'down'`. New `changeTone(change, better)` maps a change to `positive` / `critical` / `default`. Existing output only gains the `key` field.
