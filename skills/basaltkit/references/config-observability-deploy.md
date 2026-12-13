# Environment, config, logging, observability, deploy

## Environment — `@basaltkit/env`

```ts
// src/env.ts
import { defineEnv, secret } from '@basaltkit/env'
import { LOG_LEVELS } from '@basaltkit/logger'
import { z } from 'zod'

export const env = defineEnv(
  {
    PORT: z.coerce.number().default(3000),
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('production'), // unset = production (fail-closed)
    APP_SECRET: secret({ minLength: 32, devDefault: 'dev-only-insecure-secret-please-change-me' }),
    DATABASE_URL: z.string().url(),
  },
  { prefix: 'MY_APP' }, // reads MY_APP_PORT first, then PORT; never prefixes NODE_ENV
)
```

- Every new variable goes here (validated at import; `ENV_INVALID` lists all
  problems). Never read `process.env.X` elsewhere in `src/`.
- `secret()` is required unless `NODE_ENV` is explicitly development/test and
  rejects placeholders. Never give a production secret a default.
- Add new variables to `.env.example` (committed) too; `.env` is git-ignored
  and only loaded by `pnpm dev` / `pnpm basalt`.

## Config — `@basaltkit/config`

`configPlugin({ app: { name } })` registers `CONFIG` (`ConfigRepository`:
`get(path, fallback?)`, `has`, `set`, `merge`). Plugin-specific config can also
be passed as `createApp({ config: { '<plugin name>': {…} } })` and validated by
the plugin's `configSchema`. Prefer typed plugin options + `env` for app code.

## Logging — `@basaltkit/logger`

```ts
loggerPlugin({ level: env.LOG_LEVEL, pretty: env.NODE_ENV === 'development', redact: ['req.headers.authorization'] })
const logger = container.get(LOGGER)       // pino-based
logger.info({ invoiceId }, 'invoice paid') // fields first, literal message — requestId/tenantId/userId added from ctx()
```

There is no `ctx().logger`. Never log secrets, tokens, full bodies or PII.
Fastify's own request logger is separate (`fastifyPlugin({ fastify: { logger } })`);
route request failures to your logger with the adapter's `onError`.

## Metrics, health, tracing

```ts
metricsPlugin()                                        // GET /metrics (Prometheus); custom: container.get(METRICS)
healthPlugin({ checks: { db: async () => { await prisma.$queryRaw`SELECT 1`; return { ok: true } } } }) // /livez, /readyz
tracingPlugin({ serviceName: 'acme-api', exporter: new OtlpHttpExporter({ url, serviceName: 'acme-api' }) })
```

They need an adapter plugin registered. Keep `/metrics` and `/readyz` off the
public internet. Raw SQL in a health check runs outside any tenant (allowed).
The create-basalt scaffold exposes `GET /health` as a normal route; use
`healthPlugin` when you need readiness checks.

## Deploy — `@basaltkit/deploy` (0.x, dev dependency)

`deploy.config.ts` (scaffolded) declares app, domain, env schema (fixed /
generated secrets — never values in the file), build script, runtime
(`pm2()`), proxy (`apache()`/nginx), health path. Commands:
`node node_modules/@basaltkit/deploy/dist/bin.js check | plan | run | status | rollback …`
(also a local UI, `@basaltkit/deploy-ui`). Production start is
`pnpm start` (`node dist/src/server.js`, no `.env` loading unless the deploy
writes one). Migrations in production: `pnpm db:deploy`. Read the deploy
guide before changing deploy config — it is a 0.x package.

Dockerfile (scaffolded): multi-stage, runs `dist/src/server.js` as `USER node`.
