// @vitest-environment jsdom
import { createHmac, webcrypto } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Commits, PlanResult, StatusResult } from '@basaltkit/deploy/protocol'
import { Api, ApiError, PROOF_CONTEXT, type Fetch } from '../src/client/api.js'
import { App } from '../src/client/app.js'
import type { CommandReply, TargetsReply } from '../src/client/messages.js'
import { problem } from '../src/client/reply.js'
import { INDEX_HTML } from '../src/page.js'

/**
 * Each screen's states against a scripted local API: what the page shows
 * for every shape of reply, and what it sends.
 */

type Handler = (body: Record<string, unknown>) => Response | Promise<Response>
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const RUN = '20261011T120000Z-0123456789ab'
const hello = { v: 1, ts: '2026-10-11T12:00:00.000Z', seq: 0, type: 'hello', tool: '@basaltkit/deploy', version: '0.5.0', protocol: 1, command: 'status', pid: 1, host: 'server-1' } as const
const targets: TargetsReply = {
  path: '/home/alice/.config/basalt/deploy-targets.json', exists: true, actor: 'alice',
  targets: [{ name: 'staging', ssh: 'deploy@staging.example.com', dir: '/srv/myapp' }, { name: 'production', ssh: 'myapp-prod', port: 2222, dir: '/srv/myapp', protected: true }],
}
const status = (over: Partial<StatusResult> = {}): StatusResult => ({
  app: 'myapp', stateDir: '/srv/myapp/.basalt', lock: null, hold: null,
  releases: [
    { sha: 'b'.repeat(40), at: '2026-10-11T12:00:00.000Z', user: 'deploy', status: 'ok', migrations: ['20261011_init'], actor: 'alice', via: 'ui', client: '192.0.2.10' },
    { sha: 'a'.repeat(40), at: '2026-10-10T12:00:00.000Z', user: 'deploy', status: 'ok', migrations: [] },
    { sha: 'c'.repeat(40), at: '2026-10-09T12:00:00.000Z', user: 'deploy', status: 'failed', migrations: [], note: 'build failed', backup: '/srv/myapp/.basalt/backups/x.dump' },
  ],
  process: { kind: 'pm2', name: 'myapp-api', running: true, status: 'online', pid: 42 },
  ...over,
})
const plan = (over: Partial<PlanResult> = {}): PlanResult => ({
  findings: [{ id: 'C4', level: 'warning', message: 'the certificate expires in 9 days', fix: 'certbot renew' }, { id: 'C2', level: 'error', message: 'the tree is dirty', fix: 'git stash' }],
  lines: [{ step: 'migrate', text: 'prisma migrate deploy' }, { step: 'release', text: 'pm2 restart' }],
  questions: [
    { id: 'env.API_TOKEN', kind: 'secret', message: 'API token', key: 'API_TOKEN', optional: false },
    { id: 'env.REGION', kind: 'choice', message: 'Region', optional: true, choices: ['eu', 'us'], default: 'eu' },
    { id: 'env.METRICS', kind: 'confirm', message: 'Send metrics?', optional: false, default: 'yes' },
    { id: 'env.SUPPORT_EMAIL', kind: 'text', message: 'Support address', optional: true, default: 'help@example.com' },
  ],
  blocking: false,
  ...over,
})
const reply = (result: unknown, over: Partial<CommandReply> = {}): CommandReply => ({ ok: true, hello: hello as never, result, exitCode: 0, diagnostics: [], ...over })

const SERVER_KEY = Buffer.alloc(32, 7).toString('base64url')
/** The local server's answer to the page's check (Session.prove). */
const prove = (body: Record<string, unknown>) => json({ proof: createHmac('sha256', Buffer.from(SERVER_KEY, 'base64url')).update(`${PROOF_CONTEXT}${String(body['nonce'])}`).digest('base64url') })

let routes: Record<string, Handler>
let sent: Array<{ route: string; body: Record<string, unknown> }>
let app: App

const fetchImpl: Fetch = async (input, init) => {
  const route = input.replace('/api/', '')
  const body = JSON.parse(String(init.body)) as Record<string, unknown>
  sent.push({ route, body })
  const handler = routes[route]
  if (!handler) return json({ error: `no route ${route}` }, 404)
  return handler(body)
}

const until = async (check: () => boolean, what = 'condition') => {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${document.getElementById('app')?.textContent?.slice(0, 1500)}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}
const main = () => document.getElementById('app') as HTMLElement
const has = (text: string) => main().textContent?.includes(text) === true
const click = (label: string | RegExp, scope: ParentNode = document) => {
  const button = [...scope.querySelectorAll('button')].find((b) => (typeof label === 'string' ? b.textContent === label : label.test(b.textContent ?? '')))
  if (!button) throw new Error(`no button ${label}: ${[...scope.querySelectorAll('button')].map((b) => b.textContent).join(' | ')}`)
  button.click()
}
const confirmDialog = async (label: string) => {
  await until(() => document.querySelector('dialog') !== null, 'a dialog')
  click(label, document.querySelector('dialog') as HTMLDialogElement)
}

async function start(): Promise<void> {
  document.documentElement.innerHTML = INDEX_HTML.replace(/^<!doctype html>\n/, '')
  app = new App(new Api('tok', fetchImpl, { serverKey: SERVER_KEY, crypto: webcrypto as unknown as Crypto }), {
    nav: document.getElementById('nav') as HTMLElement,
    bar: document.getElementById('target-bar') as HTMLElement,
    main: main(),
    session: document.getElementById('session') as HTMLElement,
  }, sessionStorage)
  await app.start()
}

beforeEach(() => {
  sent = []
  sessionStorage.clear()
  routes = {
    hello: prove,
    targets: () => json(targets),
    status: () => json(reply(status())),
    plan: () => json(reply(plan())),
  }
})

