import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { auditCommand, auditLogFile, GENESIS, sshKeyFingerprint, toCsv, verifyAudit } from '../src/audit-log.js'
import { rollback, run } from '../src/pipeline.js'
import { readReleases } from '../src/state.js'
import type { AuditEntry } from '../src/protocol.js'
import type { Output } from '../src/host.js'
import { acmeConfig, context, FakeHost } from './fake-host.js'
import { server } from './acme-server.js'

const NEW = 'b'.repeat(40)
const OLD = 'a'.repeat(40)
// An ed25519 public key blob, and the fingerprint `ssh-keygen -lf` prints for it.
const BLOB = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
const FINGERPRINT = `SHA256:${createHash('sha256').update(Buffer.from(BLOB, 'base64')).digest('base64').replace(/=+$/, '')}`

function deploying() {
  const { host } = server()
  const ctx = context(host, acmeConfig({ backup: { beforeMigrate: false } }))
  const log = () => host.file(auditLogFile(ctx)) ?? ''
  return { host, ctx, log }
}

describe('who, authenticated', () => {
  it('the key from $SSH_USER_AUTH (ExposeAuthInfo), as ssh-keygen prints it', async () => {
    const host = new FakeHost()
    expect(await sshKeyFingerprint(host)).toBeUndefined()
    host.env['SSH_USER_AUTH'] = '/tmp/sshauth.abc'
    host.put('/tmp/sshauth.abc', `publickey ssh-ed25519 ${BLOB}\n`)
    expect(await sshKeyFingerprint(host)).toBe(FINGERPRINT)
    host.put('/tmp/sshauth.abc', 'password\n')
    expect(await sshKeyFingerprint(host)).toBeUndefined()
    host.env['SSH_USER_AUTH'] = 'relative/path'
    expect(await sshKeyFingerprint(host)).toBeUndefined()
  })

  it('is recorded with the release, beside the declared actor', async () => {
    const { host, ctx } = deploying()
    host.env['SSH_USER_AUTH'] = '/tmp/sshauth.abc'
    host.put('/tmp/sshauth.abc', `publickey ssh-ed25519 ${BLOB}\n`)
    expect(await run(ctx, { actor: 'alice' })).toBe(0)
    expect((await readReleases(ctx)).at(-1)).toMatchObject({ actor: 'alice', key: FINGERPRINT })
  })
})

