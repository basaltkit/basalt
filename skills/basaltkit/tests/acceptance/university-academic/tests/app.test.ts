import { describe, expect, it } from 'vitest'
import { FASTIFY } from '@basaltkit/fastify'

// Needs a migrated database: set UNIVERSITY_ACADEMIC_DATABASE_URL (see .env.example), then
// `pnpm db:migrate`. Without one the suite skips instead of failing.
const database = process.env['UNIVERSITY_ACADEMIC_DATABASE_URL'] ?? process.env['DATABASE_URL']

describe.skipIf(!database)('app', () => {
  it('boots and responds on /health', async () => {
    const { buildApp } = await import('../src/app.js')
    const app = await buildApp({ logLevel: 'silent' }).boot()
    const server = app.container.get(FASTIFY)

    const index = await server.inject({ method: 'GET', url: '/' })
    expect(index.statusCode).toBe(200)
    expect(index.json().name).toBe('university-academic')

    const response = await server.inject({ method: 'GET', url: '/health' })
    expect(response.statusCode).toBe(200)
    expect(response.json().ok).toBe(true)
    await app.shutdown()
  })
})
