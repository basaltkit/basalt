/**
 * Production deploy with @basaltkit/deploy, on one Linux server. Holds no secrets.
 *
 *   node node_modules/@basaltkit/deploy/dist/bin.js check   # this file, without a server (CI)
 *   node node_modules/@basaltkit/deploy/dist/bin.js plan    # on the server: what run would do
 *   node node_modules/@basaltkit/deploy/dist/bin.js run
 *
 * Rewrite it from the project at any time:
 *   node node_modules/@basaltkit/deploy/dist/bin.js init --force --domain=<host>
 */
import type { env } from './src/env.js'
import { apache, defineDeploy, dockerInfra, pm2, secret } from '@basaltkit/deploy'

export default defineDeploy<typeof env>({
  app: 'university-academic',
  domain: 'university-academic.example.com', // the domain the app answers on

  env: {
    schema: 'src/env.ts',
    fixed: { NODE_ENV: 'production', HOST: '127.0.0.1' },
    generate: { APP_SECRET: secret(32) },
  },
  infra: dockerInfra('university-academic', { redis: false }),
  build: { prisma: ['prisma.config.ts'], script: 'build' },
  migrate: { central: true },

  runtime: pm2(),
  proxy: apache(),
  health: { path: '/health' },
})
