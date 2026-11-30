import { describe, expect, it } from 'vitest'
import { DeployConfigError, validateConfig } from '../src/config.js'
import { deployEnvFile } from '../src/notify.js'
import { plan, rollback, run } from '../src/pipeline.js'
import { applyOverride, policyProblems, timeFindings, type PolicyConfig } from '../src/policy.js'
import type { Output } from '../src/host.js'
import { readReleases } from '../src/state.js'
import { acmeConfig, context, ok } from './fake-host.js'
import { server } from './acme-server.js'

const NEW = 'b'.repeat(40)
const OLD = 'a'.repeat(40)
// The fake clock: Sunday 2026-10-11 12:00 UTC (13:00 in Luanda).
const SUNDAY_NOON = new Date('2026-10-11T12:00:00Z')

function deploying(policy: PolicyConfig, options: Parameters<typeof server>[0] = {}) {
  const { host } = server(options)
  const ctx = context(host, acmeConfig({ backup: { beforeMigrate: false }, policy }))
  return { host, ctx }
}

describe('the config', () => {
  it('accepts a full policy; names what is wrong', () => {
    const good: PolicyConfig = {
      freeze: [{ from: '2026-12-20', to: '2027-01-05', reason: 'year-end close' }],
      windows: { days: ['mon', 'tue', 'wed', 'thu'], hours: [9, 17], tz: 'Africa/Luanda' },
      requireChecks: { provider: 'github', repo: 'acme/api', token: 'GITHUB_CHECKS_TOKEN' },
      requireSigned: { allowedSigners: '/etc/basalt/acme.allowed_signers' },
      confirm: true,
    }
    expect(policyProblems(good)).toEqual([])
    expect(policyProblems({ freeze: [{ from: '2027-01-05', to: '2026-12-20', reason: '' }] })).toHaveLength(2)
    expect(policyProblems({ windows: { days: ['monday' as never], hours: [17, 9], tz: 'Mars/Olympus' } })).toHaveLength(3)
    expect(policyProblems({ requireChecks: { provider: 'github', repo: 'nope', token: 'ghp_abc def' } })).toHaveLength(2)
    expect(policyProblems({ requireSigned: { allowedSigners: 'relative/file' } })).toHaveLength(1)
    expect(() => validateConfig(acmeConfig({ policy: { windows: { hours: [9, 99] as [number, number] } } }))).toThrow(DeployConfigError)
  })
})

describe('time', () => {
  it('a freeze in force, a day or an hour outside the window', () => {
    expect(timeFindings({ freeze: [{ from: '2026-10-10', to: '2026-10-12', reason: 'audit week' }] }, SUNDAY_NOON)[0]!.message).toBe('deploys are frozen until 2026-10-12: audit week')
    expect(timeFindings({ freeze: [{ from: '2026-10-12', to: '2026-10-13', reason: 'later' }] }, SUNDAY_NOON)).toEqual([])
    expect(timeFindings({ windows: { days: ['mon', 'tue', 'wed', 'thu', 'fri'] } }, SUNDAY_NOON)[0]).toMatchObject({ id: 'policy.window', message: expect.stringContaining('it is Sun 12:00 UTC') })
    expect(timeFindings({ windows: { hours: [9, 13], tz: 'Africa/Luanda' } }, SUNDAY_NOON)[0]!.message).toContain('Sun 13:00 Africa/Luanda')
    expect(timeFindings({ windows: { hours: [9, 14], tz: 'Africa/Luanda' } }, SUNDAY_NOON)).toEqual([])
  })

  it('a run inside a freeze is refused before anything changes; plan says the same', async () => {
    const { host, ctx } = deploying({ freeze: [{ from: '2026-10-01', to: '2026-10-31', reason: 'audit month' }] })
    await expect(run(ctx)).rejects.toMatchObject({ code: 'preflight', findings: [expect.objectContaining({ id: 'policy.freeze' })] })
    expect(host.commands('git').filter((c) => c.includes('merge'))).toEqual([])
    expect(await readReleases(ctx)).toEqual([])
    expect(await plan(ctx)).toBe(1)
  })

  it('--override lets it through, as a warning; the reason is on the release', async () => {
    const { host, ctx } = deploying({ freeze: [{ from: '2026-10-01', to: '2026-10-31', reason: 'audit month' }] })
    expect(await run(ctx, { override: 'security fix CVE-2026-1234' })).toBe(0)
    expect(host.transcript).toContain('overridden: security fix CVE-2026-1234')
    expect((await readReleases(ctx)).at(-1)).toMatchObject({ status: 'ok', override: 'security fix CVE-2026-1234' })
  })

  it('a short reason is refused', async () => {
    const { ctx } = deploying({ freeze: [{ from: '2026-10-01', to: '2026-10-31', reason: 'x' }] })
    await expect(run(ctx, { override: 'urgent' })).rejects.toThrow(/at least 10 characters/)
  })

  it('a rollback is never stopped by time', async () => {
    const { ctx } = deploying({ windows: { days: ['mon'] } })
    expect(await run(ctx, { override: 'first deploy of the day' })).toBe(0)
    expect(await rollback(ctx)).toBe(0)
  })

  it('only policy errors are overridden', () => {
    const findings = applyOverride([{ id: 'disk', level: 'error', message: 'full' }, { id: 'policy.window', level: 'error', message: 'closed' }], 'reason long enough')
    expect(findings.map((f) => f.level)).toEqual(['error', 'warning'])
  })
})