describe('status', () => {
  it('a live lock, an active run to attach, the last run, a hold, compose lines', async () => {
    routes['status'] = () => json(reply(status({
      lock: { holder: { pid: 5100, host: 'server-1', startedAt: '2026-10-11T12:00:00.000Z', actor: 'bob', command: 'run', runId: RUN }, stale: false, corrupt: false },
      activeRun: { runId: RUN, pid: 5100, command: 'run', actor: 'bob', startedAt: '2026-10-11T12:00:00.000Z', alive: false },
      lastRun: { runId: '20261010T120000Z-0123456789ab', command: 'rollback', complete: false },
      hold: { sha: 'a'.repeat(40), at: '2026-10-11T12:00:00.000Z', actor: 'bob', note: 'rolled back from bbbbbbb' },
      process: { kind: 'compose', lines: ['myapp-api  running', 'myapp-worker  restarting'] },
    })))
    await start()
    await until(() => has('Active run'))
    expect(has('Held by pid 5100 on server-1 — bob, run')).toBe(true)
    expect(has('not seen alive')).toBe(true)
    expect(has('did not end with done')).toBe(true)
    expect(has('is held since')).toBe(true)
    expect(has('myapp-worker  restarting')).toBe(true)
    expect(document.querySelector('.target-bar')?.textContent).toBe('staging · deploy@staging.example.com · /srv/myapp · host server-1 · deploy 0.5.0 · app myapp')
    routes['attach'] = () => new Response(`${JSON.stringify({ kind: 'state', state: 'ended', exitCode: 0 })}\n`)
    click('Attach')
    await until(() => sent.some((s) => s.route === 'attach'))
    expect(sent.find((s) => s.route === 'attach')?.body).toEqual({ target: 'staging', runId: RUN, fromSeq: 0 })
  })

  it('a stale or corrupt lock, a stopped process, a finished last run; a failure is explained with diagnostics', async () => {
    routes['status'] = () => json(reply(status({
      lock: { stale: true, corrupt: true },
      lastRun: { runId: RUN, command: 'run', complete: true, exitCode: 1, endedAt: '2026-10-11T12:00:00.000Z' },
      process: { kind: 'pm2', name: 'myapp-api', running: false },
      releases: [],
    }), { diagnostics: ['Welcome'] }))
    await start()
    await until(() => has('Corrupt lock file'))
    expect(has('stale: that process is gone')).toBe(true)
    expect(has('not running')).toBe(true)
    expect(has('exit 1')).toBe(true)
    expect(has('No healthy release recorded yet.')).toBe(true)
    expect(main().querySelector('details pre')?.textContent).toBe('Welcome')
    routes['status'] = () => json({ ok: false, failure: { code: 'host-key', message: 'this host\'s key is not in your known_hosts', hint: 'connect once from a terminal' }, diagnostics: ['Host key verification failed.'] })
    click('Refresh')
    await until(() => has('known_hosts'))
    expect(main().querySelector('[role="alert"]')?.textContent).toMatch(/known_hosts.*\[host-key\].*connect once/s)
    routes['status'] = () => json({ error: 'at most 4 ssh sessions at a time' }, 429)
    click('Refresh')
    await until(() => has('at most 4 ssh sessions'))
  })
})

