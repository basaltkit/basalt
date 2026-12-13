import { defineEnv, secret } from '@basaltkit/env'
import { LOG_LEVELS } from '@basaltkit/logger'
import { z } from 'zod'

export const env = defineEnv(
  {
    PORT: z.coerce.number().default(3000),
    HOST: z.string().default('0.0.0.0'),
    // Typed against the logger's LogLevel union — a free-form string here fails
    // `pnpm typecheck` where loggerPlugin({ level }) consumes it.
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    // Unset counts as production (fail-closed); `pnpm dev` sets development.
    // NODE_ENV is a Node-wide convention and is never prefixed.
    NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
    // Required: the PostgreSQL connection string, read as UNIVERSITY_ACADEMIC_DATABASE_URL
    // first (a stray DATABASE_URL exported in your shell must not win — that is
    // how an app boots against another project's database). src/db.ts builds the
    // Prisma client from it; prisma.config.ts gives the CLI the same URL.
    DATABASE_URL: z.string().min(1),
    // Signs JWTs and sessions. secret() is fail-closed: required unless NODE_ENV
    // is explicitly development/test (no fallback when NODE_ENV is unset),
    // rejected if it looks like a placeholder. `pnpm dev` uses devDefault.
    APP_SECRET: secret({ minLength: 32, devDefault: 'dev-only-insecure-secret-please-change-me' }),
  },
  {
    // Every variable is read as UNIVERSITY_ACADEMIC_<NAME> first (UNIVERSITY_ACADEMIC_PORT before PORT),
    // falling back to the bare name. `--env-file` never overrides a variable
    // already exported in your shell, so without the prefix another project's
    // exported PORT / DATABASE_URL would silently win. The keys above stay bare:
    // the rest of the app still reads env.PORT.
    // To require the prefixed names (no bare fallback at all), write:
    //   prefix: { value: 'UNIVERSITY_ACADEMIC', fallback: false }
    prefix: 'UNIVERSITY_ACADEMIC',
  },
)