describe('the commit', () => {
  const checks = (status: unknown, runs: unknown) => (r: { url: string }) => {
    if (r.url.endsWith('/status')) return { status: 200, body: JSON.stringify(status) }
    if (r.url.includes('/check-runs')) return { status: 200, body: JSON.stringify(runs) }
    return { status: 200 }
  }
  const policy: PolicyConfig = { requireChecks: { provider: 'github', repo: 'acme/api', token: 'GH_TOKEN' } }
  const withToken = (host: ReturnType<typeof server>['host'], ctx: ReturnType<typeof context>) => host.put(deployEnvFile(ctx), 'GH_TOKEN=ghp_test\n', 0o600)

  it('green on GitHub: deploys; the token is sent, the incoming sha asked', async () => {
    const { host, ctx } = deploying(policy)
    withToken(host, ctx)
    host.respond = checks({ state: 'success', statuses: [{ context: 'ci/build', state: 'success' }] }, { check_runs: [{ name: 'verify', status: 'completed', conclusion: 'success' }, { name: 'docs', status: 'completed', conclusion: 'skipped' }] })
    expect(await run(ctx)).toBe(0)
    const asked = host.requests.filter((r) => r.url.startsWith('https://api.github.com/'))
    expect(asked.map((r) => r.url)).toEqual([`https://api.github.com/repos/acme/api/commits/${NEW}/status`, `https://api.github.com/repos/acme/api/commits/${NEW}/check-runs?per_page=100`])
    expect(asked[0]!.headers.authorization).toBe('Bearer ghp_test')
  })

  it('a failed check refuses the commit before the merge; still running and no checks too', async () => {
    for (const [runs, said] of [
      [{ check_runs: [{ name: 'verify', status: 'completed', conclusion: 'failure' }] }, 'failed on acme/api: verify (failure)'],
      [{ check_runs: [{ name: 'verify', status: 'in_progress', conclusion: null }] }, 'is still being checked'],
      [{ check_runs: [] }, 'has no checks'],
    ] as const) {
      const { host, ctx } = deploying(policy)
      withToken(host, ctx)
      host.respond = checks({ state: 'pending', statuses: [] }, runs)
      await expect(run(ctx)).rejects.toMatchObject({ code: 'preflight', findings: [expect.objectContaining({ id: 'policy.checks', message: expect.stringContaining(said) })] })
      expect(host.commands('git').filter((c) => c.includes('merge'))).toEqual([])
    }
  })

  it('the token missing, or GitHub refusing, is a refusal that says so', async () => {
    const { ctx } = deploying(policy)
    await expect(run(ctx)).rejects.toMatchObject({ findings: [expect.objectContaining({ message: 'GH_TOKEN is not set: the commit\'s checks cannot be read' })] })
    const other = deploying(policy)
    withToken(other.host, other.ctx)
    other.host.respond = () => ({ status: 404 })
    await expect(run(other.ctx)).rejects.toMatchObject({ findings: [expect.objectContaining({ message: expect.stringContaining('GitHub answered 404') })] })
  })

  it('a signature: git verify-commit, against the allowed signers file', async () => {
    const { host, ctx } = deploying({ requireSigned: { allowedSigners: '/etc/basalt/acme.allowed_signers' } })
    host.on(({ command, args }) => (command === 'git' && args.includes('verify-commit') ? { code: 1, stdout: '', stderr: 'error: no signature found\n' } : undefined))
    await expect(run(ctx)).rejects.toMatchObject({ findings: [expect.objectContaining({ id: 'policy.signed', message: `${NEW.slice(0, 7)} is not signed by an allowed key: error: no signature found` })] })
    expect(host.commands('git').find((c) => c.includes('verify-commit'))).toBe(`git -c gpg.ssh.allowedSignersFile=/etc/basalt/acme.allowed_signers verify-commit --end-of-options ${NEW}`)

    const signed = deploying({ requireSigned: {} })
    signed.host.on(({ command, args }) => (command === 'git' && args.includes('verify-commit') ? ok() : undefined))
    expect(await run(signed.ctx)).toBe(0)
  })

  it('--skip=fetch checks the commit already checked out', async () => {
    const { host, ctx } = deploying({ requireSigned: {} })
    host.on(({ command, args }) => (command === 'git' && args.includes('verify-commit') ? { code: 1, stdout: '', stderr: 'bad' } : undefined))
    await expect(run(ctx, { skip: ['fetch'] })).rejects.toMatchObject({ findings: [expect.objectContaining({ message: expect.stringContaining(OLD.slice(0, 7)) })] })
  })
})

describe('confirm', () => {
  it('without a terminal: --yes=<app>, and only the right name', async () => {
    const { ctx } = deploying({ confirm: true })
    await expect(run(ctx)).rejects.toMatchObject({ code: 'preflight', findings: [expect.objectContaining({ id: 'policy.confirm', fix: '--yes=acme' })] })
    await expect(run(ctx, { yes: 'other' })).rejects.toThrow(/does not name this app/)
    expect(await run(ctx, { yes: 'acme' })).toBe(0)
  })

  it('at a terminal: the typed name', async () => {
    const { host, ctx } = deploying({ confirm: true })
    host.tty = true
    host.answers = ['acme']
    expect(await run(ctx)).toBe(0)
    const again = deploying({ confirm: true })
    again.host.tty = true
    again.host.answers = ['acm']
    await expect(run(again.ctx)).rejects.toThrow('not confirmed')
  })

  it('plan tells the UI to ask', async () => {
    const { host, ctx } = deploying({ confirm: true })
    const results: unknown[] = []
    ;(host.out as Output).result = (command, data) => { if (command === 'plan') results.push(data) }
    await plan(ctx)
    expect(results[0]).toMatchObject({ confirm: { app: 'acme' } })
  })
})
