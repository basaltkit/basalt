export interface ProjectOptions {
  name: string
  tenancy: boolean
  auth: boolean
  billing: boolean
  /** Scaffold a web/ frontend (React + shadcn + SDK). */
  ui: boolean
  /** Scaffold the `basalt` CLI entrypoint (code generators + built-in commands). */
  cli: boolean
  /** Expose opted-in routes as MCP tools (@basaltkit/mcp) over HTTP at `/mcp`. */
  mcp: boolean
  /**
   * Back the app with a real PostgreSQL database: a `prisma/schema.prisma`,
   * `src/db.ts`, `prismaPlugin({ assertMigrated: true })` and the Prisma-backed
   * stores instead of the in-memory ones.
   */
  prisma: boolean
  /**
   * `'schema'` (`--tenancy=schema`): the canonical two-plane app — one
   * PostgreSQL schema per tenant, two Prisma schemas and clients (see
   * templates-schema.ts). Implies tenancy, auth, prisma and cli. Default: the
   * shared-database mode (`tenantId` on every model).
   */
  tenancyMode?: 'shared' | 'schema'
}

/** True for a schema-per-tenant scaffold (`--tenancy=schema`). */
export const schemaMode = (options: Pick<ProjectOptions, 'tenancy' | 'tenancyMode'>): boolean =>
  options.tenancy && options.tenancyMode === 'schema'

import { THIRD_PARTY_VERSIONS } from './latest-versions.js'
import { DOCKERFILE, DOCKERIGNORE, PRODUCTION_ENTRY } from './stubs.js'
import { SCAFFOLD_VERSIONS } from './versions.js'

export { basaltBin } from './bin-template.js'

export { SCAFFOLD_VERSIONS } from './versions.js'
export { THIRD_PARTY_VERSIONS } from './latest-versions.js'

/**
 * The dependency range for a @basaltkit/* package: its workspace version as
 * the floor (`^<major>.<minor>.<patch>`), from the generated
 * {@link SCAFFOLD_VERSIONS} map. Throws for an unknown package rather than
 * guessing a range — a stale guess once pinned new apps to frozen 1.x lines.
 */
export const versionOf = (pkg: string): string => {
  const range = SCAFFOLD_VERSIONS[pkg]
  if (range === undefined) {
    throw new Error(`create-basalt: no release line for ${pkg} — add it to scripts/sync-versions.mjs.`)
  }
  return range
}

/**
 * The fallback range for a third-party package the templates emit, from
 * {@link THIRD_PARTY_VERSIONS}. At scaffold time the CLI replaces it with
 * `^<latest>` when the registry's latest is on the same major. Throws for an
 * unknown package so every emitted range lives in that single table.
 */
export const thirdPartyVersionOf = (pkg: string): string => {
  const range = THIRD_PARTY_VERSIONS[pkg]
  if (range === undefined) {
    throw new Error(`create-basalt: no fallback range for ${pkg} — add it to THIRD_PARTY_VERSIONS.`)
  }
  return range
}

/**
 * The production path (BK-026): `build` compiles src/ with tsconfig.build.json
 * (rootDir `.`, outDir `dist`) and `start` runs the result on plain node — the
 * same entry the Dockerfile's CMD runs. `start:dev` keeps the old tsx start.
 */
export const BUILD_SCRIPT = 'tsc -p tsconfig.build.json'

/** The `db:seed` script of a `--prisma` scaffold with tenancy (prisma.config.ts loads .env, then runs `migrations.seed`). */
export const DB_SEED_SCRIPT = 'prisma db seed'
/**
 * `start` loads `.env` when it exists (`--env-file-if-exists`): an exported
 * variable still wins, and the file sets no NODE_ENV, so an unset NODE_ENV
 * stays production — secrets required (fail-closed).
 */
export const START_SCRIPT = `node --env-file-if-exists=.env --enable-source-maps ${PRODUCTION_ENTRY}`
/** The `start` create-basalt wrote before it loaded `.env`: `update` replaces it when untouched. */
export const PREVIOUS_START_SCRIPT = `node --enable-source-maps ${PRODUCTION_ENTRY}`
/** `--env-file-if-exists` (the `start` script) needs Node 22.9. */
export const ENGINES_NODE = '>=22.9.0'
export const START_DEV_SCRIPT = 'tsx src/server.ts'
/** The `start` script every create-basalt release before the production path wrote. */
export const LEGACY_START_SCRIPT = 'tsx src/server.ts'

/**
 * package.json `imports` alias for the generated Prisma client. It lives in
 * ./generated/prisma — outside src/, so tsc never has to copy its .js files —
 * and `#db/*` resolves to it from src/ (tsx, vitest) and dist/src/ (node) alike.
 */
export const PRISMA_IMPORTS: Readonly<Record<string, string>> = { '#db/*': './generated/prisma/*' }

/** The two generated clients of a schema-per-tenant scaffold. */
export const SCHEMA_PRISMA_IMPORTS: Readonly<Record<string, string>> = {
  '#central/*': './generated/central/*',
  '#tenant/*': './generated/tenant/*',
}

/** `db:generate` of a schema-per-tenant scaffold: the central client, then the tenant client. */
export const SCHEMA_GENERATE_SCRIPT = 'prisma generate && prisma generate --config prisma/tenants/prisma.config.ts'

/** The root `basalt` script of an app without `--cli`: create-basalt's project commands. */
export const BASALT_PROJECT_SCRIPT = 'create-basalt --project'

/** The root `dev:web` script of a `--ui` app (web/ is a pnpm workspace member). */
export const webDevScript = (options: Pick<ProjectOptions, 'name'>): string => `pnpm --filter ${options.name}-web dev`

/** True when the scaffold binds users to the tenant they act on (tenancy + auth). */
export const enforcesMembership = (options: ProjectOptions): boolean => options.tenancy && options.auth