describe('plan & deploy', () => {
  it('findings errors first, the steps, every kind of question; a blocking plan disables Deploy', async () => {
    routes['plan'] = () => json(reply(plan({ blocking: true }), { ok: false, exitCode: 1 }))
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => has('What a run would do'))
    const findings = [...main().querySelectorAll('ul li')].map((li) => li.textContent)
    expect(findings[0]).toMatch(/^Error \[C2\] the tree is dirtyFix: git stash/)
    expect((document.getElementById('q-0') as HTMLInputElement).type).toBe('password')
    expect((document.getElementById('q-1') as HTMLSelectElement).value).toBe('eu')
    expect((document.getElementById('q-2') as HTMLInputElement).checked).toBe(true)
    expect([...main().querySelectorAll('button')].find((b) => b.textContent === 'Deploy…')?.disabled).toBe(true)
    expect(has('stop a run')).toBe(true)
  })

  it('deploy: the confirm names the server and the migration; answers sent once, every field emptied; a refused answer points at its field', async () => {
    routes['status'] = () => json(reply(status({ hold: { sha: 'a'.repeat(40), at: '2026-10-11T12:00:00.000Z', actor: 'bob', note: 'held' } })))
    routes['run'] = () => json({ ok: false, hello, error: { v: 1, ts: 'x', seq: 1, type: 'error', code: 'answer-invalid', message: 'the answer for env.API_TOKEN is refused: too short' }, exitCode: 1, diagnostics: [] })
    await start()
    await until(() => has('Current release'))
    click('Plan & deploy')
    click('Run plan')
    await until(() => document.getElementById('q-0') !== null)
    ;(document.getElementById('q-0') as HTMLInputElement).value = 'short'
    ;(document.getElementById('q-3') as HTMLInputElement).value = ''
    ;(document.getElementById('unhold') as HTMLInputElement).checked = true
    click('Deploy…')
    await until(() => document.querySelector('dialog') !== null)
    expect(document.querySelector('dialog')?.textContent).toMatch(/Deploy to staging\?.*host server-1.*app myapp.*This will migrate the database/s)
    await confirmDialog('Deploy')
    await until(() => sent.some((s) => s.route === 'run'))
    const body = sent.find((s) => s.route === 'run')?.body
    expect(body).toEqual({ target: 'staging', confirm: true, confirmedTarget: targets.targets[0], unhold: true, answers: [{ id: 'env.API_TOKEN', value: 'short' }, { id: 'env.REGION', value: 'eu' }, { id: 'env.METRICS', value: 'yes' }] })
    for (const id of ['q-0', 'q-1', 'q-3']) expect((document.getElementById(id) as HTMLInputElement).value, id).toBe('')
    expect((document.getElementById('q-2') as HTMLInputElement).checked).toBe(false)
    await until(() => (document.getElementById('q-0-error')?.textContent ?? '') !== '')
    expect(document.getElementById('q-0-error')?.textContent).toMatch(/too short — type it again/)
  })

  it('only the policy blocks: a reason of 10+ characters enables Deploy and is sent as override', async () => {
    routes['plan'] = () => json(reply(plan({ blocking: true, questions: [], findings: [{ id: 'policy.freeze', level: 'error', message: 'deploys are frozen until 2027-01-05: year-end close' }] }), { ok: false, exitCode: 1 }))
    routes['run'] = () => json({ ok: true, hello, result: { runId: '20261011T120000Z-0123456789ab', pid: 1 }, exitCode: 0, diagnostics: [] })
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => document.getElementById('override') !== null)
    const deploy = () => [...main().querySelectorAll('button')].find((b) => b.textContent === 'Deploy…') as HTMLButtonElement
    expect(deploy().disabled).toBe(true)
    expect(has('Only the deploy policy stops this run')).toBe(true)
    const reason = document.getElementById('override') as HTMLTextAreaElement
    reason.value = 'short'
    reason.dispatchEvent(new Event('input'))
    expect(deploy().disabled).toBe(true)
    reason.value = '  security fix for CVE-2026-1234  '
    reason.dispatchEvent(new Event('input'))
    expect(deploy().disabled).toBe(false)
    click('Deploy…')
    await until(() => document.querySelector('dialog') !== null)
    await confirmDialog('Deploy')
    await until(() => sent.some((s) => s.route === 'run'))
    expect(sent.find((s) => s.route === 'run')?.body).toMatchObject({ override: 'security fix for CVE-2026-1234' })
  })

  it('a plan that asks for confirmation: the dialog wants the app name, sent as yes', async () => {
    routes['plan'] = () => json(reply(plan({ blocking: false, questions: [], findings: [], confirm: { app: 'myapp' } })))
    routes['run'] = () => json({ ok: true, hello, result: { runId: '20261011T120000Z-0123456789ab', pid: 1 }, exitCode: 0, diagnostics: [] })
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => has('What a run would do'))
    click('Deploy…')
    await until(() => document.getElementById('confirm-name') !== null)
    const name = document.getElementById('confirm-name') as HTMLInputElement
    name.value = 'myapp'
    name.dispatchEvent(new Event('input'))
    await confirmDialog('Deploy')
    await until(() => sent.some((s) => s.route === 'run'))
    expect(sent.find((s) => s.route === 'run')?.body).toMatchObject({ yes: 'myapp' })
    expect(sent.find((s) => s.route === 'run')?.body).not.toHaveProperty('override')
  })

  it('approval: ask, then (someone else) approve; Deploy waits for an approved request', async () => {
    const request = { id: '0123456789ab', sha: 'e'.repeat(40), state: 'pending', requestedBy: { actor: 'alice' }, requestedAt: '2026-11-30T10:00:00Z', expiresAt: '2026-12-01T10:00:00Z', note: 'release 2026.12' }
    let stage: 'none' | 'pending' | 'approved' = 'none'
    routes['plan'] = () => json(reply(plan({ blocking: false, questions: [], findings: [], approval: { required: true, sha: 'e'.repeat(40), ...(stage === 'none' ? {} : { request: { ...request, state: stage, ...(stage === 'approved' ? { approvedBy: { actor: 'bob' } } : {}) } }) } } as never)))
    routes['request'] = () => { stage = 'pending'; return json(reply({ required: true, requests: [request] })) }
    routes['approve'] = () => { stage = 'approved'; return json(reply({ required: true, requests: [request] })) }
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => has('needs a second person'))
    const deploy = () => [...main().querySelectorAll('button')].find((b) => b.textContent === 'Deploy…') as HTMLButtonElement
    expect(deploy().disabled).toBe(true)
    ;(document.getElementById('approval-note') as HTMLInputElement).value = 'release 2026.12'
    click('Request approval')
    await until(() => has('waits for approval'))
    expect(sent.find((s) => s.route === 'request')?.body).toMatchObject({ target: 'staging', note: 'release 2026.12' })
    expect(deploy().disabled).toBe(true)
    click('Approve')
    await until(() => has('approved by bob'))
    expect(sent.find((s) => s.route === 'approve')?.body).toMatchObject({ id: '0123456789ab' })
    expect(deploy().disabled).toBe(false)
  })

  it('the local server refuses an answer: the field says so', async () => {
    routes['run'] = () => json({ error: 'answers: env.API_TOKEN is not one of the questions of the last plan', field: 'env.API_TOKEN' }, 400)
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => document.getElementById('q-0') !== null)
    ;(document.getElementById('q-0') as HTMLInputElement).value = 'tok'
    click('Deploy…')
    await confirmDialog('Deploy')
    await until(() => (document.getElementById('q-0-error')?.textContent ?? '') !== '')
    expect(has('The UI refused the request')).toBe(true)
  })

  it('the target changed in the file after the confirmation: refused, said so, and the page shows the file\'s values again', async () => {
    routes['run'] = () => json({ error: 'staging changed in the targets file after you confirmed (deploy@staging.example.com · /srv/myapp → deploy@other.example.com · /srv/myapp): nothing was sent — check it and confirm again', changed: true }, 409)
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => document.getElementById('q-0') !== null)
    ;(document.getElementById('q-0') as HTMLInputElement).value = 'tok'
    routes['targets'] = () => json({ ...targets, targets: [{ ...targets.targets[0], ssh: 'deploy@other.example.com' }, targets.targets[1]] })
    click('Deploy…')
    await confirmDialog('Deploy')
    await until(() => has('changed in the targets file after you confirmed'))
    await until(() => document.getElementById('target-bar')?.textContent?.includes('deploy@other.example.com') === true, 'the bar with the new ssh')
    expect(app.current?.ssh).toBe('deploy@other.example.com')
  })

  it('a required secret left empty: the browser does not submit', async () => {
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => document.getElementById('q-0') !== null)
    click('Deploy…')
    await new Promise((r) => setTimeout(r, 50))
    expect(document.querySelector('dialog')).toBeNull()
  })

  it('a detached run opens the live view; attended and env-only stream in the page; protected needs the name', async () => {
    const fill = () => { (document.getElementById('q-0') as HTMLInputElement).value = 'tok' }
    routes['run'] = (body) => (body['attended'] ? new Response(`${JSON.stringify({ kind: 'state', state: 'ended', exitCode: 0 })}\n`) : json(reply({ runId: RUN, pid: 5100, log: '/x' })))
    routes['attach'] = () => new Response(`${JSON.stringify({ kind: 'hello', hello })}\n${JSON.stringify({ kind: 'state', state: 'ended', exitCode: 0 })}\n`)
    routes['env'] = () => new Response(`${JSON.stringify({ kind: 'state', state: 'ended', code: 'abnormal', reason: 'the output ended without done' })}\n`)
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => document.getElementById('q-0') !== null)
    fill()
    click('Deploy…')
    await confirmDialog('Deploy')
    await until(() => document.getElementById('run-title')?.textContent === `run ${RUN}`)
    await until(() => has('Finished: exit 0'))
    click('Plan & deploy')
    ;(document.getElementById('attended') as HTMLInputElement).checked = true
    fill()
    click('Deploy…')
    await confirmDialog('Deploy')
    await until(() => document.getElementById('run-title')?.textContent === 'run on staging (attended)')
    // The page checked its server first (answers go with it), then streamed.
    await until(() => sent.some((s) => s.route === 'run' && s.body['attended'] === true), 'the attended run')
    expect(sent.find((s) => s.route === 'run' && s.body['attended'])?.body).toMatchObject({ attended: true, confirm: true })
    const attendedAt = sent.findIndex((s) => s.route === 'run' && s.body['attended'] === true)
    expect(sent[attendedAt - 1]?.route).toBe('hello')
    click('Plan & deploy')
    click('Write .env only…')
    await until(() => document.querySelector('dialog')?.textContent?.includes('Write the .env') === true)
    await confirmDialog('Write .env')
    await until(() => has('the output ended without done'))
    expect(has('[abnormal]')).toBe(true)

    // production is protected: the confirm needs its name.
    const select = document.querySelector('nav select') as HTMLSelectElement
    select.value = 'production'
    select.dispatchEvent(new Event('change'))
    click('Plan & deploy')
    click('Run plan')
    await until(() => document.getElementById('q-0') !== null)
    fill()
    click('Deploy…')
    await until(() => document.querySelector('dialog') !== null)
    const name = document.getElementById('confirm-name') as HTMLInputElement
    name.value = 'production'
    name.dispatchEvent(new Event('input'))
    await confirmDialog('Deploy')
    await until(() => sent.filter((s) => s.route === 'run').length === 3)
    expect(sent.filter((s) => s.route === 'run').at(-1)?.body).toMatchObject({ target: 'production', confirmName: 'production' })
  })

  it('no plan came back: the failure is shown', async () => {
    routes['plan'] = () => json({ ok: false, failure: { code: 'timeout', message: 'the command took too long and was stopped' }, diagnostics: [] })
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => has('took too long'))
  })
})

