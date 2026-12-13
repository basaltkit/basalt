import { afterEach, describe, expect, it } from 'vitest'
import { fastifyPlugin, route } from '@basaltkit/fastify'
import { GLOBAL_SCOPE, MemoryAccessStore, permissionsPlugin } from '@basaltkit/permissions'
import { createTestApp, type TestApp } from '@basaltkit/testing'
import { z } from 'zod'
import { READ_ONLY_MODE, readOnlyModePlugin } from '../src/plugins/read-only-mode.plugin.js'

const routes = [
  route({ method: 'GET', url: '/notes', meta: { can: 'notes:read' }, async handler() { return [] } }),
  route({
    method: 'POST',
    url: '/notes',
    body: z.object({ text: z.string().min(1) }),
    meta: { can: 'notes:write' },
    async handler({ body, reply }) { return reply.code(201).send(body) },
  }),
]

describe('read-only mode plugin', () => {
  let app: TestApp
  afterEach(async () => { await app.shutdown() })

  async function boot() {
    const store = new MemoryAccessStore()
    await store.grantToRole('editor', ['notes:*'], GLOBAL_SCOPE)
    await store.assignRole('u1', 'editor', GLOBAL_SCOPE)
    app = await createTestApp({
      plugins: [readOnlyModePlugin(), permissionsPlugin({ store }), fastifyPlugin({ routes })],
    })
    return app.actingAs({ id: 'u1' }) // impersonation fills ctx().user; guards still run
  }

  it('lets writes through while off, refuses them with 503 while on', async () => {
    const t = await boot()
    expect((await t.post('/notes', { text: 'hi' })).statusCode).toBe(201)

    t.container.get(READ_ONLY_MODE).set(true)
    const refused = await t.post('/notes', { text: 'hi' })
    expect(refused.statusCode).toBe(503)
    expect(refused.json().error.code).toBe('READ_ONLY_MODE')
    expect((await t.get('/notes')).statusCode).toBe(200)
  })

  it('still enforces validation and permissions', async () => {
    const t = await boot()
    expect((await t.post('/notes', { text: '' })).statusCode).toBe(400)
    expect((await t.get('/notes', { user: { id: 'stranger' } })).statusCode).toBe(403)
  })
})