export function packageJson(options: ProjectOptions): string {
  const basalt = ['@basaltkit/config', '@basaltkit/core', '@basaltkit/env', '@basaltkit/events', '@basaltkit/fastify', '@basaltkit/logger']
  if (options.tenancy) basalt.push('@basaltkit/tenancy')
  if (options.auth) basalt.push('@basaltkit/auth')
  // Tenancy + auth: @basaltkit/teams binds each user to the tenants they belong
  // to (tenantMembershipPlugin) — without it x-tenant-id/Host is a free choice.
  // Schema-per-tenant needs no membership guard: the tenant's users are its own
  // schema's; it scopes roles with @basaltkit/permissions instead.
  if (schemaMode(options)) basalt.push('@basaltkit/permissions', '@basaltkit/permissions-prisma')
  else if (enforcesMembership(options)) basalt.push('@basaltkit/teams')
  if (options.billing) basalt.push('@basaltkit/subscriptions')
  if (options.mcp) basalt.push('@basaltkit/mcp')
  if (options.cli) {
    // Runtime deps: app.ts uses commandsPlugin (@basaltkit/cli); prisma powers
    // `basalt prisma:sync` (and prismaPlugin, wired by --prisma).
    // @basaltkit/generator is dev-only (below).
    basalt.push('@basaltkit/cli', '@basaltkit/prisma')
  }
  if (options.prisma) {
    // The database layer: prismaPlugin + tenancyExtension, plus the store
    // packages for whichever domains are on (the memory ones are gone).
    if (!options.cli) basalt.push('@basaltkit/prisma')
    if (options.tenancy) basalt.push('@basaltkit/tenancy-prisma')
    if (options.auth) basalt.push('@basaltkit/auth-prisma')
    if (enforcesMembership(options) && !schemaMode(options)) basalt.push('@basaltkit/teams-prisma')
    if (options.billing) basalt.push('@basaltkit/subscriptions-prisma')
  }
  const dependencies: Record<string, string> = { zod: thirdPartyVersionOf('zod') }
  for (const pkg of basalt) dependencies[pkg] = versionOf(pkg)
  if (options.prisma) {
    // Prisma 7 talks to PostgreSQL through a driver adapter, so `pg` is a real
    // runtime dependency (see src/db.ts); the `prisma` CLI is dev-only.
    // @prisma/client-runtime-utils is required BY NAME from the generated
    // client's runtime/ (./generated/prisma/runtime/client.js). Under pnpm it is
    // only a transitive dependency of @prisma/client, out of reach of plain
    // `node` — so the app declares it directly (BK-026).
    for (const pkg of ['@prisma/adapter-pg', '@prisma/client', '@prisma/client-runtime-utils', 'pg']) {
      dependencies[pkg] = thirdPartyVersionOf(pkg)
    }
  }

  const devDependencies: Record<string, string> = {
    '@basaltkit/testing': versionOf('@basaltkit/testing'),
    // @basaltkit/testing's peer: fakeMailer() binds the app's own MAILER token,
    // so the copy must be the app's (a package manager that skips peers would
    // otherwise leave `@basaltkit/testing` unable to load).
    '@basaltkit/mailer': versionOf('@basaltkit/mailer'),
    // The project commands (\`pnpm basalt update | add | doctor | info\`) — dev
    // tooling with no dependencies of its own, never imported by the app.
    'create-basalt': versionOf('create-basalt'),
    // Production deploy (deploy.config.ts): dev tooling, run on the server as
    // `node node_modules/@basaltkit/deploy/dist/bin.js run`, never imported by the app.
    '@basaltkit/deploy': versionOf('@basaltkit/deploy'),
  }
  for (const pkg of ['@types/node', 'pino-pretty', 'tsx', 'typescript', 'vitest']) {
    devDependencies[pkg] = thirdPartyVersionOf(pkg)
  }
  if (options.cli) {
    // Dev-only: only bin/basalt.ts imports the code generator — the runtime server
    // never does, so the app runs completely without the codegen/AI layer.
    devDependencies['@basaltkit/generator'] = versionOf('@basaltkit/generator')
  }
  if (options.mcp) {
    // Dev-only AI bridge: exposes analyze/plan/make to MCP clients (Claude
    // Code/Desktop) via the `basalt-ai-mcp` bin. NEVER a runtime dependency — the
    // app ships and runs without it (see `.mcp.json` for the client config).
    devDependencies['@basaltkit/ai-mcp'] = versionOf('@basaltkit/ai-mcp')
  }
  if (options.prisma) {
    for (const pkg of ['@types/pg', 'prisma']) devDependencies[pkg] = thirdPartyVersionOf(pkg)
  }

  return `${JSON.stringify(
    {
      name: options.name,
      version: '0.1.0',
      private: true,
      type: 'module',
      engines: { node: ENGINES_NODE },
      ...(options.prisma ? { imports: schemaMode(options) ? SCHEMA_PRISMA_IMPORTS : PRISMA_IMPORTS } : {}),
      scripts: {
        // dev opts into NODE_ENV=development (src/dev.ts); start loads .env but
        // never opts in, so an unset NODE_ENV counts as production and secrets
        // are required.
        dev: 'tsx watch src/dev.ts',
        // Production: compile once, run on plain node (no tsx at runtime).
        build: BUILD_SCRIPT,
        start: START_SCRIPT,
        'start:dev': START_DEV_SCRIPT,
        test: 'vitest run',
        typecheck: 'tsc --noEmit',
        // With --cli, bin/basalt.ts serves the generators AND hands the project
        // commands to create-basalt; without it, \`pnpm basalt update\` goes to
        // create-basalt directly (\`create-basalt add cli\` swaps the script).
        basalt: options.cli ? 'tsx bin/basalt.ts' : BASALT_PROJECT_SCRIPT,
        ...(options.ui ? { 'dev:web': webDevScript(options) } : {}),
        ...(options.prisma && schemaMode(options)
          ? {
              // Both planes' clients, right after install (no database needed).
              postinstall: SCHEMA_GENERATE_SCRIPT,
              'db:generate': SCHEMA_GENERATE_SCRIPT,
              // The CENTRAL plane: prisma.config.ts at the root reaches only
              // prisma/schema.prisma. The tenant plane is migrated per schema
              // by the app (tenant:create, tenant:migrate) — never by hand.
              'db:migrate': 'prisma migrate dev',
              'db:deploy': 'prisma migrate deploy',
            }
          : {}),
        ...(options.prisma && !schemaMode(options)
          ? {
              // Generate right after install so `pnpm typecheck` has the client
              // types (generation needs no database).
              postinstall: 'prisma generate',
              'db:generate': 'prisma generate',
              // Development and deployment BOTH go through migrations: they are
              // what creates `_prisma_migrations`, which the app's
              // prismaPlugin({ assertMigrated: true }) requires at boot. There
              // is deliberately no `db:push` script.
              'db:migrate': 'prisma migrate dev',
              'db:deploy': 'prisma migrate deploy',
              // Through Prisma, not `tsx prisma/seed.ts`: prisma.config.ts loads
              // .env (the seed imports src/env.ts, which needs the database URL),
              // then runs the `migrations.seed` command it declares. Prisma 7's
              // `migrate dev` no longer seeds on its own.
              ...(options.tenancy ? { 'db:seed': DB_SEED_SCRIPT } : {}),
            }
          : {}),
      },
      dependencies: Object.fromEntries(Object.entries(dependencies).sort()),
      devDependencies: Object.fromEntries(Object.entries(devDependencies).sort()),
    },
    null,
    2,
  )}\n`
}

export function tsconfigJson(options: ProjectOptions): string {
  return `${JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noUncheckedIndexedAccess: true,
        verbatimModuleSyntax: true,
        skipLibCheck: true,
        noEmit: true,
        types: ['node'],
      },
      // The generated Prisma client lives in ./generated (git-ignored,
      // re-created by `prisma generate`, reached through the `#db/*` import
      // alias); the seed script under prisma/ is type-checked too.
      include: [
        'src',
        'tests',
        ...(options.prisma && options.tenancy ? [schemaMode(options) ? 'prisma/tenants/prisma.config.ts' : 'prisma/seed.ts'] : []),
      ],
    },
    null,
    2,
  )}\n`
}

/**
 * `tsconfig.build.json` — what `pnpm build` compiles: src/ only (tests and
 * bin/ stay dev-only), emitted to dist/ with rootDir `.`, so src/server.ts
 * becomes dist/src/server.js. Extends tsconfig.json, so the compiler options
 * (and `pnpm typecheck`) never diverge.
 */
export function tsconfigBuildJson(): string {
  return `${JSON.stringify(
    {
      extends: './tsconfig.json',
      compilerOptions: {
        noEmit: false,
        rootDir: '.',
        outDir: 'dist',
        sourceMap: true,
      },
      include: ['src'],
    },
    null,
    2,
  )}\n`
}

/** The production Dockerfile — the same file `basalt publish dockerfile` writes. */
export function dockerfile(): string {
  return DOCKERFILE
}

export function envTs(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `import { defineEnv${options.auth ? ', secret' : ''} } from '@basaltkit/env'
import { LOG_LEVELS } from '@basaltkit/logger'
import { z } from 'zod'

export const env = defineEnv(
  {
    PORT: z.coerce.number().default(3000),
    HOST: z.string().default('0.0.0.0'),
    // Typed against the logger's LogLevel union — a free-form string here fails
    // \`pnpm typecheck\` where loggerPlugin({ level }) consumes it.
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    // Unset counts as production (fail-closed); \`pnpm dev\` sets development.
    // NODE_ENV is a Node-wide convention and is never prefixed.
    NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),${
      options.prisma
        ? `
    // Required: the PostgreSQL connection string, read as ${prefix}_DATABASE_URL
    // first (a stray DATABASE_URL exported in your shell must not win — that is
    // how an app boots against another project's database). src/db.ts builds the
    // Prisma client from it; prisma.config.ts gives the CLI the same URL.
    DATABASE_URL: z.string().min(1),`
        : ''
    }${
      schemaMode(options)
        ? `
    // The host the tenants live under: <tenant>.<APP_BASE_HOST> is a tenant,
    // APP_BASE_HOST itself is the central plane (the operator's console).
    APP_BASE_HOST: z.string().default('localhost'),`
        : ''
    }${
      options.auth
        ? `
    // Signs JWTs and sessions. secret() is fail-closed: required unless NODE_ENV
    // is explicitly development/test (no fallback when NODE_ENV is unset),
    // rejected if it looks like a placeholder. \`pnpm dev\` uses devDefault.
    APP_SECRET: secret({ minLength: 32, devDefault: 'dev-only-insecure-secret-please-change-me' }),`
        : ''
    }
  },
  {
    // Every variable is read as ${prefix}_<NAME> first (${prefix}_PORT before PORT),
    // falling back to the bare name. \`--env-file\` never overrides a variable
    // already exported in your shell, so without the prefix another project's
    // exported PORT / DATABASE_URL would silently win. The keys above stay bare:
    // the rest of the app still reads env.PORT.
    // To require the prefixed names (no bare fallback at all), write:
    //   prefix: { value: '${prefix}', fallback: false }
    prefix: '${prefix}',
  },
)
`
}

/**
 * An app-specific env-var prefix derived from the project name
 * (`my-saas` → `MY_SAAS`), suggested for variables whose generic names
 * (`DATABASE_URL`, …) other projects export too.
 */
export function envPrefix(name: string): string {
  let base = name
    .replace(/^@[^/]+\//, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
  // Trim underscores in linear time (an anchored `_+$` regex backtracks).
  let start = 0
  let end = base.length
  while (start < end && base[start] === '_') start++
  while (end > start && base[end - 1] === '_') end--
  base = base.slice(start, end)
  return base === '' || /^\d/.test(base) ? `APP_${base}` : base
}

/**
 * The opening lines of `.env.example`. Up to create-basalt 1.10 they read
 * {@link LEGACY_ENV_EXAMPLE_LEAD} ("nothing loads this file"); `update`
 * swaps that for this one in existing apps.
 */
export const ENV_EXAMPLE_LEAD = `# Copy this file to .env (a new app already has one). \`pnpm dev\`, \`pnpm basalt\`
# and \`pnpm start\` load it when it exists; a variable exported in your shell
# (or by the platform: Docker, systemd, the deploy) always wins.`

