import { describe, expect, it } from 'vitest'
import { isPrismaConfigPath, validateConfig } from '../src/config.js'
import { run } from '../src/pipeline.js'
import { acmeConfig, context } from './fake-host.js'
import { GOOD_ENV, server } from './acme-server.js'

/**
 * BK-U03 · With two planes, `prisma:sync` leaves the root prisma.config.ts for
 * `prisma generate` only — and `migrate: { central: true }` ran `prisma
 * migrate deploy` with that root config, so it migrated nothing.
 */
describe('migrate.central { config }', () => {
  it('runs prisma migrate deploy with the central plane config', async () => {
    const { host } = server({ env: GOOD_ENV })
    const ctx = context(host, acmeConfig({ migrate: { central: { config: 'prisma/prisma.config.ts' }, tenants: true } }))
    expect(await run(ctx)).toBe(0)
    expect(host.commands('pnpm')).toContain('pnpm exec prisma migrate deploy --config prisma/prisma.config.ts')
    expect(host.commands('pnpm')).not.toContain('pnpm exec prisma migrate deploy')
  })

  it('refuses a config outside the checkout or that is not a file name', () => {
    for (const config of ['/etc/prisma.config.ts', '../x/prisma.config.ts', 'prisma/x;rm.ts', 'prisma/schema.prisma', '']) {
      expect(isPrismaConfigPath(config)).toBe(false)
      expect(() => validateConfig(acmeConfig({ migrate: { central: { config } } }))).toThrow(/migrate\.central\.config/)
    }
    expect(isPrismaConfigPath('prisma/central/prisma.config.ts')).toBe(true)
  })
})
