import { ctx } from '@basaltkit/core'
import { route } from '@basaltkit/fastify'

export const appRoutes = [
  // Friendly index so `GET /` is never a bare 404 — lists what the API exposes.
  route({
    method: 'GET',
    url: '/',
    async handler() {
      return {
        name: 'university-academic',
        status: 'ok',
        endpoints: ['GET /', 'GET /health', 'POST /auth/register', 'POST /auth/login', 'POST /auth/refresh', 'POST /auth/logout', 'GET /auth/me'],
      }
    },
  }),
  route({
    method: 'GET',
    url: '/health',
    async handler() {
      return { ok: true, requestId: ctx().requestId }
    },
  }),
]
