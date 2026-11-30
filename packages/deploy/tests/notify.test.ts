import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { DeployConfigError, validateConfig } from '../src/config.js'
import { deployEnvFile, notifyCommand, notifyProblems, notifyUrlProblem, render, type NotifyPayload, type NotifyTarget } from '../src/notify.js'
import { rollback, run } from '../src/pipeline.js'
import { readReleases } from '../src/state.js'
import { acmeConfig, context, FakeHost } from './fake-host.js'
import { server } from './acme-server.js'

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX'
const HOOK = 'https://ops.example.com/deploys'
const targets: NotifyTarget[] = [
  { kind: 'slack', url: 'SLACK_DEPLOY_WEBHOOK', on: ['started', 'ok', 'rolled-back'] },
  { kind: 'webhook', url: 'OPS_WEBHOOK', secret: 'OPS_SECRET' },
]

function notifying(options: Parameters<typeof server>[0] = {}, notify: NotifyTarget[] = targets) {
  const { host } = server(options)
  const ctx = context(host, acmeConfig({ backup: { beforeMigrate: false }, notify }))
  host.put(deployEnvFile(ctx), `SLACK_DEPLOY_WEBHOOK=${SLACK}\nOPS_WEBHOOK=${HOOK}\nOPS_SECRET=whsec-1\n`, 0o600)
  const sent = () => host.requests.filter((r) => r.url === SLACK || r.url === HOOK)
  return { host, ctx, sent }
}

describe('the config', () => {
  it('names keys, never URLs; known kinds and events', () => {
    expect(notifyProblems(targets)).toEqual([])
    expect(notifyProblems([{ kind: 'slack', url: SLACK }])[0]).toMatch(/never the URL itself/)
    expect(notifyProblems([{ kind: 'email', url: 'X' }])[0]).toMatch(/slack, teams or webhook/)
    expect(notifyProblems([{ kind: 'slack', url: 'X', secret: 'S' }])[0]).toMatch(/kind: 'webhook' only/)
    expect(notifyProblems([{ kind: 'webhook', url: 'X', on: ['deployed'] }])[0]).toMatch(/on must list/)
    expect(notifyProblems({})).toEqual(['notify must be a list of targets'])
    expect(() => validateConfig(acmeConfig({ notify: [{ kind: 'slack', url: SLACK }] as NotifyTarget[] }))).toThrow(DeployConfigError)
  })

  it('https only, or http to this machine', () => {
    expect(notifyUrlProblem(SLACK)).toBeUndefined()
    expect(notifyUrlProblem('http://127.0.0.1:9000/hook')).toBeUndefined()
    expect(notifyUrlProblem('http://ops.example.com/hook')).toMatch(/https/)
    expect(notifyUrlProblem('file:///etc/passwd')).toMatch(/https/)
    expect(notifyUrlProblem('nope')).toBe('is not a URL')
  })
})

