import { describe, expect, it } from 'vitest'
import { listRequests } from '../src/approval.js'
import { auditLogFile } from '../src/audit-log.js'
import { DeployConfigError, validateConfig } from '../src/config.js'
import { approvalsCommand, approveCommand, plan, requestCommand, run } from '../src/pipeline.js'
import type { PolicyConfig } from '../src/policy.js'
import { readReleases } from '../src/state.js'
import { acmeConfig, context } from './fake-host.js'
import { server } from './acme-server.js'

const NEW = 'b'.repeat(40)
const KEY_ALICE = `SHA256:${'A'.repeat(43)}`
const KEY_BOB = `SHA256:${'B'.repeat(43)}`

function deploying(policy: PolicyConfig = { approval: {} }) {
  const { host } = server()
  const ctx = context(host, acmeConfig({ backup: { beforeMigrate: false }, policy }))
  /** Act as someone over SSH: the declared actor, and (ExposeAuthInfo) the key. */
  const as = (actor: string, key?: string) => {
    host.env['BASALT_DEPLOY_ACTOR'] = actor
    if (key) {
      host.env['SSH_USER_AUTH'] = '/tmp/sshauth'
      host.put('/tmp/sshauth', `publickey ssh-ed25519 ${key === KEY_ALICE ? 'AAAAC3NzaC1lZDI1NTE5AAAAIA' : 'AAAAC3NzaC1lZDI1NTE5AAAAIB'}\n`)
    } else delete host.env['SSH_USER_AUTH']
  }
  return { host, ctx, as }
}

const lastId = async (ctx: ReturnType<typeof context>) => (await listRequests(ctx)).at(-1)!.id

describe('the config', () => {
  it('approvers are names or key fingerprints; hours in range', () => {
    expect(() => validateConfig(acmeConfig({ policy: { approval: { approvers: ['alice', KEY_BOB] } } }))).not.toThrow()
    expect(() => validateConfig(acmeConfig({ policy: { approval: { approvers: ['not a name!'] } } }))).toThrow(DeployConfigError)
    expect(() => validateConfig(acmeConfig({ policy: { approval: { expiresHours: 0 } } }))).toThrow(/expiresHours/)
  })
})

describe('two people', () => {
  it('no request: run is refused before the merge; --override does not help', async () => {
    const { host, ctx } = deploying()
    await expect(run(ctx, { override: 'urgent fix, sorry everyone' })).rejects.toMatchObject({ findings: [expect.objectContaining({ id: 'policy.approval', fix: 'basalt-deploy request, then someone else approves it' })] })
    expect(host.commands('git').filter((c) => c.includes('merge'))).toEqual([])
  })

  it('request pins the tip; the requester cannot approve; someone else can; run deploys it once', async () => {
    const { host, ctx, as } = deploying()
    as('alice')
    expect(await requestCommand(ctx, 'release 2026.11', { actor: 'alice' })).toBe(0)
    const id = await lastId(ctx)
    expect((await listRequests(ctx))[0]).toMatchObject({ sha: NEW, state: 'pending', requestedBy: { actor: 'alice' }, note: 'release 2026.11' })
    expect(host.transcript).toContain('the approval tells people apart by their declared name only')

    await expect(run(ctx, { actor: 'alice' })).rejects.toMatchObject({ findings: [expect.objectContaining({ message: expect.stringContaining(`waits for approval: request ${id} by alice`) })] })
    await expect(approveCommand(ctx, id, { actor: 'alice' })).rejects.toThrow(/someone else approves it/)
    expect(await approveCommand(ctx, id, { actor: 'bob' })).toBe(0)

    expect(await run(ctx, { actor: 'alice' })).toBe(0)
    expect((await readReleases(ctx)).at(-1)).toMatchObject({ status: 'ok', approval: `${id} by alice, approved by bob` })
    expect((await listRequests(ctx))[0]!.state).toBe('used')
    const kinds = (host.file(auditLogFile(ctx)) ?? '').trim().split('\n').map((l) => JSON.parse(l).kind)
    expect(kinds).toEqual(['request', 'approve', 'release'])
  })

  it('an approval is for that commit only, and expires', async () => {
    const { host, ctx } = deploying({ approval: { expiresHours: 1 } })
    await requestCommand(ctx, undefined, { actor: 'alice' })
    const id = await lastId(ctx)
    await approveCommand(ctx, id, { actor: 'bob' })
    host.clock += 2 * 3_600_000
    await expect(run(ctx, { actor: 'alice' })).rejects.toMatchObject({ findings: [expect.objectContaining({ id: 'policy.approval' })] })
    await expect(approveCommand(ctx, id, { actor: 'carol' })).rejects.toThrow(/is expired/)
  })

  it('with key fingerprints in approvers: the approver must hold one of them, a declared name is not enough', async () => {
    const { ctx, as } = deploying({ approval: { approvers: [KEY_BOB] } })
    as('alice', KEY_ALICE)
    await requestCommand(ctx, undefined, { actor: 'alice' })
    const id = await lastId(ctx)
    as('bob')
    await expect(approveCommand(ctx, id, { actor: 'bob' })).rejects.toThrow(/is not among policy.approval.approvers/)
  })

  it('the same key under another name is still the same person', async () => {
    const { ctx, as } = deploying()
    as('alice', KEY_ALICE)
    await requestCommand(ctx, undefined, { actor: 'alice' })
    const id = await lastId(ctx)
    as('mallory', KEY_ALICE)
    await expect(approveCommand(ctx, id, { actor: 'mallory' })).rejects.toThrow(/someone else approves it/)
  })

  it('approvals lists; plan says what a run would need', async () => {
    const { host, ctx } = deploying()
    await requestCommand(ctx, 'hotfix', { actor: 'alice' })
    expect(await approvalsCommand(ctx)).toBe(0)
    expect(host.transcript).toMatch(/[0-9a-f]{12} pending  bbbbbbb by alice — hotfix/)
    const results: unknown[] = []
    ;(host.out as { result?: unknown }).result = (command: string, data: unknown) => { if (command === 'plan') results.push(data) }
    await plan(ctx)
    expect(results[0]).toMatchObject({ approval: { required: true, sha: NEW, request: { state: 'pending' } } })
  })

  it('request without the policy is refused', async () => {
    const { host } = server()
    await expect(requestCommand(context(host, acmeConfig({ backup: { beforeMigrate: false } })), undefined)).rejects.toThrow(/no policy.approval/)
  })
})
