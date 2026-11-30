import { describe, expect, it } from 'vitest'
import type { AuditEntry } from '@basaltkit/deploy/protocol'
import { auditCsv, dora, duration, tierOf } from '../src/client/dora.js'

const NOW = new Date('2026-11-30T12:00:00Z')
const at = (daysAgo: number, hours = 0) => new Date(NOW.getTime() - daysAgo * 86_400_000 + hours * 3_600_000).toISOString()
let seq = 0
const entry = (over: Partial<AuditEntry>): AuditEntry => ({ v: 1, seq: ++seq, at: at(1), kind: 'release', app: 'acme', sha: `${seq}`.padStart(40, '0'), prev: '', ...over })

describe('dora', () => {
  it('frequency, lead time, failure rate and time to restore over the window', () => {
    const entries = [
      entry({ at: at(40), status: 'ok', action: 'run' }), // outside 30 days
      entry({ at: at(20), status: 'ok', action: 'run', lead: { commits: 2, medianSeconds: 3600 } }),
      entry({ sha: 'bad'.padEnd(40, '0'), at: at(14), status: 'ok', action: 'run', lead: { commits: 1, medianSeconds: 7200 } }),
      // rolled back by hand 3 hours later: a failure, restored in 3 h
      entry({ at: at(14, 3), status: 'ok', action: 'rollback', previous: 'bad'.padEnd(40, '0') }),
      entry({ kind: 'hold', at: at(14, 3) }),
      entry({ at: at(7), status: 'rolled-back', action: 'run' }), // the deploy rolled it back: restored at once
      entry({ at: at(3), status: 'failed', action: 'run' }), // never reached production
      entry({ at: at(1), status: 'ok', action: 'run', lead: { commits: 5, medianSeconds: 10_800 } }),
    ]
    const d = dora(entries, NOW, 30)
    expect(d.deploys).toBe(4)
    expect(d.perWeek).toBeCloseTo(4 / (30 / 7))
    expect(d.leadSeconds).toBe(7200)
    expect(d.failures).toBe(2)
    expect(d.failureRate).toBe(0.5)
    expect(d.restoreSeconds).toBe(5400) // median of 0 and 3 h
    expect(d.tiers).toEqual({ frequency: 'medium', lead: 'elite', failure: 'low', restore: 'high' })
  })

  it('records before 0.13 (no action): a manual rollback is told by its note', () => {
    const entries = [
      entry({ sha: 'x'.padEnd(40, '0'), at: at(5), status: 'ok' }),
      entry({ at: at(4), status: 'ok', previous: 'x'.padEnd(40, '0'), note: 'manual rollback from xxxxxxx' }),
    ]
    expect(dora(entries, NOW)).toMatchObject({ deploys: 1, failures: 1, restoreSeconds: 86_400 })
  })

  it('nothing to say is undefined, not zero', () => {
    const d = dora([], NOW)
    expect(d).toMatchObject({ deploys: 0, perWeek: 0, failures: 0, tiers: {} })
    expect(d.failureRate).toBeUndefined()
    expect(d.leadSeconds).toBeUndefined()
  })

  it('tiers and durations', () => {
    expect([tierOf('frequency', 10), tierOf('frequency', 2), tierOf('frequency', 0.5), tierOf('frequency', 0.1)]).toEqual(['elite', 'high', 'medium', 'low'])
    expect([tierOf('restore', 1800), tierOf('restore', 7200), tierOf('restore', 3 * 86_400), tierOf('restore', 30 * 86_400)]).toEqual(['elite', 'high', 'medium', 'low'])
    expect([duration(90), duration(5400), duration(3 * 86_400)]).toEqual([{ value: '2', unit: 'min' }, { value: '1.5', unit: 'h' }, { value: '3.0', unit: 'days' }])
  })

  it('CSV: formulas neutralised, quotes doubled', () => {
    const csv = auditCsv([entry({ actor: '=cmd()', note: 'a "b", c' })])
    expect(csv.split('\n')[1]).toContain(`'=cmd()`)
    expect(csv.split('\n')[1]).toContain('"a ""b"", c"')
  })
})
