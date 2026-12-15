import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serve } from '@hono/node-server'
import { createApp, type BasaltPlugin } from '@basaltkit/core'
import { API_KEYS, apiKeysPlugin } from '@basaltkit/auth'
import { FASTIFY, fastifyPlugin } from '@basaltkit/fastify'
import { EXPRESS, expressPlugin } from '@basaltkit/express'
import { HONO, honoPlugin } from '@basaltkit/hono'
import { MemoryScimDirectory, SCIM_SCHEMAS, scimPlugin, scimRoutes } from '../src/index.js'

/**
 * Adapter parity: an identity provider's provisioning conversation (the
 * requests Entra ID makes, in its order and with its quirks) gets the same
 * answers on Fastify, Express and Hono.
 */
type Live = { base: string; keys: { full: string; narrow: string }; events: string[]; close: () => Promise<void> }

async function boot(kind: 'fastify' | 'express' | 'hono', options: Parameters<typeof scimRoutes>[0] = {}): Promise<Live> {
  const events: string[] = []
  const routes = scimRoutes(options)
  const adapter: BasaltPlugin =
    kind === 'fastify' ? fastifyPlugin({ routes }) : kind === 'express' ? expressPlugin({ routes }) : honoPlugin({ routes })
  const app = createApp({ plugins: [apiKeysPlugin(), scimPlugin({ directory: new MemoryScimDirectory(), maxResults: 2 }), adapter] })
  for (const hook of ['scim:user_created', 'scim:user_updated', 'scim:user_deleted', 'scim:group_updated'] as const) {
    app.hooks.on(hook, (payload) => {
      events.push(hook === 'scim:user_updated' ? `${hook}:${(payload as { deactivated: boolean }).deactivated ? 'deactivated' : 'changed'}` : hook)
    })
  }
  await app.boot()
  const apiKeys = app.container.get(API_KEYS)
  const full = (await apiKeys.issue({ name: 'Entra ID', scopes: ['scim:provision'], serviceId: 'entra' })).key
  const narrow = (await apiKeys.issue({ name: 'reports', scopes: ['reports:read'], serviceId: 'bi' })).key
  let port = 0
  let close: () => Promise<void>
  if (kind === 'fastify') {
    const server = app.container.get(FASTIFY)
    await server.listen({ port: 0, host: '127.0.0.1' })
    const address = server.server.address()
    port = typeof address === 'object' && address ? address.port : 0
    close = () => app.shutdown()
  } else if (kind === 'express') {
    const server = app.container.get(EXPRESS).listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const address = server.address()
    port = typeof address === 'object' && address ? address.port : 0
    close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  } else {
    const server = await new Promise<{ close: (cb: () => void) => void }>((resolve) => {
      const instance = serve({ fetch: app.container.get(HONO).fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
        port = info.port
        resolve(instance as unknown as { close: (cb: () => void) => void })
      })
    })
    close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return { base: `http://127.0.0.1:${port}/scim/v2`, keys: { full, narrow }, events, close: close! }
}

for (const kind of ['fastify', 'express', 'hono'] as const) {
  describe(`scimRoutes on ${kind}`, () => {
    let live: Live
    beforeAll(async () => {
      live = await boot(kind)
    })
    afterAll(async () => {
      await live.close()
    })

    const call = async (method: string, path: string, body?: unknown, key: string | null = live.keys.full) => {
      const headers: Record<string, string> = {}
      if (key) headers['authorization'] = `Bearer ${key}`
      if (body !== undefined) headers['content-type'] = 'application/scim+json'
      const response = await fetch(live.base + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
      const text = await response.text()
      return { status: response.status, type: response.headers.get('content-type') ?? '', location: response.headers.get('location'), json: text ? JSON.parse(text) : undefined }
    }

    it('answers 401 without a key and 403 without the scim:provision scope', async () => {
      const anonymous = await fetch(`${live.base}/Users`)
      expect(anonymous.status).toBe(401)
      expect(anonymous.headers.get('www-authenticate')).toBe('Bearer')
      expect(((await anonymous.json()) as { error: { code: string } }).error.code).toBe('AUTH_APIKEY_REQUIRED')
      // A key that does not verify says so, on this route only (no global rejectInvalid).
      const dead = await fetch(`${live.base}/Users`, { headers: { authorization: 'Bearer mk_dead_0000000000000000000000000000' } })
      expect(dead.status).toBe(401)
      expect(dead.headers.get('www-authenticate')).toContain('invalid_token')
      expect(((await dead.json()) as { error: { code: string } }).error.code).toBe('AUTH_APIKEY_INVALID')
      expect((await call('GET', '/Users', undefined, live.keys.narrow)).status).toBe(403)
    })

    it('builds meta.location from the configured baseUrl (behind a proxy that adds /api)', async () => {
      const proxied = await boot(kind, { baseUrl: 'https://api.example.com/api/scim/v2/' })
      try {
        const res = await fetch(`${proxied.base}/Users`, {
          method: 'POST',
          headers: { authorization: `Bearer ${proxied.keys.full}`, 'content-type': 'application/scim+json' },
          body: JSON.stringify({ schemas: [SCIM_SCHEMAS.user], userName: 'rui@firm.ao' }),
        })
        const json = (await res.json()) as { id: string; meta: { location: string } }
        expect(res.headers.get('location')).toBe(`https://api.example.com/api/scim/v2/Users/${json.id}`)
        expect(json.meta.location).toBe(`https://api.example.com/api/scim/v2/Users/${json.id}`)
      } finally {
        await proxied.close()
      }
    })

    it('runs the provisioning conversation', async () => {
      const lookup = await call('GET', `/Users?filter=${encodeURIComponent('userName eq "ana@firm.ao"')}`)
      expect(lookup.status).toBe(200)
      expect(lookup.type).toContain('application/scim+json')
      expect(lookup.json).toMatchObject({ schemas: [SCIM_SCHEMAS.listResponse], totalResults: 0, Resources: [] })

      const user = {
        schemas: [SCIM_SCHEMAS.user, SCIM_SCHEMAS.enterpriseUser],
        externalId: 'AAD-1',
        userName: 'ana@firm.ao',
        active: true,
        name: { givenName: 'Ana', familyName: 'Lopes' },
        emails: [{ value: 'ana@firm.ao', type: 'work', primary: true }],
        password: 'never-stored',
        [SCIM_SCHEMAS.enterpriseUser]: { department: 'Contencioso' },
      }
      const created = await call('POST', '/Users', user)
      expect(created.status).toBe(201)
      expect(created.json.id).toEqual(expect.any(String))
      expect(created.json.password).toBeUndefined()
      expect(created.json.schemas).toEqual([SCIM_SCHEMAS.user, SCIM_SCHEMAS.enterpriseUser])
      expect(created.location).toBe(`${live.base.replace('http://', 'https://')}/Users/${created.json.id}`)
      const id = created.json.id as string

      const duplicate = await call('POST', '/Users', { ...user, userName: 'ANA@firm.ao' })
      expect(duplicate.status).toBe(409)
      expect(duplicate.json).toEqual({ schemas: [SCIM_SCHEMAS.error], status: '409', scimType: 'uniqueness', detail: expect.any(String) })

      const patched = await call('PATCH', `/Users/${id}`, {
        schemas: [SCIM_SCHEMAS.patchOp],
        Operations: [
          { op: 'Replace', path: 'active', value: 'False' },
          { op: 'Add', path: 'name.givenName', value: 'Ana Maria' },
        ],
      })
      expect(patched.status).toBe(200)
      expect(patched.json).toMatchObject({ id, active: false, name: { givenName: 'Ana Maria' } })

      const group = await call('POST', '/Groups', { schemas: [SCIM_SCHEMAS.group], displayName: 'Sócios', members: [{ value: id }] })
      expect(group.status).toBe(201)
      expect((await call('GET', `/Users/${id}`)).json.groups).toEqual([{ value: group.json.id, display: 'Sócios' }])
      const removed = await call('PATCH', `/Groups/${group.json.id}`, {
        schemas: [SCIM_SCHEMAS.patchOp],
        Operations: [{ op: 'Remove', path: 'members', value: [{ value: id }] }],
      })
      expect(removed.json.members).toEqual([])

      expect((await call('DELETE', `/Users/${id}`)).status).toBe(204)
      const gone = await call('GET', `/Users/${id}`)
      expect(gone.status).toBe(404)
      expect(gone.json.schemas).toEqual([SCIM_SCHEMAS.error])
      expect(live.events).toEqual(['scim:user_created', 'scim:user_updated:deactivated', 'scim:group_updated', 'scim:user_deleted'])
    })

    it('pages, caps count at maxResults, and answers protocol errors as SCIM errors', async () => {
      for (const n of [1, 2, 3]) await call('POST', '/Users', { userName: `u${n}@firm.ao` })
      const first = await call('GET', '/Users?count=50')
      expect(first.json).toMatchObject({ totalResults: 3, itemsPerPage: 2, startIndex: 1 })
      expect((await call('GET', '/Users?startIndex=3&count=2')).json.Resources.map((u: { userName: string }) => u.userName)).toEqual(['u3@firm.ao'])
      const badFilter = await call('GET', `/Users?filter=${encodeURIComponent('userName zz "x"')}`)
      expect(badFilter).toMatchObject({ status: 400, json: { scimType: 'invalidFilter' } })
      expect((await call('POST', '/Users', { active: true })).json).toMatchObject({ status: '400', scimType: 'invalidValue' })
      expect((await call('PATCH', '/Users/nope', { Operations: [] })).json).toMatchObject({ status: '400', scimType: 'invalidSyntax' })
      const config = await call('GET', '/ServiceProviderConfig')
      expect(config.json).toMatchObject({ patch: { supported: true }, filter: { supported: true, maxResults: 2 } })
      expect((await call('GET', '/ResourceTypes')).json.totalResults).toBe(2)
    })
  })
}