describe('a run notifies', () => {
  it('started and ok to Slack; the outcome, signed, to the webhook', async () => {
    const { ctx, sent } = notifying()
    expect(await run(ctx, { actor: 'alice' })).toBe(0)
    const requests = sent()
    expect(requests.map((r) => r.url)).toEqual([SLACK, SLACK, HOOK])
    expect(JSON.parse(requests[0]!.body).text).toBe(`✅ acme ${'b'.repeat(7)}: deploy started`)
    expect(JSON.parse(requests[1]!.body).text).toBe(`✅ acme ${'b'.repeat(7)}: deployed`)

    const hook = requests[2]!
    const body = JSON.parse(hook.body) as NotifyPayload
    expect(body).toMatchObject({ v: 1, event: 'ok', status: 'ok', app: 'acme', sha: 'b'.repeat(40), actor: 'alice', url: 'https://acme.example.com' })
    const [t, v1] = hook.headers['x-basalt-signature']!.split(',').map((p) => p.split('=')[1])
    expect(v1).toBe(createHmac('sha256', 'whsec-1').update(`${t}.${hook.body}`).digest('hex'))
  })

  it('a rollback is notified too; the IP address goes to the signed webhook only', async () => {
    const { host, ctx, sent } = notifying()
    host.env['SSH_CONNECTION'] = '192.0.2.10 50022 192.0.2.1 22'
    await run(ctx)
    const before = sent().length
    expect(await rollback(ctx, undefined, { actor: 'bob' })).toBe(0)
    const after = sent().slice(before)
    expect(after.map((r) => r.url)).toEqual([SLACK, HOOK])
    expect(after[0]!.body).not.toContain('192.0.2.10')
    expect(JSON.parse(after[1]!.body)).toMatchObject({ actor: 'bob', client: '192.0.2.10' })
  })

  it('a failed health check is "rolled-back", with why', async () => {
    const { ctx, sent } = notifying({ healthyAt: (sha) => sha !== 'b'.repeat(40) })
    expect(await run(ctx)).toBe(1)
    const outcome = sent().filter((r) => !r.body.includes('deploy started'))
    expect(outcome.map((r) => r.url)).toEqual([SLACK, HOOK])
    expect(JSON.parse(outcome[0]!.body).text).toContain('rolled back')
    expect(JSON.parse(outcome[1]!.body)).toMatchObject({ status: 'rolled-back', note: expect.any(String) })
  })

  it('a target that fails is a warning: the release and the exit code do not change', async () => {
    const { host, ctx } = notifying()
    host.respond = (r) => (r.url === SLACK ? { error: 'getaddrinfo ENOTFOUND hooks.slack.com' } : r.url === HOOK ? { status: 500 } : { status: 200 })
    expect(await run(ctx)).toBe(0)
    expect((await readReleases(ctx)).at(-1)!.status).toBe('ok')
    expect(host.transcript).toContain('notification slack:SLACK_DEPLOY_WEBHOOK not sent: getaddrinfo ENOTFOUND')
    expect(host.transcript).toContain('notification webhook:OPS_WEBHOOK not sent: answered 500')
  })

  it('a missing key, a plain-http URL or a missing secret is said, and nothing is sent unsigned', async () => {
    const { host, ctx, sent } = notifying()
    host.put(deployEnvFile(ctx), `SLACK_DEPLOY_WEBHOOK=http://hooks.example.com/x\nOPS_WEBHOOK=${HOOK}\n`, 0o600)
    expect(await run(ctx)).toBe(0)
    expect(sent()).toEqual([])
    expect(host.transcript).toContain('SLACK_DEPLOY_WEBHOOK must be https://')
    expect(host.transcript).toContain('OPS_SECRET is not set: the webhook would go unsigned')
  })

  it('the environment is the fallback (CI)', async () => {
    const { host, ctx, sent } = notifying({}, [{ kind: 'teams', url: 'TEAMS_URL' }])
    host.env['TEAMS_URL'] = 'https://example.webhook.office.com/x'
    expect(await run(ctx)).toBe(0)
    const [teams] = host.requests.filter((r) => r.url === 'https://example.webhook.office.com/x')
    expect(JSON.parse(teams!.body).attachments[0].content.body[0].text).toContain('deployed')
    expect(sent()).toEqual([])
  })

  it('no notify, no request', async () => {
    const { host } = server()
    const ctx = context(host, acmeConfig({ backup: { beforeMigrate: false } }))
    expect(await run(ctx)).toBe(0)
    expect(host.requests.filter((r) => r.method === 'POST')).toEqual([])
  })
})

describe('basalt-deploy notify', () => {
  it('a test to every target, whatever its events; each answer reported', async () => {
    const { host, ctx, sent } = notifying()
    host.respond = (r) => (r.url === HOOK ? { status: 404 } : { status: 200 })
    expect(await notifyCommand(ctx, undefined)).toBe(1)
    expect(sent().map((r) => r.url)).toEqual([SLACK, HOOK])
    expect(JSON.parse(sent()[0]!.body).text).toContain('test notification')
    expect(host.transcript).toContain('slack:SLACK_DEPLOY_WEBHOOK: sent (200)')
    expect(host.transcript).toContain('webhook:OPS_WEBHOOK: answered 404')
  })

  it('--event picks the message; an unknown event is refused; no targets is a warning', async () => {
    const { ctx, sent } = notifying()
    expect(await notifyCommand(ctx, 'rolled-back')).toBe(0)
    expect(JSON.parse(sent()[0]!.body).text).toContain('rolled back')
    await expect(notifyCommand(ctx, 'party')).rejects.toThrow(/--event must be one of/)
    const bare = new FakeHost()
    expect(await notifyCommand(context(bare, acmeConfig()), undefined)).toBe(1)
    expect(bare.transcript).toContain('no notify targets')
  })
})

describe('render', () => {
  const payload: NotifyPayload = { v: 1, event: 'failed', app: 'acme', domain: 'acme.example.com', host: 'srv', sha: 'a'.repeat(40), previous: 'c'.repeat(40), actor: 'alice', via: 'ui', client: '192.0.2.1', note: 'build failed', at: '2026-11-30T10:00:00Z' }
  it('Slack: headline and facts, no client address', () => {
    const { body } = render({ kind: 'slack', url: 'K' }, payload, undefined, new Date())
    expect(body).toContain('❌ acme aaaaaaa: deploy failed')
    expect(body).toContain('ccccccc → aaaaaaa')
    expect(body).toContain('alice (ui)')
    expect(body).not.toContain('192.0.2.1')
  })
  it('a webhook without a secret is unsigned', () => {
    expect(render({ kind: 'webhook', url: 'K' }, payload, undefined, new Date()).headers).not.toHaveProperty('x-basalt-signature')
  })
})