/** The lead create-basalt 1.11–1.14 wrote (\`pnpm start\` did not load .env); \`update\` swaps it. */
export const PREVIOUS_ENV_EXAMPLE_LEAD = `# Development: copy this file to .env — \`pnpm dev\` and \`pnpm basalt\` load it
# automatically (a new app already has one). \`pnpm start\` (production) does
# NOT: there the variables come from the environment (or \`node --env-file\`).`

export const LEGACY_ENV_EXAMPLE_LEAD = `# Nothing loads this file for you: copy it to .env and start with
# \`node --env-file=.env\` / \`tsx --env-file=.env\`, or export the variables.`

export function envExample(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `${ENV_EXAMPLE_LEAD}
# --env-file NEVER overrides a variable already exported in your shell: if
# another project exported PORT or DATABASE_URL, an app reading the generic
# name would silently use THAT one. That is why src/env.ts reads app-prefixed
# names — ${prefix}_PORT wins over a stray PORT. The bare names still work as a
# fallback, so an existing deployment exporting them keeps booting.
${prefix}_PORT=3000
${prefix}_HOST=0.0.0.0
${prefix}_LOG_LEVEL=info
# NODE_ENV is a Node-wide convention and is never prefixed. Leave it out of this
# file: \`pnpm dev\` and \`pnpm basalt\` set development, and \`pnpm start\`, with it
# unset, runs as production — where the secrets below are required.
${
    options.auth
      ? `# Required unless NODE_ENV is development/test — \`pnpm start\` refuses to boot
# without it. Generate a strong one:  openssl rand -base64 48
# ${prefix}_APP_SECRET=
`
      : ''
  }${
    options.prisma
      ? `# Required: the app does not boot without it. The Prisma CLI reads the same
# name from prisma.config.ts, so \`pnpm db:migrate\` and the running app always
# agree on which database they mean.
${prefix}_DATABASE_URL=postgres://postgres:postgres@localhost:5432/${databaseName(options.name)}
${
          schemaMode(options)
            ? `# The apex the app answers on: <tenant>.<this host> is a tenant, the apex
# itself is the central plane (the operator's console).
${prefix}_APP_BASE_HOST=localhost
`
            : ''
        }`
      : `# When you add a database, declare DATABASE_URL in src/env.ts and set it here
# under the prefixed name (or scaffold with --prisma, which does it for you):
# ${prefix}_DATABASE_URL=postgres://user:pass@localhost:5432/${options.name.replace(/^@[^/]+\//, '')}
`
  }`
}

/**
 * The `.env` a new app starts with (git-ignored, never in the manifest): the
 * values of `.env.example` for local development plus — with auth — a freshly
 * generated APP_SECRET, so `pnpm dev` works without a copy step.
 */
export function devEnvFile(options: ProjectOptions, appSecret: string): string {
  const prefix = envPrefix(options.name)
  const example = envExample(options)
  const body = example.slice(example.indexOf(`${prefix}_PORT=`))
  return `# Local development settings, generated by create-basalt from .env.example.
# Git-ignored: never commit it. \`pnpm dev\`, \`pnpm basalt\` and \`pnpm start\` load it
# (a variable exported in your shell wins).
${body.replace(`# ${prefix}_APP_SECRET=\n`, `${prefix}_APP_SECRET=${appSecret}\n`)}`
}

