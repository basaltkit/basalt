import { describe, expect, it } from 'vitest'
import { compose, validateConfig, type DeployConfig } from '../src/config.js'
import { allValues, describeEnv, envModeFindings, planEnv, privilegedFindings, readEnv, writeEnv } from '../src/env-step.js'
import { acmeConfig, context, DIR, FakeHost } from './fake-host.js'

/**
 * BK-U25: `env.privileged` keeps keys out of the app's `.env`. The deploy reads
 * both files and joins them in memory; the app is only ever given the `.env`.
 */

const ENV = `${DIR}/.env`
const STATE = '/var/lib/basalt/acme'
const PRIVILEGED = `${STATE}/privileged.env`
const OWNER = 'postgres://acme:owner-secret@127.0.0.1:5433/acme'

const config = (privileged: NonNullable<DeployConfig['env']['privileged']> = { keys: ['DATABASE_OWNER_URL'] }): DeployConfig => {
  const base = acmeConfig()
  return { ...base, env: { ...base.env, ask: {}, privileged } }
}

const installed = (host: FakeHost, cfg = config()) => ({ ...context(host, cfg), stateDir: STATE })

describe('env.privileged (BK-U25)', () => {
  it('writes a privileged value to its own file, 0600, never to the app\'s .env', async () => {
    const host = new FakeHost().put(ENV, 'NODE_ENV=production\n')
    const ctx = installed(host)
    const plan = planEnv(ctx, await readEnv(ctx), 3002, [{ kind: 'set', key: 'DATABASE_OWNER_URL', value: OWNER, reason: 'the database' }])
    await writeEnv(ctx, plan)

    expect(host.file(ENV)).not.toContain('DATABASE_OWNER_URL')
    expect(host.file(PRIVILEGED)).toContain(`\nDATABASE_OWNER_URL=${OWNER}\n`)
    expect(host.mode(PRIVILEGED)).toBe(0o600)
    // The deploy itself still sees it.
    expect(plan.values.get('DATABASE_OWNER_URL')).toBe(OWNER)
    expect(allValues(await readEnv(ctx)).get('DATABASE_OWNER_URL')).toBe(OWNER)
  })

  it('moves a privileged key out of the .env, with a backup of both files, and says so without the value', async () => {
    const host = new FakeHost()
      .put(ENV, `NODE_ENV=production\nDATABASE_OWNER_URL=${OWNER}\nAPP_SECRET=${'a'.repeat(64)}\n`)
      .put(PRIVILEGED, '# owner\n')
    const ctx = installed(host)
    const document = await readEnv(ctx)
    expect(privilegedFindings(ctx, document)).toEqual([expect.objectContaining({ id: 'C13', level: 'warning' })])

    const plan = planEnv(ctx, document, 3002, [])
    expect(plan.moves).toEqual(['DATABASE_OWNER_URL'])
    for (const line of describeEnv(plan)) host.out.info(line)
    await writeEnv(ctx, plan)

    expect(host.file(ENV)).not.toContain('DATABASE_OWNER_URL')
    expect(host.file(ENV)).toContain('APP_SECRET=')
    expect(host.file(PRIVILEGED)).toMatch(new RegExp(`^# owner\\n[\\s\\S]*\\nDATABASE_OWNER_URL=${OWNER.replace(/[.?*+]/g, '\\$&')}\\n$`))
    expect(host.file(`${ENV}.bak-20261011T120000`)).toContain('DATABASE_OWNER_URL')
    expect(host.file(`${PRIVILEGED}.bak-20261011T120000`)).toBe('# owner\n')
    expect(host.transcript).toContain('move DATABASE_OWNER_URL out of the app\'s .env')
    expect(host.transcript).not.toContain('owner-secret')

    // Done once: the next plan has nothing to move or change.
    const again = planEnv(ctx, await readEnv(ctx), 3002, [])
    expect(again.moves).toEqual([])
    expect(again.changes).toEqual([])
    expect(privilegedFindings(ctx, await readEnv(ctx))).toEqual([])
  })

  it('keeps the privileged file\'s value when the .env holds an older one, and still removes it from the .env', async () => {
    const host = new FakeHost()
      .put(ENV, 'DATABASE_OWNER_URL=postgres://old\n')
      .put(PRIVILEGED, `DATABASE_OWNER_URL=${OWNER}\n`)
    const ctx = installed(host)
    const plan = planEnv(ctx, await readEnv(ctx), 3002, [])
    expect(plan.values.get('DATABASE_OWNER_URL')).toBe(OWNER)
    await writeEnv(ctx, plan)
    expect(host.file(ENV)).not.toContain('DATABASE_OWNER_URL')
    expect(host.file(PRIVILEGED)).toBe(`DATABASE_OWNER_URL=${OWNER}\n`)
  })

  it('refuses a privileged file inside the checkout: before install, the default one would be', async () => {
    const host = new FakeHost().put(ENV, '')
    const before = context(host, config())
    expect(privilegedFindings(before, await readEnv(before))).toEqual([expect.objectContaining({ id: 'C13', level: 'error', message: expect.stringContaining(`${DIR}/.basalt/privileged.env`) })])

    const named = context(host, config({ keys: ['DATABASE_OWNER_URL'], file: `${DIR}/secrets/owner.env` }))
    expect(privilegedFindings(named, await readEnv(named))[0]).toMatchObject({ level: 'error', fix: 'set env.privileged.file outside the checkout' })

    const outside = context(host, config({ keys: ['DATABASE_OWNER_URL'], file: '/etc/acme-deploy/owner.env' }))
    expect(privilegedFindings(outside, await readEnv(outside))).toEqual([])
  })

  it('warns when the privileged file is readable by other users', async () => {
    const host = new FakeHost().put(ENV, '', 0o600).put(PRIVILEGED, `DATABASE_OWNER_URL=${OWNER}\n`, 0o644)
    const ctx = installed(host)
    expect(await envModeFindings(ctx)).toEqual([expect.objectContaining({ id: 'env-mode', message: expect.stringContaining(PRIVILEGED) })])
  })

  it('validates the keys and the file', () => {
    expect(() => validateConfig(config({ keys: [] }))).toThrow(/at least one key/)
    expect(() => validateConfig(config({ keys: ['NOT-A-KEY'] }))).toThrow(/not a valid variable name/)
    expect(() => validateConfig(config({ keys: ['A', 'A'] }))).toThrow(/names a key twice/)
    expect(() => validateConfig(config({ keys: ['A'], file: 'relative/owner.env' }))).toThrow(/absolute file path/)
    const forbidden = config({ keys: ['PAYCO_FAKE'] })
    expect(() => validateConfig(forbidden)).toThrow(/both forbidden and privileged/)
    const composed: DeployConfig = { ...config(), proxy: { kind: 'none' }, runtime: compose({ file: 'compose.yml', images: [], upstream: { service: 'api', port: 3000 }, passEnv: ['DATABASE_OWNER_URL'] }) }
    expect(() => validateConfig(composed)).toThrow(/compose\(\{ passEnv \}\) would hand it/)
  })
})