describe('targets', () => {
  it('check connection, edit, remove, the actor', async () => {
    let list = targets
    routes['targets/save'] = (body) => {
      if (body['actor'] === 'bad actor') return json({ error: 'the actor is refused', errors: { actor: 'letters, digits and ._@+-' } }, 422)
      if (body['target']) list = { ...list, targets: list.targets.map((t) => (t.name === body['previousName'] ? body['target'] as never : t)) }
      return json({ ...list, actor: body['actor'] ?? list.actor })
    }
    routes['targets/remove'] = (body) => { list = { ...list, targets: list.targets.filter((t) => t.name !== body['name']) }; return json(list) }
    routes['targets'] = () => json(list)
    await start()
    click('Targets')
    expect(has('/home/alice/.config/basalt/deploy-targets.json')).toBe(true)
    click('Check connection')
    await until(() => has('staging answers: @basaltkit/deploy 0.5.0, protocol 1, host server-1'))
    routes['status'] = () => json({ ok: false, failure: { code: 'auth', message: 'the server refused your SSH key', hint: 'ssh-add' }, diagnostics: [] })
    click('Check connection')
    await until(() => has('refused your SSH key'))
    routes['status'] = () => json({ error: 'boom' }, 500)
    click('Check connection')
    await until(() => has('boom (HTTP 500)'))

    const actor = document.getElementById('actor') as HTMLInputElement
    actor.value = 'bad actor'
    click('Save actor')
    await until(() => has('the actor is refused'))
    actor.value = 'ops.alice'
    click('Save actor')
    await until(() => has('Saved.'))

    click('Edit')
    const ssh = document.getElementById('target-ssh') as HTMLInputElement
    expect(ssh.value).toBe('deploy@staging.example.com')
    ;(document.getElementById('target-port') as HTMLInputElement).value = '2200'
    click('Save')
    await until(() => sent.some((s) => s.route === 'targets/save' && s.body['previousName'] === 'staging'))
    expect(sent.find((s) => s.body['previousName'] === 'staging')?.body['target']).toEqual({ name: 'staging', ssh: 'deploy@staging.example.com', port: 2200, dir: '/srv/myapp' })

    click('Remove')
    await confirmDialog('Cancel')
    expect(sent.some((s) => s.route === 'targets/remove')).toBe(false)
    click('Remove')
    await confirmDialog('Remove')
    await until(() => sent.some((s) => s.route === 'targets/remove'))
    await until(() => !document.querySelector('table')?.textContent?.includes('staging'))
  })

  it('a refused targets file is shown, with no form to overwrite it silently', async () => {
    routes['targets'] = () => json({ path: '/x.json', exists: true, targets: [], error: '/x.json is writable by other users' })
    await start()
    expect(has('writable by other users')).toBe(true)
    expect(has('Add a target first.')).toBe(false)
    click('Status')
    expect(has('Add a target first.')).toBe(true)
    click('Run')
    expect(has('Add a target first.')).toBe(true)
  })
})