/** A PostgreSQL-safe database name derived from the project name. */
export function databaseName(name: string): string {
  return name.replace(/^@[^/]+\//, '').replace(/[^a-zA-Z0-9]+/g, '_').toLowerCase()
}

export function appTs(options: ProjectOptions): string {
  const imports = [
    `import { createApp } from '@basaltkit/core'`,
    `import { configPlugin } from '@basaltkit/config'`,
    `import { eventsPlugin } from '@basaltkit/events'`,
    `import { fastifyPlugin, securityPlugin } from '@basaltkit/fastify'`,
    `import { loggerPlugin, type LogLevel } from '@basaltkit/logger'`,
  ]
  const plugins = [
    `configPlugin({ app: { name: '${options.name}' } })`,
    `loggerPlugin({ level: options.logLevel ?? 'info', ...(options.pretty ? { pretty: true } : {}) })`,
    `eventsPlugin()`,
    `securityPlugin({
      // Secure response headers (HSTS, X-Frame-Options, nosniff, …) are on by
      // default, and so is a global per-IP rate limit (auth routes add their
      // own stricter budget). Behind a proxy, make the adapter set request.ip
      // from it; with several replicas, pass a shared \`store\`.
      rateLimit: { limit: 120, windowMs: 60_000 },
      // Add a CORS allow-list if a browser app on another origin calls the API:
      // cors: { origin: ['https://app.example.com'], credentials: true },
    })`,
  ]
  let routesExpression = 'appRoutes'
  /** Module-level bindings emitted between the imports and `buildApp`. */
  const preamble: string[] = []

  if (options.prisma) {
    imports.push(`import { prismaPlugin } from '@basaltkit/prisma'`)
    imports.push(`import { db, prisma } from './db.js'`)
    plugins.push(`prismaPlugin({${
      options.tenancy
        ? `
      // \`db\` is the tenant-scoped client (src/db.ts): db<PrismaClient>() in a
      // handler returns it, already filtered by the request's tenant.`
        : `
      // \`db\` is the application client (src/db.ts): db<PrismaClient>() in a
      // handler returns it. No tenancy, so queries are not filtered by tenant.`
    }
      client: db,
      // Fail the BOOT when this database is not the migrated one — a shell that
      // exported another project's DATABASE_URL, a typo in the database name.
      // Without it the app starts and dies on the first query instead. Needs
      // \`prisma migrate dev\`/\`migrate deploy\` (they write _prisma_migrations);
      // \`prisma db push\` does not, so never use it against this app.
      assertMigrated: true,
    })`)
  }

  if (options.tenancy) {
    if (options.prisma) {
      imports.push(
        `import { headerResolver, subdomainResolver, tenancyPlugin } from '@basaltkit/tenancy'`,
      )
      imports.push(`import { prismaTenantSource } from '@basaltkit/tenancy-prisma'`)
      // The stores read their own tables, outside any tenant context (a login
      // happens before a tenant is known) — so they take the UNSCOPED client.
      preamble.push(`/** Tenants live in the \`tenants\` table — seed one with \`pnpm db:seed\`. */
const tenants = prismaTenantSource(prisma)`)
      plugins.push(`tenancyPlugin({
      source: tenants,
      resolvers: [headerResolver(), subdomainResolver({ base: 'localhost' })],
    })`)
    } else {
      imports.push(
        `import { headerResolver, MemoryTenantSource, subdomainResolver, tenancyPlugin } from '@basaltkit/tenancy'`,
      )
      plugins.push(`tenancyPlugin({
      // Replace MemoryTenantSource with your database-backed source.
      source: new MemoryTenantSource().add({ id: 'demo', name: 'Demo Tenant' }),
      resolvers: [headerResolver(), subdomainResolver({ base: 'localhost' })],
    })`)
    }
  }
  if (options.auth) {
    if (options.prisma) {
      imports.push(`import { authPlugin, authRoutes, mfaRoutes } from '@basaltkit/auth'`)
      imports.push(`import { prismaAuthStores } from '@basaltkit/auth-prisma'`)
      imports.push(`import { env } from './env.js'`)
      preamble.push(`/** Users, sessions, refresh tokens, email/reset tokens, MFA and API keys. */
const authStores = prismaAuthStores(prisma)`)
      plugins.push(`authPlugin({
      users: authStores.users,
      sessions: authStores.sessions,
      refreshTokens: authStores.refreshTokens,
      // Email verification and password reset.
      tokens: authStores.tokens,
      mfa: authStores.mfa,
      secret: env.APP_SECRET,
    })`)
    } else {
      imports.push(`import { authPlugin, authRoutes, mfaRoutes, MemoryUserSource } from '@basaltkit/auth'`)
      imports.push(`import { env } from './env.js'`)
      plugins.push(`authPlugin({
      // Replace MemoryUserSource with your database-backed source (e.g.
      // @basaltkit/auth-sqlite or @basaltkit/auth-prisma). The default in-memory
      // MFA store is enough for the ready-made TOTP flow below.
      users: new MemoryUserSource(),
      secret: env.APP_SECRET,
    })`)
    }
    // authRoutes(): register, login, logout, refresh, me, email verification and
    // password recovery. mfaRoutes(): TOTP enroll/activate/status/disable.
    routesExpression = '[...appRoutes, ...authRoutes(), ...mfaRoutes()]'
  }
  if (enforcesMembership(options)) {
    // Secure by default: the tenant comes from client input (x-tenant-id / Host),
    // so it is identification, never authorization. tenantMembershipPlugin()
    // rejects (403) every authenticated request for a tenant the user is not a
    // member of. Routes that act outside a single tenant opt out with
    // meta: { central: true }.
    imports[0] = `import { createApp, definePlugin } from '@basaltkit/core'`
    imports.push(`import { TEAMS, teamsPlugin, tenantMembershipPlugin } from '@basaltkit/teams'`)
    if (options.prisma) {
      imports.push(`import { prismaTeamsStores } from '@basaltkit/teams-prisma'`)
      preamble.push(`/** Memberships and invitations (\`team_memberships\`, \`team_invitations\`). */
const teamStores = prismaTeamsStores(prisma)`)
      plugins.push(`teamsPlugin({
      memberships: teamStores.memberships,
      invitations: teamStores.invitations,
    })`)
    } else {
      plugins.push(`teamsPlugin({
      // TODO: the default membership/invitation stores are in-memory — pass
      // persistent ones (memberships, invitations) before production.
    })`)
    }
    plugins.push(`// Rejects authenticated requests for a tenant the user is not a member of.
      tenantMembershipPlugin()`)
    plugins.push(`// Dev-only seed: each new registrant joins the 'demo' tenant so the scaffold
      // works out of the box. Never in production — add members explicitly there
      // (on tenant creation, or via TEAMS invite()/accept()).
      ...(env.NODE_ENV === 'production' ? [] : [demoMembershipSeed()])`)
  }
  if (options.billing) {
    imports.push(`import { definePlans, subscriptionsPlugin } from '@basaltkit/subscriptions'`)
    if (options.prisma) {
      imports.push(`import { prismaSubscriptionsStores } from '@basaltkit/subscriptions-prisma'`)
      preamble.push(`/** Subscriptions, usage counters and webhook idempotency. */
const subscriptionStores = prismaSubscriptionsStores(prisma)`)
    }
    plugins.push(`subscriptionsPlugin({
      plans: definePlans({
        free: { price: 0, features: { projects: 3 } },
        pro: { price: { monthly: 29, yearly: 290 }, trial: '14d', features: { projects: 50 } },
      }),
      fallbackPlan: 'free',${
        options.prisma
          ? `
      store: subscriptionStores.store,
      usage: subscriptionStores.usage,
      webhooks: subscriptionStores.webhooks,`
          : ''
      }
    })`)
  }
  if (options.cli) {
    // Only the commandsPlugin lives here. The dev tools (@basaltkit/generator, and
    // @basaltkit/ai if installed) are imported ONLY by bin/basalt.ts and passed via
    // \`options.commands\`, so the runtime server never imports them — the SaaS runs
    // completely without the AI/codegen layer. Built-ins (routes, schedule:list) come free.
    imports.push(`import { commandsPlugin, type CommandDefinition } from '@basaltkit/cli'`)
    plugins.push(`...(options.commands && options.commands.length > 0 ? [commandsPlugin(options.commands)] : [])`)
  }
  let adapterRoutesExpr = routesExpression
  if (options.mcp) {
    imports.push(`import { mcpPlugin, mcpRoutes } from '@basaltkit/mcp'`)
    // The MCP server scans the SAME app routes for `meta.mcp` (see routes.ts); the
    // `/mcp` transport is added to the adapter so agents POST JSON-RPC to it. Tool
    // calls run through the neutral pipeline, so tenancy/auth apply unchanged.
    plugins.push(`mcpPlugin({ routes: ${routesExpression}, serverInfo: { name: '${options.name}', version: '0.1.0' } })`)
    adapterRoutesExpr =
      routesExpression === 'appRoutes'
        ? '[...appRoutes, ...mcpRoutes()]'
        : routesExpression.replace(/]$/, ', ...mcpRoutes()]')
  }
  plugins.push(`fastifyPlugin({ routes: ${adapterRoutesExpr} })`)

  const commandsField = options.cli
    ? `\n  /** Dev/CLI commands (make:*, ai:*, prisma:sync) — passed ONLY by bin/basalt.ts. */\n  commands?: CommandDefinition[]`
    : ''

  return `${imports.join('\n')}
import { appRoutes } from './routes.js'
${preamble.length > 0 ? `\n${preamble.join('\n\n')}\n` : ''}
export interface BuildAppOptions {
  logLevel?: LogLevel
  pretty?: boolean${commandsField}
}

export function buildApp(options: BuildAppOptions = {}) {
  return createApp({
    plugins: [
      ${plugins.join(',\n      ')},
    ],
  })
}
${
  enforcesMembership(options)
    ? `
/** Dev-only: adds each new registrant as a member of the 'demo' tenant. */
function demoMembershipSeed() {
  return definePlugin({
    name: 'app:demo-membership-seed',
    register({ container, hooks }) {
      hooks.on('auth:registered', async ({ user }) => {
        await container.get(TEAMS).addMember('demo', user.id, 'member')
      })
    },
  })
}
`
    : ''
}`
}

export function routesTs(options: ProjectOptions): string {
  const endpoints = [
    "'GET /'",
    "'GET /health'",
    ...(options.auth
      ? [
          "'POST /auth/register'",
          "'POST /auth/login'",
          "'POST /auth/refresh'",
          "'POST /auth/logout'",
          "'GET /auth/me'",
        ]
      : []),
  ]
  // Opt these read-only routes in as MCP tools when MCP is enabled. Only safe,
  // non-mutating endpoints are exposed — auth routes are deliberately left out.
  const overviewMeta = options.mcp
    ? `\n    meta: { mcp: { name: 'overview', description: 'List what this API exposes: name, status and available endpoints.' } },`
    : ''
  const healthMeta = options.mcp
    ? `\n    meta: { mcp: { name: 'health', description: 'Liveness check — returns ok and the current request id.' } },`
    : ''
  return `import { ctx } from '@basaltkit/core'
import { route } from '@basaltkit/fastify'

export const appRoutes = [
  // Friendly index so \`GET /\` is never a bare 404 — lists what the API exposes.
  route({
    method: 'GET',
    url: '/',${overviewMeta}
    async handler() {
      return {
        name: '${options.name}',
        status: 'ok',
        endpoints: [${endpoints.join(', ')}],
      }
    },
  }),
  route({
    method: 'GET',
    url: '/health',${healthMeta}
    async handler() {
      return { ok: true, requestId: ctx().requestId${
        options.tenancy ? ', tenant: ctx().tenant?.id ?? null' : ''
      } }
    },
  }),
]
`
}

export function serverTs(): string {
  return `import { FASTIFY } from '@basaltkit/fastify'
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
    if (diagnosis) console.error('Cannot start: ' + diagnosis.cause + '\\nFix: ' + diagnosis.fix)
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
`
}

/**
 * `pnpm dev` entrypoint. Loads `.env` (when present) with `node --env-file`
 * semantics — an exported variable wins, the file only fills in what is
 * missing — and opts into NODE_ENV=development (dev secret defaults, pretty
 * logs) unless NODE_ENV is already set, then starts the server. Kept out of
 * server.ts on purpose: `pnpm start` runs the compiled server, which loads
 * `.env` through `--env-file-if-exists` but never opts into development — an
 * unset NODE_ENV counts as production, so secrets are required (fail-closed).
 */
export function devTs(): string {
  return `// Development entrypoint (\`pnpm dev\`). \`pnpm start\` runs the compiled server,
// where an unset NODE_ENV counts as production: secrets are then required.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Development loads .env (when present) like \`node --env-file=.env\`: a variable
// already exported in your shell still wins, the file only fills in what is
// missing. Only development opts into NODE_ENV=development, below.
const envFile = fileURLToPath(new URL('../.env', import.meta.url))
if (existsSync(envFile)) process.loadEnvFile(envFile)

process.env['NODE_ENV'] ??= 'development'
await import('./server.js')
`
}



/**
 * The models each `@basaltkit/<domain>-prisma` package needs, copied VERBATIM
 * from that package's reference `prisma/schema.prisma` — the same blocks
 * `basalt prisma:sync` merges into an existing schema. The scaffold ships the
 * merged result so a new app can run `prisma migrate dev` straight away;
 * `tests/prisma.test.ts` fails if a package's reference schema drifts from the
 * copy here.
 */
export const PRISMA_MODELS: Readonly<Record<'tenancy' | 'auth' | 'teams' | 'subscriptions' | 'permissions', string>> = {
  tenancy: `model Tenant {
  id      String         @id
  // The open tenant record ({ id, ...anything }) as JSON — attach whatever
  // per-tenant fields you like; they round-trip unchanged.
  data    Json
  domains TenantDomain[]

  @@map("tenants")
}

model TenantDomain {
  domain            String    @id
  tenantId          String
  // Custom-domain verification (PrismaDomainStore). A row with a NULL token
  // mirrors \`tenant.domains\` and is written by PrismaTenantSource; a row with a
  // token is a CustomDomains claim, which the source never deletes, and which
  // only resolves a request once \`verified\` is true.
  verificationToken String?
  verified          Boolean   @default(true)
  createdAt         DateTime  @default(now())
  verifiedAt        DateTime?
  tenant            Tenant    @relation(fields: [tenantId], references: [id], onDelete: Cascade)

  @@index([tenantId])
  @@map("tenant_domains")
}`,
  auth: `model AuthUser {
  id            String  @id
  email         String  @unique
  passwordHash  String
  emailVerified Boolean @default(false)

  @@map("auth_users")
}

model AuthSession {
  id         String    @id
  userId     String
  expiresAt  DateTime
  /// Last use, for the idle timeout (trackSessionActivity: true).
  lastSeenAt DateTime?

  @@index([userId])
  @@map("auth_sessions")
}

model AuthRefreshToken {
  token     String    @id
  familyId  String
  userId    String
  expiresAt DateTime
  usedAt    DateTime?

  @@index([familyId])
  @@index([userId])
  @@map("auth_refresh_tokens")
}

model AuthToken {
  token     String    @id
  userId    String
  purpose   String
  expiresAt DateTime
  usedAt    DateTime?

  @@index([userId, purpose])
  @@map("auth_tokens")
}

model AuthApiKey {
  id         String    @id
  name       String
  prefix     String
  hash       String    @unique
  tenantId   String?
  userId     String?
  scopes     String[]
  createdAt  DateTime
  expiresAt  DateTime?
  lastUsedAt DateTime?
  revokedAt  DateTime?
  // 3.0: API key lifecycle (migration \`add_api_key_lifecycle\`).
  serviceId             String?
  previousHash          String?   @unique
  previousHashExpiresAt DateTime?
  rotatedAt             DateTime?
  allowedIps            String[]  @default([])
  meta                  Json?

  @@index([tenantId])
  @@index([userId])
  @@index([serviceId])
  @@map("auth_api_keys")
}

model AuthMfa {
  userId        String   @id
  secret        String
  enabled       Boolean  @default(false)
  recoveryCodes String[]
  lastUsedStep  Int?

  @@map("auth_mfa")
}

model AuthTokenVersion {
  userId  String @id
  version Int    @default(0)

  @@map("auth_token_versions")
}

model AuthAccountLink {
  // SHA-256 (hex) of provider + NUL + subject — the natural key hashed so the
  // primary key stays short on MySQL (an OIDC \`sub\` may be 255 characters).
  id        String   @id
  provider  String
  subject   String
  userId    String
  email     String
  createdAt DateTime

  @@index([userId])
  @@map("auth_account_links")
}

model AuthPasskey {
  // SHA-256 (hex) of the credential id (credential ids reach 1 023 bytes).
  id           String    @id
  credentialId String
  userId       String
  publicKey    String
  counter      BigInt
  transports   String?
  deviceName   String?
  createdAt    DateTime
  lastUsedAt   DateTime?

  @@index([userId])
  @@map("auth_passkeys")
}`,
  teams: `model TeamMembership {
  tenantId  String
  userId    String
  role      String
  createdAt DateTime

  @@id([tenantId, userId])
  @@map("team_memberships")
}

model TeamInvitation {
  id         String    @id
  tenantId   String
  email      String
  role       String
  token      String    @unique
  invitedBy  String?
  expiresAt  DateTime
  acceptedAt DateTime?
  revokedAt  DateTime?

  @@index([tenantId, email])
  @@map("team_invitations")
}`,
  // The three AccessStore models of @basaltkit/permissions-prisma (the durable
  // temporary-grant / delegation stores are not wired by the scaffold).
  permissions: `model PermUserRole {
  scope  String
  userId String
  role   String

  @@id([scope, userId, role])
  @@map("perm_user_roles")
}

model PermUserPermission {
  scope      String
  userId     String
  permission String

  @@id([scope, userId, permission])
  @@map("perm_user_permissions")
}

model PermRolePermission {
  scope      String
  role       String
  permission String

  @@id([scope, role, permission])
  @@map("perm_role_permissions")
}`,
  subscriptions: `model Subscription {
  billableId        String    @id
  plan              String
  period            String
  status            String
  trialEndsAt       DateTime?
  cancelAtPeriodEnd Boolean?
  canceledAt        DateTime?
  gatewayRef        String?
  pendingPlan       String?
  pendingPeriod     String?

  @@map("subscriptions")
}

model UsageCounter {
  billableId String
  feature    String
  periodKey  String
  value      Int    @default(0)

  @@id([billableId, feature, periodKey])
  @@map("usage_counters")
}

model WebhookEvent {
  id     String   @id
  seenAt DateTime @default(now())

  @@map("webhook_events")
}`,
}

/**
 * `prisma/schema.prisma` — the datasource, the client generator, the models of
 * every Basalt domain this app enables, and the app's own first model.
 *
 * Prisma 7 no longer takes the connection URL here (prisma.config.ts does), and
 * the client needs an explicit `output`; src/db.ts imports it from there.
 */
export function prismaSchema(options: ProjectOptions): string {
  const domains: string[] = []
  if (options.tenancy) domains.push(PRISMA_MODELS.tenancy)
  if (options.auth) domains.push(PRISMA_MODELS.auth)
  if (enforcesMembership(options)) domains.push(PRISMA_MODELS.teams)
  if (options.billing) domains.push(PRISMA_MODELS.subscriptions)

  return `// Prisma schema for ${options.name}.
//
// The blocks below the header are the reference models of the @basaltkit/*-prisma
// packages this app uses — exactly what \`basalt prisma:sync\` merges. Add another
// Basalt domain later by installing its \`*-prisma\` package and running
// \`pnpm basalt prisma:sync\` (with --cli), then \`pnpm db:migrate\`.
//
// Apply changes with \`pnpm db:migrate\` (\`prisma migrate dev\`) — never
// \`prisma db push\`: push writes no _prisma_migrations table, and src/app.ts
// boots with prismaPlugin({ assertMigrated: true }), which requires it.

generator client {
  provider = "prisma-client-js"
  // Outside src/ on purpose: src/db.ts imports it as \`#db/client.js\` (the
  // package.json "imports" alias), which resolves from src/ and dist/src/ alike.
  output   = "../generated/prisma"
}

datasource db {
  // The URL lives in prisma.config.ts (Prisma 7) — and in src/env.ts for the app.
  provider = "postgresql"
}
${domains.map((block) => `\n${block}\n`).join('')}
// ---------------------------------------------------------------------------
// Your models.${
    options.tenancy
      ? ` \`tenantId\` is the column tenancyExtension() (src/db.ts)
// forces onto every query and every write, so keep it on everything a tenant
// owns — and make cross-model foreign keys composite (@@unique([tenantId, id])
// on the target) so the database refuses a cross-tenant link too.`
      : ''
  }

