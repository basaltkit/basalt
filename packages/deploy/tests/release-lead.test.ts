import { describe, expect, it } from 'vitest'
import { rollback, run } from '../src/pipeline.js'
import { readReleases } from '../src/state.js'
import { acmeConfig, context, ok } from './fake-host.js'
import { server } from './acme-server.js'

describe('what DORA needs, on every release', () => {
  it('a run says it is a run, and the median age of the commits it brought; a rollback says so', async () => {
    const { host } = server()
    const now = Math.floor(new Date('2026-10-11T12:00:00Z').getTime() / 1000)
    host.on(({ command, args }) => (command === 'git' && args[0] === 'log' && args[1] === '--format=%ct'
      ? ok(`${now - 600}\n${now - 3600}\n${now - 7200}\n`)
      : undefined))
    const ctx = context(host, acmeConfig({ backup: { beforeMigrate: false } }))
    expect(await run(ctx)).toBe(0)
    expect(await rollback(ctx)).toBe(0)
    const [deployed, rolledBack] = await readReleases(ctx)
    expect(deployed).toMatchObject({ action: 'run', lead: { commits: 3, medianSeconds: 3600 } })
    expect(rolledBack).toMatchObject({ action: 'rollback' })
    expect(rolledBack).not.toHaveProperty('lead')
    expect(host.commands('git').find((c) => c.startsWith('git log --format=%ct'))).toBe(`git log --format=%ct --max-count=500 ${'a'.repeat(40)}..${'b'.repeat(40)}`)
  })

  it('no lead when git cannot say, or nothing new came', async () => {
    const { host } = server()
    host.on(({ command, args }) => (command === 'git' && args[0] === 'log' && args[1] === '--format=%ct' ? { code: 128, stdout: '', stderr: 'bad range' } : undefined))
    const ctx = context(host, acmeConfig({ backup: { beforeMigrate: false } }))
    expect(await run(ctx)).toBe(0)
    expect((await readReleases(ctx))[0]).not.toHaveProperty('lead')
    expect(await run(ctx, { skip: ['fetch'] })).toBe(0)
    expect((await readReleases(ctx))[1]).not.toHaveProperty('lead')
  })
})
