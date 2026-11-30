import { describe, expect, it } from 'vitest'
import { latestDump, offsiteCopy, restoreDrill, verifyDump } from '../src/backup.js'
import { DeployConfigError, validateConfig } from '../src/config.js'
import type { InfraPlan } from '../src/infra.js'
import { deployEnvFile } from '../src/notify.js'
import { drill, run } from '../src/pipeline.js'
import { auditLogFile } from '../src/audit-log.js'
import { readReleases } from '../src/state.js'
import { acmeConfig, context, DIR, FakeHost, ok } from './fake-host.js'
import { GOOD_ENV, server } from './acme-server.js'

const DB_ENV = `${GOOD_ENV}DATABASE_URL=postgresql://acme:pw@127.0.0.1:5434/acme?schema=public\n`

const infra: InfraPlan = { services: [{ service: 'postgres', container: 'acme-pg', user: 'acme', database: 'acme' }], env: [], findings: [], secrets: {} } as unknown as InfraPlan
const DUMP = `${DIR}/.basalt/backups/20261011T120000-bbbbbbb.dump`
const offsite = { endpoint: 'https://s3.example.com', bucket: 'acme-backups', prefix: 'prod/', accessKey: 'BACKUP_KEY_ID', secretKey: 'BACKUP_SECRET' }

describe('a dump reads back', () => {
  it('pg_restore --list inside the container, fed the file on stdin', async () => {
    const host = new FakeHost().put(DUMP, 'PGDMP…', 0o600)
    expect(await verifyDump(context(host, acmeConfig()), infra, new Map(), DUMP)).toBe('20261011T120000-bbbbbbb.dump reads back: 4 entries, 2 table(s) of data')
    const call = host.calls.find((c) => c.args.includes('pg_restore'))!
    expect(call.args).toEqual(['exec', '-i', 'acme-pg', 'pg_restore', '--list'])
    expect(call.options.stdinFile).toBe(DUMP)
  })

  it('a dump that does not read back stops the deploy before the migration', async () => {
    const { host } = server({ migrations: ['20261011_add'], env: DB_ENV })
    host.handlers.unshift(({ command, args }) => (command === 'pg_restore' && args.includes('--list') ? { code: 1, stdout: '', stderr: 'pg_restore: error: could not read input file: end of file\n' } : undefined))
    const ctx = context(host, acmeConfig({ backup: { beforeMigrate: true } }))
    await expect(run(ctx)).rejects.toThrow(/does not read back \(pg_restore --list: pg_restore: error: could not read input file: end of file\) — nothing was migrated/)
    expect(host.commands('pnpm').filter((c) => c.includes('migrate'))).toEqual([])
    expect((await readReleases(ctx)).at(-1)).toMatchObject({ status: 'failed' })
  })

  it('verify: false skips it', async () => {
    const { host } = server({ migrations: ['20261011_add'], env: DB_ENV })
    host.handlers.unshift(({ command }) => (command === 'pg_restore' ? { code: 1, stdout: '', stderr: 'broken' } : undefined))
    expect(await run(context(host, acmeConfig({ backup: { beforeMigrate: true, verify: false } })))).toBe(0)
  })
})