model Project {
  id        String   @id @default(uuid())${options.tenancy ? '\n  tenantId  String' : ''}
  name      String
  createdAt DateTime @default(now())
${options.tenancy ? '\n  @@index([tenantId])\n  @@unique([tenantId, id])' : ''}
  @@map("projects")
}
`
}

/**
 * `prisma.config.ts` — Prisma 7 reads the connection URL (and the seed command)
 * from here instead of from schema.prisma. It applies the SAME precedence as
 * src/env.ts: the app-prefixed name first, the bare `DATABASE_URL` only as a
 * fallback, so the CLI and the running app can never mean different databases.
 */
export function prismaConfigTs(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `import { loadEnvFile } from 'node:process'
import { defineConfig } from 'prisma/config'

// Prisma loads no .env for you. Like the app's dev entrypoints (src/dev.ts,
// bin/basalt.ts) this mirrors \`node --env-file=.env\`: a variable already
// exported in your shell still wins, the file only fills in what is missing.
try {
  loadEnvFile('.env')
} catch {
  // No .env file — the variables come from the environment.
}

export default defineConfig({
  schema: 'prisma/schema.prisma',${
    options.tenancy
      ? `
  // Run by \`prisma db seed\` (\`pnpm db:seed\`), with the .env loaded above.
  migrations: { seed: 'tsx prisma/seed.ts' },`
      : ''
  }
  datasource: {
    // ${prefix}_DATABASE_URL first, bare DATABASE_URL only as a fallback: a
    // stray DATABASE_URL from another project must never decide which database
    // gets migrated.
    url: process.env['${prefix}_DATABASE_URL'] ?? process.env['DATABASE_URL'] ?? '',
  },
})
`
}

/**
 * `src/db.ts` — the Prisma client(s). Two bindings on purpose: the unscoped
 * `prisma` for the framework stores (they key their own rows and run outside a
 * tenant context) and, with tenancy, the `db` client the whole application uses,
 * where every query is filtered by the request's tenant.
 */
export function dbTs(options: ProjectOptions): string {
  return `import { PrismaPg } from '@prisma/adapter-pg'${
    options.tenancy ? `\nimport { tenancyExtension } from '@basaltkit/prisma'` : ''
  }
