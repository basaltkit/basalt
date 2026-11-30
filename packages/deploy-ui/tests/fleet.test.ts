import { describe, expect, it } from 'vitest'
import type { CommandReply } from '../src/client/messages.js'
import { FleetRunner, planVerdict, type FleetDeps } from '../src/fleet.js'
import { keepFleets } from '../src/server.js'
import { checkTargetsFile, type Fleet, type Target } from '../src/targets.js'

const target = (name: string): Target => ({ name, ssh: `deploy@${name}.example.com`, dir: '/srv/myapp' })
const planOk = (over: Record<string, unknown> = {}): CommandReply => ({ ok: true, result: { findings: [], lines: [], questions: [], blocking: false, ...over }, exitCode: 0, diagnostics: [] })

/** A fleet against scripted servers: what each plan says, how each run ends, and the order things happened. */
function scripted(plans: Record<string, CommandReply>, exits: Record<string, number>) {
  const events: string[] = []
  let running = 0
  let peak = 0
  const deps: FleetDeps = {
    plan: async (t) => { events.push(`plan ${t.name}`); return plans[t.name] ?? planOk() },
    run: async (t, yes) => { events.push(`run ${t.name}${yes ? ` --yes=${yes}` : ''}`); return { ok: true, result: { runId: `20261130T120000Z-${t.name.padEnd(12, '0').slice(0, 12)}`, pid: 1 }, diagnostics: [] } },
    follow: async (t) => {
      running++
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, 5))
      running--
      events.push(`done ${t.name}`)
      return { exitCode: exits[t.name] ?? 0 }
    },
    now: () => new Date('2026-11-30T12:00:00Z'),
  }
  return { deps, events, peak: () => peak }
}

const fleet = (over: Partial<Fleet> = {}): Fleet => ({ name: 'prod', targets: ['a1', 'a2', 'a3', 'a4'], ...over })
const members = (f: Fleet) => f.targets.map(target)

