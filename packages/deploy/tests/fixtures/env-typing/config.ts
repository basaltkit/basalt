// Type fixture for tests/env-typing.test.ts (BK-020), compiled by that test
// with a standalone strict tsconfig — the shape of an app's own.
import { defineDeploy, dockerInfra, external, pm2, type PrefixedEnv } from '../../../src/index.js'

// An untyped config with an untyped dockerInfra()/external() must compile.
export const untyped = defineDeploy({
  app: 'shop', domain: 'shop.example.com', runtime: pm2({ script: 'start' }),
  env: { schema: 'src/env.ts', derive: ({ domain }) => ({ CORS: `https://${domain}` }) },
  infra: dockerInfra('shop', { redis: false, postgres: { image: 'postgres:16', urlKey: 'SHOP_DATABASE_URL' }, seaweedfs: { buckets: ['shop'] } }),
})
export const untypedExternal = defineDeploy({
  app: 'shop', domain: 'shop.example.com', runtime: pm2({ script: 'start' }),
  env: { schema: 'src/env.ts', derive: ({ domain }) => ({ CORS: `https://${domain}` }) },
  infra: external({ postgres: { urlKey: 'DATABASE_URL', container: 'pg' } }),
})

// What `defineEnv({ PORT, DATABASE_URL }, { prefix: { value: 'SHOP', fallback: false } })` returns.
declare const env: { PORT: number; DATABASE_URL: string }
type ServerEnv = PrefixedEnv<typeof env, 'SHOP', false> & { NODE_ENV: string }

export const prefixed = defineDeploy<ServerEnv>({
  app: 'shop', domain: 'shop.example.com', runtime: pm2({ script: 'start' }),
  env: { schema: 'src/env.ts', fixed: { NODE_ENV: 'production', SHOP_PORT: '3000' } },
  infra: dockerInfra('shop', { postgres: { urlKey: 'SHOP_DATABASE_URL' } }),
})

export const bareRefused = defineDeploy<ServerEnv>({
  app: 'shop', domain: 'shop.example.com', runtime: pm2({ script: 'start' }),
  // @ts-expect-error — with fallback: false the bare name is not a .env key
  env: { schema: 'src/env.ts', fixed: { PORT: '3000' } },
})

type WithFallback = PrefixedEnv<typeof env, 'SHOP'>
export const fallback = defineDeploy<WithFallback>({
  app: 'shop', domain: 'shop.example.com', runtime: pm2({ script: 'start' }),
  env: { schema: 'src/env.ts', fixed: { PORT: '3000', SHOP_DATABASE_URL: 'postgres://x' } },
})