// The generated client (./generated/prisma), through the package.json
// "imports" alias — the same specifier works under tsx and from dist/.
import { PrismaClient } from '#db/client.js'
import { env } from './env.js'

/**
 * The base client. Prisma 7 talks to PostgreSQL through a driver adapter, so the
 * connection string is passed here; prisma.config.ts hands the CLI the same one.
 *
 * ${
   options.tenancy
     ? `This client is NOT tenant-scoped: the framework stores (auth, tenancy,
 * teams, …) read and write their own tables, keyed by their own columns, and do
 * it before a tenant is known (a login has no tenant yet). Application code
 * should use \`db\` below — or \`db<PrismaClient>()\` from @basaltkit/prisma.`
     : `Application code can also reach it with \`db<PrismaClient>()\` from
 * @basaltkit/prisma, which returns the client registered by prismaPlugin.`
 }
 */
export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
})
${
  options.tenancy
    ? `
/**
 * The application client: tenancyExtension() forces the current tenant's
 * \`tenantId\` onto every read, stamps it onto every write, and fails closed
 * (MissingTenantError) when there is no tenant in context — application code
 * cannot forget the filter. src/app.ts registers it with prismaPlugin, so
 * \`db<PrismaClient>()\` inside a handler returns this one.
 */
export const db = prisma.$extends(tenancyExtension())
`
    : `
/** Registered by prismaPlugin in src/app.ts. */
export const db = prisma
`
}`
}

/**
 * `prisma/seed.ts` — creates the `demo` tenant the scaffolded resolvers expect
 * (`x-tenant-id: demo`, `demo.localhost`). Runs from `pnpm db:seed`
 * (`prisma db seed`, the command prisma.config.ts declares) — Prisma 7's
 * `migrate dev` does not run it.
 */
export function prismaSeedTs(options: ProjectOptions): string {
  return `import { prismaTenantSource } from '@basaltkit/tenancy-prisma'
import { prisma } from '../src/db.js'

// The demo tenant the header and subdomain resolvers look for out of the box.
// \`save\` is an upsert, so re-seeding is safe. Tenants are open records: add
// whatever per-tenant fields you like — they round-trip unchanged.
const tenants = prismaTenantSource(prisma)
await tenants.save({ id: 'demo', name: 'Demo Tenant' })
console.log('Seeded tenant "demo" for ${options.name}.')

await prisma.$disconnect()
`
}

export function appTest(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  // With a database the app cannot boot without one: src/env.ts requires
  // DATABASE_URL and prismaPlugin({ assertMigrated: true }) checks the schema.
  // So the suite is gated on a configured database and imports src/app.ts
  // lazily — an eager import would throw at module load instead of skipping.
  return `import { describe, expect, it } from 'vitest'
import { FASTIFY } from '@basaltkit/fastify'
${
  options.prisma
    ? `
// Needs a migrated database: set ${prefix}_DATABASE_URL (see .env.example), then
// \`pnpm db:migrate${options.tenancy ? ' && pnpm db:seed' : ''}\`. Without one the suite skips instead of failing.
const database = process.env['${prefix}_DATABASE_URL'] ?? process.env['DATABASE_URL']

describe.skipIf(!database)('app', () => {
  it('boots and responds on /health', async () => {
    const { buildApp } = await import('../src/app.js')
    const app = await buildApp({ logLevel: 'silent' }).boot()`
    : `import { buildApp } from '../src/app.js'

describe('app', () => {
  it('boots and responds on /health', async () => {
    const app = await buildApp({ logLevel: 'silent' }).boot()`
}
    const server = app.container.get(FASTIFY)

    const index = await server.inject({ method: 'GET', url: '/' })
    expect(index.statusCode).toBe(200)
    expect(index.json().name).toBe('${options.name}')

    const response = await server.inject({ method: 'GET', url: '/health' })
    expect(response.statusCode).toBe(200)
    expect(response.json().ok).toBe(true)${
      options.tenancy
        ? `

    const tenant = await server.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-tenant-id': 'demo' },
    })
    expect(tenant.json().tenant).toBe('demo')`
        : ''
    }
    await app.shutdown()
  })
})
`
}

export function readme(options: ProjectOptions): string {
  const features = [
    'typed routes with Zod validation',
    options.tenancy ? 'structured logging with request/tenant context' : 'structured logging with request context',
    'typed domain events',
    ...(options.prisma
      ? [
          options.tenancy
            ? 'PostgreSQL persistence through Prisma (migrations + tenant-scoped client)'
            : 'PostgreSQL persistence through Prisma (migrations + application client)',
        ]
      : []),
    ...(options.tenancy ? ['multi-tenancy (header + subdomain resolvers)'] : []),
    ...(options.auth ? ['authentication (register/login/refresh/me)'] : []),
    ...(options.billing ? ['subscriptions with plans and feature limits'] : []),
    ...(options.ui ? ['web UI (React + shadcn/ui on @basaltkit/admin-shadcn + @basaltkit/sdk)'] : []),
    ...(options.cli ? ['`basalt` CLI with code generators (`make:*`) and built-in commands'] : []),
    ...(options.mcp ? ['MCP server — read-only routes exposed as AI-agent tools at `/mcp`'] : []),
  ]
  return `# ${options.name}

A SaaS app scaffolded with [Basalt](https://github.com/basaltkit/basalt).

Included: ${features.join(' · ')}.

## Getting started

\`\`\`bash
pnpm install${
    options.prisma
      ? `
# start PostgreSQL — .env points ${envPrefix(options.name)}_DATABASE_URL at localhost:5432 — then
pnpm db:migrate # create the ${schemaMode(options) ? 'central plane' : 'tables'}${schemaMode(options) ? `
pnpm basalt tenant:migration:new init      # the tenant plane's first migration
pnpm basalt tenant:create demo --name=Demo # its own schema, on demo.localhost` : options.tenancy ? `
pnpm db:seed    # the 'demo' tenant the resolvers expect` : ''}`
      : ''
  }
pnpm dev        # API on http://localhost:3000
pnpm test
\`\`\`
${
  options.prisma && schemaMode(options)
    ? schemaReadmeDatabase()
    : options.prisma
    ? `
## Database

PostgreSQL through [Prisma](https://www.prisma.io). \`prisma/schema.prisma\` holds
the models this app needs — the reference models of the \`@basaltkit/*-prisma\`
packages it uses, plus your own \`Project\` at the end.

\`\`\`bash
pnpm db:migrate --name <change>  # prisma migrate dev — writes AND applies a migration (asks for a name without --name)${
        options.tenancy
          ? `
pnpm db:seed        # prisma db seed — the 'demo' tenant the resolvers expect`
          : ''
      }
pnpm db:generate    # prisma generate — refresh generated/prisma after a schema change (also runs on install; migrate dev does not)
pnpm db:deploy      # prisma migrate deploy — apply pending migrations in production
\`\`\`

**Never use \`prisma db push\` on this project.** \`src/app.ts\` boots with
\`prismaPlugin({ client: db, assertMigrated: true })\`, which refuses to start
unless the database it reached has the \`_prisma_migrations\` table — the one
\`migrate dev\` / \`migrate deploy\` write and \`db push\` does not. That check is
what turns "wrong \`DATABASE_URL\`" (a shell that exported another project's, a
typo in the database name) into a boot error naming the database and host,
instead of a 500 on the first request that touches a missing table.

\`src/db.ts\` exports two clients:

- \`prisma\` — unscoped. The framework stores (auth${options.tenancy ? ', tenancy' : ''}${
        enforcesMembership(options) ? ', teams' : ''
      }${options.billing ? ', subscriptions' : ''}) use it: they key
  their own tables and run before a tenant is known.${
    options.tenancy
      ? `
