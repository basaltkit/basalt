import { FASTIFY } from '@basaltkit/fastify'
import { buildApp } from './app.js'
import { env } from './env.js'

const app = await buildApp({
  logLevel: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
})
  .boot()
  .catch((error: unknown) => {
    // A database failure diagnosed by @basaltkit/prisma (permission denied, not
    // migrated, unreachable…) carries its one-line fix: print it above the stack.
    const diagnosis = (error as { details?: { diagnosis?: { cause?: string; fix?: string } } } | null)?.details?.diagnosis
    if (diagnosis) console.error('Cannot start: ' + diagnosis.cause + '\nFix: ' + diagnosis.fix)
    throw error
  })

const server = app.container.get(FASTIFY)
await server.listen({ port: env.PORT, host: env.HOST })
console.log('ready at http://' + env.HOST + ':' + env.PORT)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.shutdown()
    process.exit(0)
  })
}
