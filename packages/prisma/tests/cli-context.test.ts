import { describe, expect, it } from 'vitest'
import { createApp, ensureMetadata, runWithContext, tryCtx, definePlugin } from '@basaltkit/core'
import { commandsPlugin, defineCommand, memoryIo, runCli } from '@basaltkit/cli'
import { db, prismaPlugin, tenantClient } from '../src/index.js'

/**
 * BK-U01 · Outside a request there was no `ctx().db`: in `basalt tenant:create`
 * every store built over `tenantClient()` (auth, permissions, audit) failed with
 * DB_UNAVAILABLE, and the audit entry of the creation was lost.
 */
describe('commands run with the central client in ctx().db', () => {
  const central = { users: { name: 'central' } }

  const app = (seen: unknown[]) =>
    createApp({
      plugins: [
        prismaPlugin({ client: central }),
        commandsPlugin([
          defineCommand({
            name: 'who',
            description: 'reads the context client',
            handle: () => {
              seen.push(db<typeof central>().users.name)
              seen.push(tenantClient<typeof central>().users.name)
            },
          }),
        ]),
      ],
    })

  it('db() and tenantClient() resolve to the central client', async () => {
    const seen: unknown[] = []
    expect(await runCli({ app: app(seen), argv: ['who'], io: memoryIo() })).toBe(0)
    expect(seen).toEqual(['central', 'central'])
  })

  it('an enclosing context keeps its own client', async () => {
    const seen: unknown[] = []
    const other = { users: { name: 'outer' } }
    await runWithContext({ db: other }, () => runCli({ app: app(seen), argv: ['who'], io: memoryIo() }))
    expect(seen).toEqual(['outer', 'outer'])
  })

  it('other plugins can enrich the command context too', async () => {
    const seen: unknown[] = []
    const enrich = definePlugin({
      name: 'test:cli-enricher',
      register({ container }) {
        ensureMetadata(container).add('cli:enrichers', (context: Record<string, unknown>) => {
          context['marker'] = 'set'
        })
      },
    })
    const cli = createApp({
      plugins: [enrich, commandsPlugin([defineCommand({ name: 'mark', description: 'x', handle: () => void seen.push(tryCtx()?.['marker']) })])],
    })
    await runCli({ app: cli, argv: ['mark'], io: memoryIo() })
    expect(seen).toEqual(['set'])
  })
})