- \`db\` — \`prisma.$extends(tenancyExtension())\`. Registered with \`prismaPlugin\`,
  so \`db<PrismaClient>()\` inside a handler returns a client that filters every
  read by the request's tenant, stamps every write, and throws instead of running
  unscoped. Keep \`tenantId\` on every model a tenant owns.`
      : ''
  }
${
  options.cli
    ? `
Adding another Basalt domain later (audit, comments, notifications, …): install
its \`@basaltkit/<domain>-prisma\` package, run \`pnpm basalt prisma:sync\` to merge
its models into the schema, then \`pnpm db:migrate\`.
`
    : `
Adding another Basalt domain later (audit, comments, notifications, …): install
its \`@basaltkit/<domain>-prisma\` package, copy the models from its
\`schema.prisma\` into yours, then \`pnpm db:migrate\`. (With the \`basalt\` CLI —
scaffold with \`--cli\` — \`pnpm basalt prisma:sync\` does the merge for you.)
`
}
\`pnpm test\` skips the generated suite when no database is configured.
`
    : ''
}
## Environment

\`src/env.ts\` validates \`process.env\`. For development, ${
    options.cli ? '`pnpm dev` and `pnpm basalt` load' : '`pnpm dev` loads'
  } \`.env\`
automatically — create-basalt wrote one for you: git-ignored, with local
values${options.auth ? ' and a generated secret' : ''}. \`.env.example\` is its committed template.
\`pnpm start\` (production, \`${PRODUCTION_ENTRY}\`) loads \`.env\` too when it exists
(\`node --env-file-if-exists\`), but the file sets no \`NODE_ENV\`: unset, it counts
as production, so the secrets are required. Variables the platform exports —
Docker, systemd, \`@basaltkit/deploy\` — always win over the file.

The variables are **app-prefixed**: \`${envPrefix(options.name)}_PORT\`,
\`${envPrefix(options.name)}_HOST\`, \`${envPrefix(options.name)}_LOG_LEVEL\`${
    options.auth ? `, \`${envPrefix(options.name)}_APP_SECRET\`` : ''
  }${
    options.prisma ? `, \`${envPrefix(options.name)}_DATABASE_URL\`` : ''
  }. \`NODE_ENV\` is never prefixed.

Why: **loading \`.env\` (like \`--env-file\`) never overrides a variable that is
already exported.** In a shell where another project exported \`DATABASE_URL\`
(or \`PORT\`), an app reading the generic name boots against THAT value and only fails on the first request
that touches it. \`src/env.ts\` therefore passes \`prefix: '${envPrefix(options.name)}'\` to
\`defineEnv\`: each variable is read as \`${envPrefix(options.name)}_<NAME>\` first and
**falls back** to the bare \`<NAME>\`, so a deployment that already exports the
generic names keeps booting while a stray one in your shell loses.${
    options.prisma
      ? ` That is
exactly how \`DATABASE_URL\` is read here (\`${envPrefix(options.name)}_DATABASE_URL\` first), and
\`prisma.config.ts\` applies the same precedence — so \`pnpm db:migrate\` and the
running app can never mean two different databases.`
      : ` Add a
database and \`DATABASE_URL\` is read as \`${envPrefix(options.name)}_DATABASE_URL\`.`
  }

To drop the fallback entirely (prefixed names only), write
\`prefix: { value: '${envPrefix(options.name)}', fallback: false }\`. When in doubt about what
your shell exports: \`env | grep DATABASE_URL\`.

## Build & ship

\`\`\`bash
pnpm build          # tsc -p tsconfig.build.json → dist/ (src only)
pnpm start          # ${START_SCRIPT} — no tsx at runtime
pnpm start:dev      # the server from source with tsx, without building
docker build -t ${options.name} .   # the Dockerfile: build stage + plain-node runtime
\`\`\`

\`pnpm start\` runs the compiled server, so build first. The \`Dockerfile\` (also
what \`basalt publish dockerfile\` writes) installs, ${options.prisma ? 'generates the Prisma client, ' : ''}builds, drops the
devDependencies and runs ${PRODUCTION_ENTRY} as the \`node\` user, with a
\`HEALTHCHECK\` on \`/health\`. Pass the configuration as environment variables${
    options.prisma ? ', and apply migrations (\`pnpm db:deploy\`) before rolling out — the image does not run them' : ''
  }.${
    options.prisma
      ? ` The Prisma client is generated into \`generated/prisma\` (outside \`src/\`) and
imported as \`#db/client.js\` through the package.json \`imports\` alias, so the same
import works under tsx and from \`dist/\`.`
      : ''
  }

## Keeping it up to date

\`\`\`bash
pnpm basalt update          # dependencies → latest (framework always; third-party within its major)
pnpm basalt update --dry    # preview the table, write nothing
pnpm basalt add ui          # add a feature later: ui, cli, mcp
pnpm basalt doctor          # Node, package manager, versions, env and Prisma checks
\`\`\`

\`.basalt/project.json\` records what create-basalt generated (options and file
hashes) — commit it: \`add\` and \`update\` use it to tell untouched template
files from the ones you edited.
${options.cli ? readmeCliSection(options) : ''}${options.ui ? readmeUiSection(options) : ''}${
    options.mcp ? readmeMcpSection(options) : ''
  }`
}

/** README section for the \`basalt\` CLI (also appended by \`create-basalt add cli\`). */
export function readmeCliSection(_options: ProjectOptions): string {
  return `
## The \`basalt\` CLI

\`\`\`bash
pnpm basalt list                    # available commands
pnpm basalt routes                  # registered HTTP routes
pnpm basalt make:resource Project   # schema → repository → service → plugin → routes → test
pnpm basalt make:service Project    # a single artifact (--force to overwrite)
\`\`\`

Generated resources land in \`src/modules/<name>/\`. Register the generated
plugin in \`src/app.ts\` to wire it up.

With pnpm 11, \`pnpm basalt …\` first verifies dependencies
(\`verifyDepsBeforeRun\`, default \`install\`): when any workspace project is out
of sync it runs \`pnpm install\` — network included — before the command. To
run the CLI without that check, call it directly:

\`\`\`bash
node_modules/.bin/tsx bin/basalt.ts make:resource Project
\`\`\`

or set \`verifyDepsBeforeRun: warn\` in \`pnpm-workspace.yaml\` (a conscious
choice: you then run \`pnpm install\` yourself after dependency changes).
`
}

/** README section for the web/ frontend (also appended by \`create-basalt add ui\`). */
export function readmeUiSection(options: ProjectOptions): string {
  return `
## Web UI

\`\`\`bash
pnpm dev        # terminal 1 — API on :3000
pnpm dev:web    # terminal 2 — UI on http://localhost:5180 (pnpm --filter ${options.name}-web dev)
\`\`\`

Open <http://localhost:5180>. The Vite dev server proxies \`/api\` to the API,
so there is no CORS to configure${options.auth ? '. Register, then sign in' : ''}.
`
}

/** README section for the MCP server (also appended by \`create-basalt add mcp\`). */
export function readmeMcpSection(_options: ProjectOptions): string {
  return `
## MCP server

Read-only routes marked with \`meta.mcp\` in \`src/routes.ts\` (the overview and
health endpoints) are exposed as [Model Context Protocol](https://modelcontextprotocol.io)
tools over HTTP at \`POST /mcp\`. Point any MCP client at it:

\`\`\`bash
# list the tools
curl -s localhost:3000/mcp -H 'content-type: application/json' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
\`\`\`

Tool calls run through the same neutral pipeline as HTTP, so validation, tenancy
and auth apply unchanged. Add \`meta: { mcp: true }\` to any route to expose it —
keep mutations and auth flows off unless an agent should really call them.

### AI dev tools

This project is also wired for AI-assisted development. \`.mcp.json\` registers the
**dev-only** \`basalt-ai-mcp\` bridge (a \`devDependency\` — never shipped in your
app's runtime) with MCP clients such as Claude Code and Claude Desktop. It exposes
\`basalt_analyze\`, \`basalt_doctor\`, \`basalt_plan\`, \`basalt_review\` and
\`basalt_make\` (preview by default, writes confined to this project) plus workflow
prompts. Claude Code picks up \`.mcp.json\` automatically; for Claude Desktop add the
same server to its config with \`--cwd=<absolute project path>\`.
`
}