describe('history, rollback, quit', () => {
  it('the releases table; rollback to a picked release; a failed rollback start is shown', async () => {
    routes['rollback'] = (body) => (body['to'] ? json(reply({ runId: RUN, pid: 5100, log: '/x' })) : json({ ok: false, hello, error: { v: 1, ts: 'x', seq: 1, type: 'error', code: 'locked', message: 'another deploy is running', holder: { pid: 5100, host: 'server-1', startedAt: 'x', actor: 'bob', command: 'run', runId: RUN } }, exitCode: 3, diagnostics: [] }))
    routes['attach'] = () => new Response('')
    await start()
    await until(() => has('Current release'))
    click('History')
    const rows = [...main().querySelectorAll('tbody tr.release-row')].map((tr) => tr.textContent)
    expect(rows[0]).toMatch(/^bbbbbbb.*ok.*alice.*ui.*192\.0\.2\.10.*20261011_init/)
    expect(rows[2]).toMatch(/failed.*x\.dump.*build failed/)
    const select = document.getElementById('rollback-to') as HTMLSelectElement
    expect([...select.options].map((o) => o.value)).toEqual(['', 'a'.repeat(40)])
    click('Roll back…')
    await confirmDialog('Roll back')
    await until(() => has('another deploy is running'))
    expect(has('held by pid 5100 on server-1, bob, run (run 20261011T120000Z-0123456789ab)')).toBe(true)
    select.value = 'a'.repeat(40)
    click('Roll back…')
    await until(() => document.querySelector('dialog')?.textContent?.includes('Back to aaaaaaa.') === true)
    await confirmDialog('Roll back')
    await until(() => document.getElementById('run-title')?.textContent === `rollback ${RUN}`)
    expect(sent.filter((s) => s.route === 'rollback').at(-1)?.body).toEqual({ target: 'staging', confirm: true, confirmedTarget: targets.targets[0], to: 'a'.repeat(40) })
    await until(() => has('The stream ended.'))
    click('Refresh status')
    await until(() => has('Current release'))
  })

  it('quit asks first; declining keeps everything', async () => {
    routes['quit'] = () => json({ ok: true })
    await start()
    click('Quit')
    await confirmDialog('Cancel')
    expect(sent.some((s) => s.route === 'quit')).toBe(false)
    click('Quit')
    await confirmDialog('Quit')
    await until(() => has('has stopped'))
  })
})

describe('reply banners', () => {
  it('an exit code without an error event, nothing at all, a plain error', () => {
    expect(problem({ ok: false, exitCode: 2, diagnostics: [] })?.textContent).toMatch(/The command failed.*exit code 2/s)
    expect(problem({ ok: true, diagnostics: [] })).toBeNull()
    expect(problem(undefined)).toBeNull()
    expect(problem(undefined, new Error('plain'))?.textContent).toMatch(/plain/)
    expect(problem(undefined, 'text')?.textContent).toMatch(/text/)
    expect(problem(undefined, new ApiError(409, 'busy'))?.textContent).toMatch(/busy \(HTTP 409\)/)
  })
})