describe('a fleet deploy', () => {
  it('every plan first, then one server at a time, in order', async () => {
    const { deps, events } = scripted({}, {})
    const run = await new FleetRunner('f1', fleet(), members(fleet()), deps).go()
    expect(run.state).toBe('ok')
    expect(events.slice(0, 4).sort()).toEqual(['plan a1', 'plan a2', 'plan a3', 'plan a4'])
    expect(events.slice(4)).toEqual(['run a1', 'done a1', 'run a2', 'done a2', 'run a3', 'done a3', 'run a4', 'done a4'])
    expect(run.targets.every((t) => t.state === 'ok' && t.exitCode === 0)).toBe(true)
  })

  it('batch: 2 deploys two at a time', async () => {
    const { deps, peak } = scripted({}, {})
    await new FleetRunner('f2', fleet({ batch: 2 }), members(fleet()), deps).go()
    expect(peak()).toBe(2)
  })

  it('a plan that blocks, asks questions or lacks an approval: nothing is deployed anywhere', async () => {
    const { deps, events } = scripted({
      a2: planOk({ blocking: true, findings: [{ id: 'disk', level: 'error', message: '/ is nearly full' }] }),
      a3: planOk({ questions: [{ id: 'env.KEY', kind: 'secret', message: 'Key', optional: false }] }),
      a4: planOk({ approval: { required: true } }),
    }, {})
    const run = await new FleetRunner('f3', fleet(), members(fleet()), deps).go()
    expect(run.state).toBe('failed')
    expect(events.some((e) => e.startsWith('run '))).toBe(false)
    expect(run.targets.map((t) => [t.name, t.state])).toEqual([['a1', 'skipped'], ['a2', 'failed'], ['a3', 'failed'], ['a4', 'failed']])
    expect(run.targets[1]!.message).toBe('the plan blocks: [disk] / is nearly full')
    expect(run.message).toBe('nothing was deployed: a2, a3, a4 are not ready')
  })

  it('the first failed release stops the batches after it; what went out stays out', async () => {
    const { deps, events } = scripted({}, { a2: 1 })
    const run = await new FleetRunner('f4', fleet(), members(fleet()), deps).go()
    expect(run.state).toBe('failed')
    expect(run.targets.map((t) => t.state)).toEqual(['ok', 'failed', 'skipped', 'skipped'])
    expect(events).not.toContain('run a3')
    expect(run.message).toBe('a2 failed: the servers after it were not deployed')
  })

  it('the typed confirmation a plan asks for is passed as --yes', async () => {
    const { deps, events } = scripted({ a1: planOk({ confirm: { app: 'myapp' } }) }, {})
    await new FleetRunner('f5', fleet({ targets: ['a1', 'a2'] }), members(fleet({ targets: ['a1', 'a2'] })), deps).go()
    expect(events).toContain('run a1 --yes=myapp')
    expect(events).toContain('run a2')
  })

  it('stop: the batch that runs finishes, nothing new starts', async () => {
    const { deps } = scripted({}, {})
    const runner = new FleetRunner('f6', fleet(), members(fleet()), deps)
    const done = runner.go()
    await new Promise((r) => setTimeout(r, 1))
    runner.stop()
    const run = await done
    expect(run.state).toBe('stopped')
    expect(run.targets.filter((t) => t.state === 'ok').length).toBeLessThan(4)
    expect(run.targets.at(-1)!.state).toBe('skipped')
  })

  it('a run that cannot be followed is a failure that says where to look', async () => {
    const { deps } = scripted({}, {})
    deps.follow = async () => ({ reason: 'ssh: connection reset' })
    const run = await new FleetRunner('f7', fleet({ targets: ['a1', 'a2'] }), members(fleet({ targets: ['a1', 'a2'] })), deps).go()
    expect(run.targets[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('could not follow') })
    expect(run.targets[1]!.state).toBe('skipped')
  })

  it('planVerdict: a plan that did not answer', () => {
    expect(planVerdict({ ok: false, diagnostics: [], failure: { code: 'ssh', message: 'Permission denied (publickey)' } } as CommandReply)).toEqual({ ok: false, message: 'Permission denied (publickey)' })
  })
})

describe('fleets in the targets file', () => {
  const file = (fleets: unknown) => ({ version: 1, targets: [target('a1'), target('a2'), target('a3')], fleets })

  it('two or more known, distinct targets; batch 1–20', () => {
    expect(checkTargetsFile(file([{ name: 'prod', targets: ['a1', 'a2'], batch: 2, protected: true }]))).toMatchObject({ ok: true, value: { fleets: [{ name: 'prod', targets: ['a1', 'a2'], batch: 2, protected: true }] } })
    expect(checkTargetsFile(file([{ name: 'prod', targets: ['a1'] }])).ok).toBe(false)
    expect(checkTargetsFile(file([{ name: 'prod', targets: ['a1', 'nope'] }])).ok).toBe(false)
    expect(checkTargetsFile(file([{ name: 'prod', targets: ['a1', 'a1'] }])).ok).toBe(false)
    expect(checkTargetsFile(file([{ name: 'prod', targets: ['a1', 'a2'], batch: 0 }])).ok).toBe(false)
    expect(checkTargetsFile(file([{ name: 'prod', targets: ['a1', 'a2'], extra: 1 }])).ok).toBe(false)
  })

  it('survive a target renamed or removed', () => {
    const fleets: Fleet[] = [{ name: 'prod', targets: ['a1', 'a2', 'a3'] }, { name: 'pair', targets: ['a1', 'a2'] }]
    expect(keepFleets(fleets, [target('b1'), target('a2'), target('a3')], ['a1', 'b1'])).toEqual([{ name: 'prod', targets: ['b1', 'a2', 'a3'] }, { name: 'pair', targets: ['b1', 'a2'] }])
    expect(keepFleets(fleets, [target('a2'), target('a3')])).toEqual([{ name: 'prod', targets: ['a2', 'a3'] }])
  })
})