/**
 * A Claude Code / generic MCP client config that registers the dev-only
 * `basalt-ai-mcp` bridge for this project. Claude Code reads `.mcp.json` at the
 * project root automatically; Claude Desktop uses the same server entry.
 */
export function mcpJson(_options: ProjectOptions): string {
  return `${JSON.stringify(
    {
      mcpServers: {
        'basalt-ai': {
          command: 'npx',
          args: ['-y', '@basaltkit/ai-mcp', '--cwd=.'],
        },
      },
    },
    null,
    2,
  )}\n`
}

/**
 * Keeps secrets and local state out of Docker build contexts, so a
 * `COPY . .` can never bake `.env` or private keys into an image layer. Every
 * rule is `**`-prefixed: .dockerignore patterns are anchored at the context
 * root, so a bare `.env` or `*.pem` would still let `prisma/.env` or
 * `certs/server.key` through.
 */
export function dockerignore(): string {
  return DOCKERIGNORE
}

/**
 * The C4 owner label `@basaltkit/deploy` names everything with
 * (`[a-z][a-z0-9-]{1,30}`), from the package name.
 */
export function deployAppName(name: string): string {
  // Trimmed in linear time: an anchored `-+$` regex backtracks on long runs of '-'.
  const base = name.replace(/^@[^/]+\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
  let start = 0
  while (start < base.length && !((base[start] as string) >= 'a' && (base[start] as string) <= 'z')) start++
  let end = Math.min(base.length, start + 31)
  while (end > start && base[end - 1] === '-') end--
  const slug = base.slice(start, end)
  return /^[a-z][a-z0-9-]{1,30}$/.test(slug) ? slug : 'app'
}

/**
 * `deploy.config.ts` (RFC 0007 §3): what `basalt-deploy init` writes for this
 * scaffold — PM2 behind Apache, a dedicated Postgres when the app has one, the
 * compiled build, the app's own secret generated on the server. Typed by
 * src/env.ts. The domain is the one thing to change.
 */
export function deployConfigTs(options: ProjectOptions): string {
  const app = deployAppName(options.name)
  const helpers = ['apache', 'defineDeploy', ...(options.prisma ? ['dockerInfra'] : []), 'pm2', ...(options.auth ? ['secret'] : [])]
  const schema = schemaMode(options)
  const prismaConfigs = schema ? `['prisma.config.ts', 'prisma/tenants/prisma.config.ts']` : `['prisma.config.ts']`
  const build = [...(options.prisma ? [`prisma: ${prismaConfigs}`] : []), `script: 'build'`, ...(options.ui ? [`web: 'web'`] : [])]
  return `/**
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
import { ${helpers.join(', ')} } from '@basaltkit/deploy'

export default defineDeploy<typeof env>({
  app: '${app}',
  domain: '${app}.example.com', // the domain the app answers on${schema ? `
  tenants: 'subdomain', // <tenant>.<domain>: the wildcard certificate is checked too` : ''}

  env: {
    schema: 'src/env.ts',
    fixed: { NODE_ENV: 'production', HOST: '127.0.0.1'${schema ? `, APP_BASE_HOST: '${app}.example.com'` : ''} },${options.auth ? `
    generate: { APP_SECRET: secret(32) },` : ''}
  },${options.prisma ? `
  infra: dockerInfra('${app}', { redis: false }),` : ''}
  build: { ${build.join(', ')} },${options.prisma ? `
  migrate: { central: true${schema ? ', tenants: true' : ''} },` : ''}

  runtime: pm2(),
  proxy: apache(),
  health: { path: '/health' },
})
`
}

export function gitignore(options: ProjectOptions): string {
  return `node_modules/
dist/
.env
.env.*
!.env.example
*.log
# @basaltkit/deploy: its state before \`install\` and database dumps — never committed.
/.basalt/
/backups/
${
  options.prisma
    ? `# Generated by \`prisma generate\` (runs on install) — never edit or commit it.
generated/
`
    : ''
}`
}

/**
 * pnpm settings: esbuild's build script is required by tsx; with --prisma,
 * the Prisma CLI's build scripts (prisma, @prisma/engines) are approved too — pnpm 11 fails
 * the install on an unapproved build;
 * msgpackr-extract (optional native accelerator via BullMQ) is declined —
 * msgpackr falls back to pure JS. With --ui, `web` is a workspace member so
 * its own dependencies resolve.
 *
 * pnpm 11 notes (BK-002), spelled out in the file because both bite silently:
 * `minimumReleaseAgeExclude` is evaluated first-match-wins BY PACKAGE NAME, so
 * per-version exclusions of one package must be a single `||` union entry; and
 * `verifyDepsBeforeRun` defaults to `install`, so any `pnpm <script>` may run
 * `pnpm install` first — `warn` is offered commented out, never set for you.
 */
export function pnpmWorkspaceYaml(options: ProjectOptions): string {
  return `${
    options.ui
      ? `packages:
  - web
`
      : ''
  }allowBuilds:
  esbuild: true
  msgpackr-extract: false${
    options.prisma
      ? `
  # The Prisma CLI's install scripts fetch its engines; pnpm 11 refuses to finish
  # an install (ERR_PNPM_IGNORED_BUILDS) while a dependency's build is unapproved.
  '@prisma/engines': true
  prisma: true`
      : ''
  }
# @basaltkit/* releases in lockstep, often within hours — exclude the scope (and
# create-basalt, which serves \`pnpm basalt update\`) from pnpm's minimumReleaseAge
# policy so an update is never blocked on a fresh release.
minimumReleaseAgeExclude:
  - '@basaltkit/*'
  - create-basalt
# To let specific versions of ONE package bypass the policy, write ONE entry
# with a \`||\` union. pnpm evaluates this list first match wins by package
# name, so a second '<name>@<version>' entry for the same package is ignored:
#   - '@types/node@22.20.4 || 26.6.2'

# pnpm 11 checks dependencies before every \`pnpm <script>\` / \`pnpm exec\`
# (verifyDepsBeforeRun defaults to \`install\`): when node_modules is out of sync
# with ANY workspace project's manifest, it runs \`pnpm install\` first — network
# and supply-chain checks included. To opt out consciously (you then run
# \`pnpm install\` yourself after dependency changes), uncomment:
# verifyDepsBeforeRun: warn
`
}

/** The README's database section for a schema-per-tenant scaffold (`--tenancy=schema`). */
function schemaReadmeDatabase(): string {
  return `
## Two planes, one schema per tenant

This app follows the [multi-tenant pattern](https://basaltkit-docs.pages.dev/guide/multi-tenant-pattern):

- **The central plane** — \`prisma/schema.prisma\`, the \`public\` schema: the tenant
  register, the staff accounts and their platform roles. Reached on the apex
  (\`APP_BASE_HOST\`, \`localhost\` in development). Migrated with \`pnpm db:migrate\`.
- **The tenant plane** — \`prisma/tenants/schema.prisma\`: one PostgreSQL schema per
  tenant (\`tenant_<id>\`), with its own users, roles and data. Reached on
  \`<tenant>.<APP_BASE_HOST>\`. Each schema is created and migrated when the tenant
  is created (\`onProvision\` in \`src/app.ts\`), and again by \`pnpm basalt tenant:migrate\`.

\`\`\`bash
pnpm db:migrate --name <change>          # a central change: writes AND applies the migration
pnpm basalt tenant:migration:new <name>  # a tenant change: writes prisma/tenants/migrations/<ts>_<name>
pnpm basalt tenant:migrate               # applies the tenant migrations to every tenant
pnpm basalt tenant:create <id> --name=…  # a new tenant: its schema, migrated, its roles seeded
pnpm basalt platform:admin <email>       # an existing central account becomes a platform admin
pnpm basalt tenant:owner <id> <email>    # an existing account of that tenant becomes its owner
pnpm db:generate                         # both clients (also runs on install)
\`\`\`

**Never run \`prisma migrate dev\` with the tenant schema**, and never \`prisma db push\`:
the root \`prisma.config.ts\` reaches only the central models, and \`src/app.ts\`
refuses to boot when a tenant table (\`notes\`) appears in the central database.

In code, go through the two doors in \`src/db.ts\`: \`tenantDb()\` (throws without a
tenant) and \`centralDb()\` (a 404 on a tenant host). Platform routes declare
\`meta: { tenant: 'never' }\` (\`src/platform.ts\`), so they do not exist on a tenant host.

\`tests/isolation.test.ts\` holds the seven isolation tests of the pattern; they
create two throwaway tenants and skip when no database is configured. Keep them
green, and extend test 7 to each module you add.
`
}