describe('a copy off the server', () => {
  it('the config names keys, an https endpoint, a bucket', () => {
    expect(() => validateConfig(acmeConfig({ backup: { offsite: { ...offsite, accessKey: 'AKIA…real' } } }))).toThrow(DeployConfigError)
    expect(() => validateConfig(acmeConfig({ backup: { offsite: { ...offsite, endpoint: 'http://s3.example.com' } } }))).toThrow(/https/)
    expect(() => validateConfig(acmeConfig({ backup: { offsite: { ...offsite, bucket: 'Bad_Bucket' } } }))).toThrow(/bucket/)
    expect(validateConfig(acmeConfig({ backup: { offsite } })).backup?.offsite).toEqual(offsite)
  })

  it('PUT <prefix><app>/<file>, the body streamed from the file, SigV4 with an unsigned payload', async () => {
    const host = new FakeHost().put(DUMP, 'PGDMP-binary', 0o600)
    const ctx = context(host, acmeConfig({ backup: { offsite } }))
    host.put(deployEnvFile(ctx), 'BACKUP_KEY_ID=AKIDEXAMPLE\nBACKUP_SECRET=wJalrXUtnFEMI\n', 0o600)
    expect(await offsiteCopy(ctx, DUMP)).toBe('copied off the server: acme-backups/prod/acme/20261011T120000-bbbbbbb.dump')
    const [put] = host.requests
    expect(put).toMatchObject({ method: 'PUT', url: 'https://s3.example.com/acme-backups/prod/acme/20261011T120000-bbbbbbb.dump', body: 'PGDMP-binary' })
    expect(put!.headers['x-amz-content-sha256']).toBe('UNSIGNED-PAYLOAD')
    expect(put!.headers['authorization']).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//)
    expect(JSON.stringify(put!.headers)).not.toContain('wJalrXUtnFEMI')
  })

  it('a refused upload stops the deploy before migrating; required: false only warns', async () => {
    const refusing = (s: ReturnType<typeof server>) => {
      s.host.respond = (r) => (r.method === 'PUT' ? { status: 403, body: '<Error><Code>AccessDenied</Code></Error>' } : { status: 200 })
    }
    const strict = server({ migrations: ['20261011_add'], env: DB_ENV })
    refusing(strict)
    const ctx = context(strict.host, acmeConfig({ backup: { beforeMigrate: true, offsite } }))
    strict.host.put(deployEnvFile(ctx), 'BACKUP_KEY_ID=a\nBACKUP_SECRET=b\n', 0o600)
    await expect(run(ctx)).rejects.toThrow(/the credentials were refused uploading prod\/acme\/.*\(AccessDenied\)/)

    const lax = server({ migrations: ['20261011_add'], env: DB_ENV })
    refusing(lax)
    const laxCtx = context(lax.host, acmeConfig({ backup: { beforeMigrate: true, offsite: { ...offsite, required: false } } }))
    lax.host.put(deployEnvFile(laxCtx), 'BACKUP_KEY_ID=a\nBACKUP_SECRET=b\n', 0o600)
    expect(await run(laxCtx)).toBe(0)
    expect(lax.host.transcript).toContain('offsite.required: false — going on')
  })

  it('missing keys are said by name', async () => {
    const host = new FakeHost().put(DUMP, 'x', 0o600)
    await expect(offsiteCopy(context(host, acmeConfig({ backup: { offsite } })), DUMP)).rejects.toThrow('backup.offsite: BACKUP_KEY_ID is not set')
  })
})

describe('restore drill', () => {
  function drillHost(options: { restore?: number; tables?: string } = {}) {
    const host = new FakeHost().put(DUMP, 'PGDMP', 0o600)
    host.on(({ command, args }) => {
      if (command !== 'docker') return undefined
      if (args.includes('pg_restore')) return options.restore ? { code: options.restore, stdout: '', stderr: 'pg_restore: error: relation exists\n' } : ok()
      if (args.includes('psql')) return ok(`${options.tables ?? '12'}\n`)
      return ok()
    })
    return host
  }

  it('creates a scratch database, restores into it, counts, drops it — never touching the real one', async () => {
    const host = drillHost()
    const outcome = await restoreDrill(context(host, acmeConfig()), infra, new Map(), DUMP)
    expect(outcome).toMatchObject({ database: 'acme_drill_20261011t120000', tables: 12 })
    const docker = host.calls.filter((c) => c.command === 'docker').map((c) => c.args.join(' '))
    expect(docker).toEqual([
      'exec acme-pg createdb -U acme acme_drill_20261011t120000',
      'exec -i acme-pg pg_restore --no-owner --no-acl --exit-on-error -U acme -d acme_drill_20261011t120000',
      "exec acme-pg psql -U acme -d acme_drill_20261011t120000 -Atc select count(*) from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema')",
      'exec acme-pg dropdb -U acme --if-exists acme_drill_20261011t120000',
    ])
    expect(docker.some((c) => / -d acme( |$)/.test(c))).toBe(false)
  })

  it('a dump that does not restore fails the drill, and the scratch database is still dropped', async () => {
    const host = drillHost({ restore: 1 })
    await expect(restoreDrill(context(host, acmeConfig()), infra, new Map(), DUMP)).rejects.toThrow(/did not restore: pg_restore: error: relation exists/)
    expect(host.commands('docker').at(-1)).toContain('dropdb')
  })

  it('the command: the newest dump, under the lock, recorded in the audit log', async () => {
    const { host } = server({ env: DB_ENV })
    host.put(`${DIR}/.basalt/backups/20261001T000000-aaaaaaa.dump`, 'old', 0o600)
    host.put(DUMP, 'new', 0o600)
    host.handlers.unshift(({ command }) => (['createdb', 'dropdb', 'pg_restore'].includes(command) ? ok() : command === 'psql' ? ok('7\n') : undefined))
    const ctx = context(host, acmeConfig())
    expect(await latestDump(ctx)).toBe(DUMP)
    expect(await drill(ctx, undefined, { actor: 'alice' })).toBe(0)
    expect(host.transcript).toContain(`${DUMP} restores: 7 table(s)`)
    const entry = JSON.parse((host.file(auditLogFile(ctx)) ?? '').trim().split('\n').at(-1) ?? '{}')
    expect(entry).toMatchObject({ kind: 'drill', status: 'ok', actor: 'alice', note: expect.stringContaining('7 tables restored') })
    await expect(drill(ctx, '/etc/passwd')).rejects.toThrow(/--dump must be a .dump in/)
  })
})