describe('commit lists', () => {
  const sha = (c: string) => c.repeat(40)
  const commit = (c: string, subject: string, over: Record<string, unknown> = {}) => ({ sha: sha(c), subject, author: 'Ana', at: '2026-10-11T10:00:00Z', ...over })
  const range = (over: Record<string, unknown> = {}) => ({ ok: true, range: { from: sha('a'), to: sha('d'), relation: 'ahead', mergeBase: sha('a'), added: [commit('d', 'Merge feature', { merge: true }), commit('e', 'Add invoices')], addedTotal: 2, removed: [], removedTotal: 0, truncated: false, ...over } })
  const card = (title: string) => [...main().querySelectorAll('.card')].find((c) => c.querySelector('h3')?.textContent === title) as HTMLElement
  const openPlan = async () => {
    await start()
    click('Plan & deploy')
    click('Run plan')
    await until(() => has('What will go out'))
    return card('What will go out')
  }

  it('plan: what goes out, newest first, merges marked, the range in the head', async () => {
    routes['plan'] = () => json(reply(plan({ commits: range() as Commits })))
    const out = await openPlan()
    expect([...out.querySelectorAll('.commit-subject')].map((s) => s.textContent)).toEqual(['Merge feature', 'Add invoices'])
    expect(out.querySelectorAll('.commit.is-merge')).toHaveLength(1)
    expect(out.querySelector('.commit-span')?.textContent).toBe('aaaaaaaddddddd')
    expect(out.textContent).toContain('2 commits')
  })

  it('plan: truncated, diverged and held say so; nothing new is said plainly', async () => {
    routes['plan'] = () => json(reply(plan({ commits: range({ relation: 'diverged', addedTotal: 60, truncated: true, removed: [commit('b', 'Only here')], removedTotal: 1, held: true }) as Commits })))
    let out = await openPlan()
    expect(out.textContent).toContain('+ 58 older commits not shown')
    expect(out.textContent).toContain('The branch was rewritten on the remote')
    expect(out.textContent).toContain('held by a rollback')
    expect(out.querySelector('.commit-group-removed')?.textContent).toContain('Only here')
    routes['plan'] = () => json(reply(plan({ commits: range({ relation: 'same', to: sha('a'), added: [], addedTotal: 0 }) as Commits })))
    out = await openPlan()
    expect(out.textContent).toContain('Nothing new')
  })

  it('plan: absent (an older deploy), unavailable, or malformed — a note, and Deploy stays enabled', async () => {
    for (const [commits, text] of [
      [undefined, 'older than the commit lists'],
      [{ ok: false, reason: 'not-fetched' }, 'could not fetch the branch'],
      [{ ok: false, reason: '<img src=x onerror=alert(1)>' }, 'no usable reason'],
      [{ ok: true, range: { added: 'nope' } }, 'could not be read'],
    ] as const) {
      routes['plan'] = () => json(reply(plan({ blocking: false, ...(commits === undefined ? {} : { commits: commits as Commits }) })))
      const out = await openPlan()
      expect(out.textContent, JSON.stringify(commits)).toContain(text)
      expect(out.querySelector('img')).toBeNull()
      expect((main().querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(false)
    }
  })

  it('the author\'s text is text: markup, escapes and bidi never become markup or reorder anything', async () => {
    const hostile = '<img src=x onerror=alert(1)>\u001b[31mred‮evil'
    routes['plan'] = () => json(reply(plan({ commits: range({ added: [commit('d', hostile, { author: '<b>Mallory</b>' })], addedTotal: 1 }) as Commits })))
    const out = await openPlan()
    expect(out.querySelector('img, b')).toBeNull()
    expect(out.querySelector('.commit-subject')?.textContent).toBe('<img src=x onerror=alert(1)>redevil')
    expect(out.querySelector('.commit-author')?.textContent).toBe('<b>Mallory</b>')
  })

  it('history: a subject per release; a row opens its commits once (cached), a release with no earlier one cannot', async () => {
    let asked = 0
    routes['status'] = () => json(reply(status({ subjects: { [sha('b')]: 'Add invoices', [sha('a')]: '<script>x</script>' } })))
    routes['commits'] = (body) => { asked++; return json(reply({ purpose: 'range', from: body['from'], to: body['to'], commits: range({ from: body['from'], to: body['to'] }) })) }
    await start()
    await until(() => has('Current release'))
    click('History')
    const rows = [...main().querySelectorAll('tr.release-row')]
    expect(rows[0]?.querySelector('.release-subject')?.textContent).toBe('Add invoices')
    expect(rows[1]?.querySelector('.release-subject')?.textContent).toBe('<script>x</script>')
    expect(main().querySelector('script')).toBeNull()
    const toggle = rows[0]?.querySelector('.disclosure-button') as HTMLButtonElement
    toggle.click()
    await until(() => main().querySelector('.release-changes:not([hidden]) .commit') !== null, 'the commits')
    expect(sent.find((s) => s.route === 'commits')?.body).toEqual({ target: 'staging', from: sha('a'), to: sha('b') })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    toggle.click()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    toggle.click()
    expect(asked).toBe(1)
    // The last release on record has nothing to compare with.
    expect((rows[2]?.querySelector('.disclosure-button') as HTMLButtonElement).disabled).toBe(true)
  })

  it('history: an older deploy on the server does not know the command — said plainly', async () => {
    routes['commits'] = () => json({ ok: false, hello, error: { v: 1, ts: 'x', seq: 1, type: 'error', code: 'usage', message: 'unknown command "commits"' }, exitCode: 1, diagnostics: [] })
    await start()
    await until(() => has('Current release'))
    click('History')
    ;(main().querySelector('tr.release-row .disclosure-button') as HTMLButtonElement).click()
    await until(() => has('older than the commit lists'))
  })

  it('rollback: the dialog lists what leaves production; the request is what it always was; a different choice is reported', async () => {
    routes['commits'] = (body) => {
      expect(body).toEqual({ target: 'staging', rollback: true })
      return json(reply({ purpose: 'rollback', from: sha('b'), to: sha('a'), commits: range({ from: sha('b'), to: sha('a'), relation: 'behind', added: [], addedTotal: 0, removed: [commit('b', 'Add invoices')], removedTotal: 1 }) }))
    }
    routes['rollback'] = () => json(reply({ runId: RUN, pid: 5100, log: '/x' }))
    routes['attach'] = () => new Response([
      { kind: 'hello', hello },
      { kind: 'event', known: true, event: { v: 1, ts: 'x', seq: 1, runId: RUN, type: 'result', command: 'rollback', data: { from: sha('b'), to: sha('c'), status: 'ok', held: sha('b') } } },
      { kind: 'state', state: 'ended', exitCode: 0 },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n')
    await start()
    await until(() => has('Current release'))
    click('History')
    click('Roll back…')
    await until(() => document.querySelector('dialog')?.textContent?.includes('Leaves production') === true, 'the preview in the dialog')
    const dialog = document.querySelector('dialog') as HTMLDialogElement
    expect(dialog.textContent).toContain('aaaaaaa now')
    expect(dialog.textContent).toContain('Add invoices')
    await confirmDialog('Roll back')
    await until(() => sent.some((s) => s.route === 'rollback'))
    expect(sent.find((s) => s.route === 'rollback')?.body).toEqual({ target: 'staging', confirm: true, confirmedTarget: targets.targets[0] })
    await until(() => has(`The deploy chose ${'c'.repeat(12)}, not ${'a'.repeat(12)}`), 'the different choice')
  })

  it('rollback: a preview that fails never blocks the rollback', async () => {
    routes['commits'] = () => json({ error: 'at most 4 ssh sessions at a time' }, 429)
    routes['rollback'] = () => json(reply({ runId: RUN, pid: 5100, log: '/x' }))
    routes['attach'] = () => new Response('')
    await start()
    await until(() => has('Current release'))
    click('History')
    click('Roll back…')
    await until(() => document.querySelector('dialog')?.textContent?.includes('the rollback still works') === true, 'the note')
    await confirmDialog('Roll back')
    await until(() => sent.some((s) => s.route === 'rollback'))
  })
})

describe('the server screen (metrics, deploy 0.12+)', () => {
  const GB = 1024 ** 3
  const metrics = {
    app: 'myapp', host: 'server-1', at: '2026-11-29T10:30:00.000Z',
    disks: [{ mount: '/', paths: ['/srv/myapp', '/var/lib/docker'], sizeBytes: 48 * GB, usedBytes: 46 * GB, availBytes: 2.3 * GB, usedPercent: 96 }],
    memory: { totalBytes: 8 * GB, availableBytes: 3 * GB, swapTotalBytes: 0, swapFreeBytes: 0 },
    load: { one: 0.5, five: 0.7, fifteen: 0.8, cpus: 4 },
    uptimeSeconds: 3 * 86_400 + 5,
    docker: {
      ok: true,
      images: { sizeBytes: 20.6e9, reclaimableBytes: 11.39e9, count: 34 },
      buildCache: { sizeBytes: 8.7e9, reclaimableBytes: 0, count: 81 },
      containers: [{ name: 'myapp-api-1', image: 'myapp:eeb498c', state: 'running', status: 'Up 5 weeks' }],
      appImages: [{ ref: 'myapp:eeb498c', sizeBytes: 1e9, created: '5 weeks ago', inUse: true }, { ref: 'myapp:0a2acf0', sizeBytes: 1e9, created: '6 weeks ago', inUse: false }],
      otherImages: { count: 17, sizeBytes: 15e9 },
    },
    thresholds: { disk: { error: { freeBytes: 3 * GB, usedPercent: 95 }, warning: { freeBytes: 8 * GB, usedPercent: 90 } } },
    findings: [{ id: 'disk', level: 'error', message: '/ (/srv/myapp) is nearly full: 96% used, 2.3 GB free of 48.0 GB', fix: 'free space first' }],
  }

  it('the disk against the deploy\'s thresholds, memory, load, Docker — and only suggestions to clean', async () => {
    routes['metrics'] = () => json(reply(metrics))
    await start()
    click('Server')
    await until(() => has('is nearly full'))
    expect(sent.filter((s) => s.route === 'metrics')).toHaveLength(1)
    expect(document.querySelector('meter')?.getAttribute('high')).toBe('95')
    expect(has('2.3 GB / 48.0 GB')).toBe(true)
    expect(has('3.0 GB available of 8.0 GB')).toBe(true)
    expect(has('(4 CPUs)')).toBe(true)
    expect(has('3 days')).toBe(true)
    expect(has('17, 14.0 GB — theirs to clean')).toBe(true)
    expect(has('myapp:0a2acf0')).toBe(true)
    // the page suggests, it never removes: the commands are text, and only for this app's idle images
    const pre = [...document.querySelectorAll('pre')].map((p) => p.textContent).join('\n')
    expect(pre).toContain('docker rmi myapp:0a2acf0')
    expect(pre).not.toContain('docker rmi myapp:eeb498c')
    expect([...document.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('docker rmi myapp:0a2acf0')
  })

  it('an older server without metrics: says which release brings it', async () => {
    routes['metrics'] = () => json(reply(undefined, { ok: false, exitCode: 1, error: { v: 1, ts: '', seq: 1, type: 'error', code: 'usage', message: 'unknown command "metrics"' } as never }))
    await start()
    click('Server')
    await until(() => has('has no metrics command'))
    expect(has('@basaltkit/deploy 0.12')).toBe(true)
  })
})

describe('the app, one click away', () => {
  it('Status opens with the app\'s links; the bar carries the domain; a successful run offers to open it', async () => {
    const links = { app: 'https://myapp.example.com/', api: 'https://myapp.example.com/api/', health: 'https://myapp.example.com/api/readyz', tenants: 'https://*.myapp.example.com/' }
    routes['status'] = () => json(reply(status({ links } as never)))
    await start()
    await until(() => has('Application'))
    const open = [...main().querySelectorAll('a')].find((a) => a.textContent?.includes('Open the app')) as HTMLAnchorElement
    expect(open.href).toBe('https://myapp.example.com/')
    expect(open.rel).toBe('noopener noreferrer')
    expect(has('myapp.example.com/api/readyz')).toBe(true)
    expect(has('*.myapp.example.com')).toBe(true)
    expect([...document.getElementById('target-bar')!.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toContain('https://myapp.example.com/')
  })

  it('a status whose links are unsafe shows no link at all', async () => {
    routes['status'] = () => json(reply(status({ links: { app: 'javascript:alert(1)', health: 'javascript:x' } } as never)))
    await start()
    await until(() => has('Current release'))
    expect(has('Application')).toBe(false)
    expect([...document.querySelectorAll('a')].some((a) => a.getAttribute('href')?.startsWith('javascript'))).toBe(false)
  })
})

describe('the run log follows its newest line', () => {
  it('at the bottom it follows; scrolled up it waits, with a way back', async () => {
    routes['attach'] = () => new Response(`${JSON.stringify({ kind: 'state', state: 'connecting' })}\n`)
    await start()
    app.watch(RUN, 'run')
    await until(() => document.querySelector('ol.log') !== null)
    const log = document.querySelector('ol.log') as HTMLOListElement
    const jump = document.querySelector('.log-jump') as HTMLButtonElement
    const view = (app as unknown as { run: { line: (level: string, text: string) => void } }).run
    // jsdom has no layout: give the log a size, and say where it is scrolled to.
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 60 * log.childElementCount + 200 })
    view.line('info', 'one')
    expect(log.scrollTop).toBe(log.scrollHeight)
    expect(jump.hidden).toBe(true)
    // The operator scrolls up to read.
    log.scrollTop = 0
    log.dispatchEvent(new Event('scroll'))
    view.line('info', 'two')
    expect(log.scrollTop).toBe(0)
    expect(jump.hidden).toBe(false)
    jump.click()
    expect(log.scrollTop).toBe(log.scrollHeight)
    expect(jump.hidden).toBe(true)
    view.line('info', 'three')
    expect(log.scrollTop).toBe(log.scrollHeight)
  })
})

describe('fleet', () => {
  const runView = (state: string, targets: Array<[string, string]>) => ({ id: 'abcdef012345', fleet: 'prod', startedAt: '2026-11-30T12:00:00Z', state, batch: 1, targets: targets.map(([name, s]) => ({ name, state: s })) })

  it('lists the fleets of the targets file; deploying one confirms, starts, then follows its state', async () => {
    routes['targets'] = () => json({ ...targets, fleets: [{ name: 'prod', targets: ['staging', 'production'], batch: 1, protected: true }] })
    let polls = 0
    routes['fleet/status'] = () => json({ runs: polls++ === 0 ? [] : [runView(polls > 2 ? 'ok' : 'running', [['staging', 'ok'], ['production', polls > 2 ? 'ok' : 'running']])] })
    routes['fleet/start'] = () => json({ run: runView('planning', [['staging', 'planning'], ['production', 'planning']]) })
    await start()
    click('Fleet')
    await until(() => has('2 servers, 1 at a time.'))
    expect(has('staging → production')).toBe(true)
    click('Deploy fleet…')
    await until(() => document.getElementById('confirm-name') !== null)
    const name = document.getElementById('confirm-name') as HTMLInputElement
    name.value = 'prod'
    name.dispatchEvent(new Event('input'))
    await confirmDialog('Deploy fleet…')
    await until(() => sent.some((s) => s.route === 'fleet/start'))
    expect(sent.find((s) => s.route === 'fleet/start')?.body).toEqual({ fleet: 'prod', confirm: true, confirmName: 'prod' })
    await until(() => has('every server deployed'), 'the fleet to finish')
  })

  it('no fleet yet: says where to add one', async () => {
    routes['fleet/status'] = () => json({ runs: [] })
    await start()
    click('Fleet')
    await until(() => has('No fleets yet'))
    expect(has('"fleets"')).toBe(true)
  })
})

describe('delivery', () => {
  const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()
  const entries = [
    { v: 1, seq: 1, at: day(20), kind: 'release', app: 'myapp', sha: 'a'.repeat(40), status: 'ok', action: 'run', lead: { commits: 3, medianSeconds: 7200 }, actor: 'alice', via: 'ui', key: 'SHA256:abc', prev: '0'.repeat(64), hash: '1'.repeat(64) },
    { v: 1, seq: 2, at: day(10), kind: 'release', app: 'myapp', sha: 'b'.repeat(40), previous: 'a'.repeat(40), status: 'rolled-back', action: 'run', actor: 'bob', override: 'hotfix for INC-1234', prev: '1'.repeat(64), hash: '2'.repeat(64) },
  ]
  const audit = { path: '/var/lib/basalt/myapp/audit.log', entries, total: 2, verified: { ok: true, lines: 2, head: '2'.repeat(64) } }

  it('DORA tiles, the chain intact, the log with keys and overrides', async () => {
    routes['audit'] = () => json(reply(audit))
    await start()
    click('Delivery')
    await until(() => has('Audit log intact'))
    expect(has('Audit log intact: 2 entries chained, head 2222222222222222.')).toBe(true)
    expect(has('Deployment frequency')).toBe(true)
    expect(has('2 runs reached production')).toBe(true)
    expect(has('1 rolled back, by the deploy or by hand')).toBe(true)
    expect(has('50%')).toBe(true)
    expect(has('SHA256:abc')).toBe(true)
    expect(has('policy overridden: hotfix for INC-1234')).toBe(true)
    click('90 days')
    expect(has('DORA — the last 90 days')).toBe(true)
    expect(sent.filter((s) => s.route === 'audit')).toHaveLength(1)
  })

  it('a broken chain is an error; an older server says which release brings it', async () => {
    routes['audit'] = () => json(reply({ ...audit, verified: { ok: false, lines: 2, brokenAt: 2, reason: 'the line does not match its own hash: it was edited' } }))
    await start()
    click('Delivery')
    await until(() => has('broken at line 2 of 2'))
    expect(document.querySelector('.banner.err')?.textContent).toContain('it was edited')

    routes['audit'] = () => json(reply(undefined, { ok: false, exitCode: 1, error: { v: 1, ts: '', seq: 1, type: 'error', code: 'usage', message: 'unknown command "audit"' } as never }))
    await app.refreshAudit()
    await until(() => has('no audit log yet (0.13.0)'))
  })
})

describe('a deploy that went on while the page was closed', () => {
  const active = { runId: RUN, pid: 5100, command: 'run', actor: 'bob', startedAt: '2026-10-11T12:00:00.000Z', alive: true }

  it('is watched again at once when the page opens', async () => {
    routes['status'] = () => json(reply(status({ activeRun: active })))
    routes['attach'] = () => new Response(`${JSON.stringify({ kind: 'state', state: 'ended', exitCode: 0 })}\n`)
    await start()
    await until(() => sent.some((s) => s.route === 'attach'), 'an attach')
    expect(sent.find((s) => s.route === 'attach')?.body).toEqual({ target: 'staging', runId: RUN, fromSeq: 0 })
    expect(app.screen).toBe('run')
  })

  it('a refusal because that run holds the lock offers to watch it', async () => {
    routes['attach'] = () => new Response(`${JSON.stringify({ kind: 'state', state: 'ended', exitCode: 0 })}\n`)
    await start()
    const locked = reply(undefined, { ok: false, exitCode: 3, error: { v: 1, ts: '', seq: 1, type: 'error', code: 'locked', message: 'another deploy is running', holder: { pid: 5100, host: 'server-1', startedAt: '2026-10-11T12:00:00.000Z', actor: 'bob', command: 'run', runId: RUN } } as never })
    main().append(problem(locked) as HTMLElement)
    click('Watch that run')
    await until(() => sent.some((s) => s.route === 'attach'), 'an attach')
    expect(sent.find((s) => s.route === 'attach')?.body).toMatchObject({ runId: RUN })
  })
})