describe('the chained log', () => {
  it('a run, a rollback and its hold: three entries, each chained to the one before', async () => {
    const { ctx, log } = deploying()
    expect(await run(ctx, { actor: 'alice' })).toBe(0)
    expect(await rollback(ctx, undefined, { actor: 'bob' })).toBe(0)
    const lines = log().trimEnd().split('\n')
    const entries = lines.map((l) => JSON.parse(l) as AuditEntry)
    expect(entries.map((e) => [e.seq, e.kind, e.sha.slice(0, 1), e.status, e.actor])).toEqual([
      [1, 'release', 'b', 'ok', 'alice'],
      [2, 'release', 'a', 'ok', 'bob'],
      [3, 'hold', 'b', undefined, 'bob'],
    ])
    expect(entries[0]!.prev).toBe(GENESIS)
    expect(entries[1]!.prev).toBe(entries[0]!.hash)
    expect(entries[0]!.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(host_mode(ctx)).toBe(0o600)
    expect(verifyAudit(log()).verified).toEqual({ ok: true, lines: 3, head: entries[2]!.hash })
  })

  it('an edit to the last line shows too: each line carries its own hash', async () => {
    const { ctx, log } = deploying()
    await run(ctx, { actor: 'alice' })
    expect(verifyAudit(log().replace('alice', 'mallory')).verified).toMatchObject({ ok: false, brokenAt: 1, reason: 'the line does not match its own hash: it was edited' })
  })

  it('an edited, removed or reordered line breaks the chain where it happened', async () => {
    const { ctx, log } = deploying()
    await run(ctx)
    await rollback(ctx)
    const lines = log().trimEnd().split('\n')
    const edited = [lines[0], lines[1]!.replace('"status":"ok"', '"status":"failed"'), lines[2]].join('\n')
    expect(verifyAudit(edited).verified).toMatchObject({ ok: false, brokenAt: 2 })
    expect(verifyAudit([lines[0], lines[2]].join('\n')).verified).toMatchObject({ ok: false, brokenAt: 2 })
    expect(verifyAudit([lines[1], lines[0], lines[2]].join('\n')).verified).toMatchObject({ ok: false, brokenAt: 1 })
    expect(verifyAudit(`${lines[0]}\nnot json\n`).verified).toMatchObject({ ok: false, brokenAt: 2, reason: 'not JSON' })
    // The same values, re-serialised with other spacing: not ours.
    const respaced = JSON.stringify(JSON.parse(lines[0]!), null, 1).replace(/\n/g, '')
    expect(verifyAudit(respaced).verified).toMatchObject({ ok: false, brokenAt: 1 })
  })

  let host_mode: (ctx: ReturnType<typeof context>) => number | undefined
  host_mode = (ctx) => (ctx.host as FakeHost).mode(auditLogFile(ctx))
})

describe('basalt-deploy audit', () => {
  it('lists, verifies, and says when the chain is broken', async () => {
    const { host, ctx } = deploying()
    await run(ctx, { actor: 'alice', override: 'hotfix for INC-1234' })
    const results: unknown[] = []
    ;(host.out as Output).result = ((command: string, data: unknown) => { if (command === 'audit') results.push(data) }) as never
    expect(await auditCommand(ctx, { verify: false, write: () => {} })).toBe(0)
    expect(host.transcript).toContain(`1 2026-10-11T12:00:00.000Z release ${NEW.slice(0, 7)} ok by alice (batch) — overridden: hotfix for INC-1234`)
    expect(host.transcript).toContain('audit log intact: 1 entries chained')
    expect(results[0]).toMatchObject({ total: 1, verified: { ok: true, lines: 1 } })

    host.put(auditLogFile(ctx), host.file(auditLogFile(ctx))!.replace('alice', 'mallory'), 0o600)
    expect(await auditCommand(ctx, { verify: true, write: () => {} })).toBe(1)
    expect(host.transcript).toContain('audit log broken at line 1 of 1: the line does not match its own hash: it was edited')
  })

  it('--format=csv exports every entry to stdout, formulas neutralised; --since filters', async () => {
    const { ctx } = deploying()
    await run(ctx, { actor: 'alice' })
    await rollback(ctx, undefined, { actor: 'bob' })
    let out = ''
    await auditCommand(ctx, { verify: false, format: 'csv', write: (t) => { out += t } })
    const rows = out.trimEnd().split('\n')
    expect(rows[0]).toBe('seq,at,kind,app,sha,previous,status,actor,user,via,client,key,override,note')
    expect(rows).toHaveLength(4)
    expect(rows[2]).toContain(`release,acme,${OLD},${NEW},ok,bob`)

    let none = ''
    await auditCommand(ctx, { verify: false, format: 'json', since: '2030-01-01', write: (t) => { none += t } })
    expect(none).toBe('')
    await expect(auditCommand(ctx, { verify: false, since: 'yesterday-ish', write: () => {} })).rejects.toThrow(/not a date/)
  })

  it('no log yet is not an error', async () => {
    const { host, ctx } = deploying()
    expect(await auditCommand(ctx, { verify: true, write: () => {} })).toBe(0)
    expect(host.transcript).toContain('no audit log yet')
  })

  it('CSV cells that a spreadsheet would run are quoted as text', () => {
    const entry = { v: 1, seq: 1, at: 'x', kind: 'release', app: 'acme', sha: 's', actor: '=HYPERLINK("http://x")', note: 'a, "b"', prev: GENESIS } as AuditEntry
    expect(toCsv([entry]).split('\n')[1]).toBe(`1,x,release,acme,s,,,"'=HYPERLINK(""http://x"")",,,,,,"a, ""b"""`)
  })
})
