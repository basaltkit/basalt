import { envPrefix, PRISMA_MODELS, type ProjectOptions } from './templates.js'

/**
 * `create-basalt --tenancy=schema` (BK-U07): the canonical two-plane app of the
 * multi-tenant pattern guide — one PostgreSQL schema per tenant, two Prisma
 * schemas and clients, stores over the plane in context, `tenantDb()` /
 * `centralDb()`, platform routes on the apex only, and the seven isolation
 * tests. Every file here was first written and run as a real app against
 * PostgreSQL; `tests/production.test.ts` runs a fresh scaffold end to end.
 */

/** Central plane Prisma config (root): migrates prisma/schema.prisma only. */
export function schemaCentralPrismaConfigTs(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `import { loadEnvFile } from 'node:process'
import { defineConfig } from 'prisma/config'

// The CENTRAL plane's config: \`pnpm db:migrate\` / \`db:deploy\` run here, on
// prisma/schema.prisma only — the tenant tables are not in it, so they can
// never be created in the central database by reflex. The tenant plane has its
// own config (prisma/tenants/prisma.config.ts), run per schema by the app.
//
// Prisma loads no .env for you. Like the app's dev entrypoints (src/dev.ts,
// bin/basalt.ts) this mirrors \`node --env-file=.env\`: a variable already
// exported in your shell still wins, the file only fills in what is missing.
try {
  loadEnvFile('.env')
} catch {
  // No .env file — the variables come from the environment.
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    // ${prefix}_DATABASE_URL first, bare DATABASE_URL only as a fallback: a
    // stray DATABASE_URL from another project must never decide which database
    // gets migrated.
    url: process.env['${prefix}_DATABASE_URL'] ?? process.env['DATABASE_URL'] ?? '',
  },
})
`
}

/** Tenant plane Prisma config, run per schema by the app (prismaMigrator). */
export function schemaTenantPrismaConfigTs(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `import { loadEnvFile } from 'node:process'
import { defineConfig } from 'prisma/config'

// The TENANT plane's config. The app runs \`prisma migrate deploy\` with it for
// one tenant schema at a time (prismaMigrator in src/db.ts), with that
// schema's URL in ${prefix}_DATABASE_URL — so the variable below names a tenant
// schema, never the central one. Do not run \`prisma migrate dev\` with it:
// write tenant migrations with \`pnpm basalt tenant:migration:new <name>\`.
try {
  loadEnvFile('.env')
} catch {
  // No .env file — the variables come from the environment.
}

export default defineConfig({
  // Paths in a config resolve against THIS file's directory.
  schema: 'schema.prisma',
  migrations: { path: 'migrations' },
  datasource: {
    url: process.env['${prefix}_DATABASE_URL'] ?? process.env['DATABASE_URL'] ?? '',
  },
})
`
}

/** `src/db.ts` of a schema-per-tenant app: the central client, the tenant client factory, planeDb and the two doors. */
export function schemaDbTs(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `import { ctx } from '@basaltkit/core'
import { HttpError } from '@basaltkit/fastify'
import { db, pgSchemaClient, prismaMigrator, migrateTenants, tenantClient } from '@basaltkit/prisma'
import { requireTenantId } from '@basaltkit/tenancy'
import { PrismaPg } from '@prisma/adapter-pg'
// Two generated clients, two types: the compiler refuses a tenant model on
// the central client, and the other way round.
import { PrismaClient as CentralClient } from '#central/client.js'
import { PrismaClient as TenantClient } from '#tenant/client.js'
import { env } from './env.js'

export type CentralDb = CentralClient
export type TenantDb = TenantClient

/**
 * The central plane: the tenant register, the staff accounts, platform roles.
 * Import it directly only OUTSIDE a request (a command, a script); a handler
 * goes through \`centralDb()\` below.
 */
export const central = new CentralClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) })

/**
 * The tenant plane's client factory: one client per tenant schema, pinned to
 * it. pgSchemaClient puts the schema on the connection's search_path (a Prisma
 * 7 driver adapter ignores the URL's ?schema= on its own) and fails closed on a
 * URL without one — never the public schema.
 */
export const tenantClientFactory = pgSchemaClient(
  ({ connectionString, schema }) => new TenantClient({ adapter: new PrismaPg({ connectionString, max: 5 }, { schema }) }),
  { fallback: [] },
)

/**
 * The client of the PLANE in context, resolved at every access: a tenant's
 * schema on a tenant host, the central database on the apex. The framework
 * stores that exist in both planes (auth, permissions) are built over it,
 * once, at boot — so staff sign in against \`public.auth_users\` and a tenant's
 * people against \`tenant_<id>.auth_users\`, through the same routes. It THROWS
 * outside any request or command context instead of guessing a plane.
 */
export const planeDb = tenantClient<CentralDb & TenantDb>()

/** The tenant plane. Throws TENANT_REQUIRED when no tenant resolved. */
export function tenantDb(): TenantDb {
  requireTenantId()
  return db<TenantDb>()
}

/**
 * The central plane — and a 404 when the request resolved a tenant. A route
 * marked \`tenant: 'never'\` is already 404 on a tenant host; this closes the
 * data path too, for the route that forgot the mark.
 */
export function centralDb(): CentralDb {
  if (ctx().tenant) throw new HttpError(404, 'NOT_FOUND', 'Not found.')
  return central
}

/**
 * Brings one tenant's schema up to date (CREATE SCHEMA IF NOT EXISTS, then
 * \`prisma migrate deploy\` with prisma/tenants/prisma.config.ts). Throws when it
 * fails: provisioning must not mark a tenant ready without its tables.
 */
export async function migrateTenantSchema(tenantId: string): Promise<void> {
  const [result] = await migrateTenants({
    tenants: [tenantId],
    target: { mode: 'schema', url: env.DATABASE_URL, provision: central },
    // envKey: the tenant config reads ${prefix}_DATABASE_URL first, so the
    // tenant's URL must be in it too — or it would migrate the central schema.
    migrate: prismaMigrator({ configPath: './prisma/tenants/prisma.config.ts', envKey: '${prefix}_DATABASE_URL' }),
  })
  if (!result?.ok) throw new Error(\`Tenant "\${tenantId}": migrating its schema failed — \${result?.error ?? 'no result'}\`)
}
`
}

/** `src/app.ts` of a schema-per-tenant app. */
export function schemaAppTs(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `import { createApp } from '@basaltkit/core'
import { authPlugin, authRoutes, mfaRoutes, tenantBoundTokens } from '@basaltkit/auth'
import { prismaAuthStores } from '@basaltkit/auth-prisma'
import { commandsPlugin, type CommandDefinition } from '@basaltkit/cli'
import { configPlugin } from '@basaltkit/config'
import { eventsPlugin } from '@basaltkit/events'
import { fastifyPlugin, securityPlugin } from '@basaltkit/fastify'
import { loggerPlugin, type LogLevel } from '@basaltkit/logger'
import { permissionsPlugin } from '@basaltkit/permissions'
import { prismaAccessStore } from '@basaltkit/permissions-prisma'
import { prismaPlugin, tenantMigrationNewCommand } from '@basaltkit/prisma'
import { headerResolver, subdomainResolver, tenancyPlugin } from '@basaltkit/tenancy'
import { prismaTenantSource } from '@basaltkit/tenancy-prisma'
import { central, migrateTenantSchema, planeDb, tenantClientFactory, type CentralDb, type TenantDb } from './db.js'
import { env } from './env.js'
import { platformAdminCommand, platformRoutes, seedTenantRoles, tenantOwnerCommand } from './platform.js'
import { appRoutes } from './routes.js'
import { isTenantIdAllowed, RESERVED_SLUGS } from './tenancy/reserved.js'

/** Both planes: staff on the apex, each tenant's people in its own schema. */
const authStores = prismaAuthStores(planeDb)
const access = prismaAccessStore(planeDb).store

export interface BuildAppOptions {
  logLevel?: LogLevel
  pretty?: boolean
  /** Dev/CLI commands (make:*, ai:*, prisma:sync) — passed ONLY by bin/basalt.ts. */
  commands?: CommandDefinition[]
}

export function buildApp(options: BuildAppOptions = {}) {
  return createApp({
    plugins: [
      configPlugin({ app: { name: '${options.name}' } }),
      loggerPlugin({ level: options.logLevel ?? 'info', ...(options.pretty ? { pretty: true } : {}) }),
      eventsPlugin(),
      securityPlugin({
        // Secure response headers are on by default, and so is a global per-IP
        // rate limit (auth routes add their own stricter budget).
        rateLimit: { limit: 120, windowMs: 60_000 },
      }),
      // The union: db() is the central client on the apex, a tenant's on its host.
      prismaPlugin<CentralDb | TenantDb>({
        // No tenant in context (the apex, a command): db() is the central client.
        client: central,
        // A tenant in context: db() is that tenant's schema, from a pool.
        schemaPerTenant: { url: env.DATABASE_URL, createClient: tenantClientFactory },
        destroy: (client) => client.$disconnect(),
        assertMigrated: {
          tables: ['tenants', 'tenant_domains', 'auth_users'],
          // A tenant table in the central database means a migration ran
          // against the wrong plane: refuse to boot (PRISMA_PLANE_MIXED).
          forbiddenTables: ['notes'],
        },
      }),
      // Before authPlugin: the tenant is resolved when a token is checked.
      tenancyPlugin({
        source: prismaTenantSource(central),
        resolvers: [
          // <tenant>.<APP_BASE_HOST> — authoritative: an unknown subdomain is a 404.
          subdomainResolver({ base: env.APP_BASE_HOST, exclude: [...RESERVED_SLUGS] }),
          // x-tenant-id lets a TEST pick a tenant without DNS — and would let
          // any client pick any tenant, so it exists only under NODE_ENV=test.
          ...(env.NODE_ENV === 'test' ? [headerResolver()] : []),
        ],
        // Every route needs a tenant unless it says otherwise (meta.tenant).
        required: true,
        validateTenantId: isTenantIdAllowed,
        canonicalDomain: (tenant) => \`\${tenant.id}.\${env.APP_BASE_HOST}\`,
        // A new tenant: its schema, migrated, and its roles — before anyone can reach it.
        onProvision: async (tenant) => {
          await migrateTenantSchema(tenant.id)
          await seedTenantRoles(access, tenant.id)
        },
        // \`pnpm basalt tenant:migrate\` on deploy: the same migration, every tenant.
        onMigrate: (tenant) => migrateTenantSchema(tenant.id),
        onSeed: (tenant) => seedTenantRoles(access, tenant.id),
      }),
      authPlugin({
        users: authStores.users,
        sessions: authStores.sessions,
        refreshTokens: authStores.refreshTokens,
        tokens: authStores.tokens,
        mfa: authStores.mfa,
        secret: env.APP_SECRET,
        // Access tokens carry the plane they were issued on (\`tid\`): a token
        // from one tenant is a 401 on another, and on the apex.
        ...tenantBoundTokens(),
      }),
      permissionsPlugin({ store: access }),
      commandsPlugin([
        ...(options.commands ?? []),
        // \`pnpm basalt tenant:migration:new <name>\`: the next tenant migration.
        tenantMigrationNewCommand({ envKey: '${prefix}_DATABASE_URL', admin: central }),
        // \`pnpm basalt platform:admin <email>\`: the first operator.
        platformAdminCommand(access),
        // \`pnpm basalt tenant:owner <tenant> <email>\`: a tenant's first owner.
        tenantOwnerCommand(access),
      ]),
      fastifyPlugin({
        routes: [
          ...appRoutes,
          ...platformRoutes,
          // Account routes work on BOTH planes: on the apex they sign staff in,
          // on a tenant host that tenant's people.
          ...authRoutes({ meta: { tenant: false } }),
          ...mfaRoutes({ meta: { tenant: false } }),
        ],
      }),
    ],
  })
}
`
}

/** `src/routes.ts`: tenant routes through tenantDb(), plus `/` and `/health` on every host. */
export function schemaRoutesTs(options: ProjectOptions): string {
  return `import { ctx } from '@basaltkit/core'
import { HttpError, route } from '@basaltkit/fastify'
import { z } from 'zod'
import { tenantDb } from './db.js'

/**
 * Tenant routes (the default: \`required: true\` in src/app.ts) reach ONLY the
 * tenant plane, through tenantDb(). The index and /health are reachable on
 * every host (\`tenant: false\`).
 */
export const appRoutes = [
  route({
    method: 'GET',
    url: '/',
    meta: { tenant: false },
    async handler() {
      return { name: '${options.name}', status: 'ok', plane: ctx().tenant ? 'tenant' : 'central' }
    },
  }),
  route({
    method: 'GET',
    url: '/health',
    meta: { tenant: false },
    async handler() {
      return { ok: true, requestId: ctx().requestId, tenant: ctx().tenant?.id ?? null }
    },
  }),
  route({
    method: 'GET',
    url: '/notes',
    meta: { auth: true, can: 'notes:read' },
    async handler() {
      return { notes: await tenantDb().note.findMany({ orderBy: { createdAt: 'asc' } }) }
    },
  }),
  route({
    method: 'POST',
    url: '/notes',
    meta: { auth: true, can: 'notes:write' },
    body: z.object({ body: z.string().min(1).max(10_000) }),
    async handler({ body, reply }) {
      const note = await tenantDb().note.create({ data: { body: body.body, authorId: ctx().user!.id } })
      reply.code(201)
      return note
    },
  }),
  route({
    method: 'GET',
    url: '/notes/:id',
    meta: { auth: true, can: 'notes:read' },
    params: z.object({ id: z.string() }),
    async handler({ params }) {
      const note = await tenantDb().note.findUnique({ where: { id: params.id } })
      if (!note) throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found.')
      return note
    },
  }),
  route({
    method: 'DELETE',
    url: '/notes/:id',
    meta: { auth: true, can: 'notes:write' },
    params: z.object({ id: z.string() }),
    async handler({ params, reply }) {
      const { count } = await tenantDb().note.deleteMany({ where: { id: params.id } })
      if (count === 0) throw new HttpError(404, 'NOTE_NOT_FOUND', 'Note not found.')
      reply.code(204)
    },
  }),
]
`
}

/** `src/platform.ts`: tenant roles, the platform route and the first-accounts commands. */
export function schemaPlatformTs(_options: ProjectOptions): string {
  return `import type { CommandDefinition } from '@basaltkit/cli'
import { route } from '@basaltkit/fastify'
import { GLOBAL_SCOPE, type AccessStore } from '@basaltkit/permissions'
import { TENANCY } from '@basaltkit/tenancy'
import { central, centralDb, tenantDb } from './db.js'

/**
 * The roles every tenant starts with, in THAT tenant's schema, under its id.
 * Run by onProvision (a new tenant) and onSeed (\`pnpm basalt tenant:seed\`,
 * additive: a new permission reaches the tenants that already exist).
 */
export async function seedTenantRoles(access: AccessStore, tenantId: string): Promise<void> {
  await access.grantToRole('owner', ['*'], tenantId)
  await access.grantToRole('member', ['notes:read', 'notes:write'], tenantId)
}

/**
 * The platform's own routes: the apex only. \`tenant: 'never'\` answers 404 on
 * a tenant host before any guard runs — a tenant owner whose \`'*'\` would
 * satisfy \`can: 'platform:…'\` never reaches them. Add the operator console here.
 */
export const platformRoutes = [
  route({
    method: 'GET',
    url: '/platform/tenants',
    meta: { tenant: 'never', auth: true, can: 'platform:tenants:read' },
    async handler() {
      const tenants = await centralDb().tenant.findMany({ select: { id: true }, orderBy: { id: 'asc' } })
      return { tenants: tenants.map((t) => t.id) }
    },
  }),
]

/**
 * \`pnpm basalt platform:admin <email>\`: makes an EXISTING central account a
 * platform administrator. A command, not a route: the first administrator has
 * nobody to authorise them, and whoever can run a command on the server
 * already holds the database.
 */
export function platformAdminCommand(access: AccessStore): CommandDefinition {
  return {
    name: 'platform:admin',
    description: 'Make a central account a platform administrator',
    usage: '<email>',
    async handle({ io, args }) {
      const email = args[0]?.trim().toLowerCase()
      if (!email) {
        io.error('Usage: basalt platform:admin <email>')
        return 1
      }
      const user = await central.authUser.findUnique({ where: { email } })
      if (!user) {
        io.error(\`No central account for \${email}: register on the apex first.\`)
        return 1
      }
      await access.grantToRole('platform_admin', ['platform:*'], GLOBAL_SCOPE)
      await access.assignRole(user.id, 'platform_admin', GLOBAL_SCOPE)
      io.log(\`\${email} is a platform administrator.\`)
      return 0
    },
  }
}

/**
 * \`pnpm basalt tenant:owner <tenant> <email>\`: makes an EXISTING account of
 * that tenant its owner — inside the tenant's own schema.
 */
export function tenantOwnerCommand(access: AccessStore): CommandDefinition {
  return {
    name: 'tenant:owner',
    description: "Make an account of a tenant that tenant's owner",
    usage: '<tenant> <email>',
    async handle({ io, args, container }) {
      const [tenantId, rawEmail] = args
      const email = rawEmail?.trim().toLowerCase()
      if (!tenantId || !email) {
        io.error('Usage: basalt tenant:owner <tenant> <email>')
        return 1
      }
      return container.get(TENANCY).run(tenantId, async () => {
        const found = await tenantDb().authUser.findUnique({ where: { email } })
        if (!found) {
          io.error(\`No account \${email} in tenant "\${tenantId}": register on its host first.\`)
          return 1
        }
        await access.assignRole(found.id, 'owner', tenantId)
        io.log(\`\${email} owns tenant "\${tenantId}".\`)
        return 0
      })
    },
  }
}
`
}

/** `src/tenancy/reserved.ts`: the one reserved-slug list. */
export function schemaReservedTs(_options: ProjectOptions): string {
  return `import { isValidTenantId } from '@basaltkit/tenancy'

/**
 * Names a tenant can never take: the hosts the central plane and the product
 * itself answer on. ONE list, used in three places — \`validateTenantId\` (so
 * \`tenancy.create()\` refuses it), the subdomain resolver (so \`admin.<base>\` is
 * not an unknown tenant) and any sign-up form that lets people pick a name.
 */
export const RESERVED_SLUGS = ['www', 'app', 'api', 'admin', 'central', 'platform', 'mail', 'static', 'docs', 'status'] as const

export function isReservedSlug(id: string): boolean {
  return (RESERVED_SLUGS as readonly string[]).includes(id.toLowerCase())
}

/** The tenant id grammar plus the reserved list. */
export function isTenantIdAllowed(id: string): boolean {
  return isValidTenantId(id) && !isReservedSlug(id)
}
`
}

/** `tests/isolation.test.ts`: the seven isolation tests of the pattern. */
export function schemaIsolationTest(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BasaltApp } from '@basaltkit/core'
import { FASTIFY } from '@basaltkit/fastify'
import { ACCESS_STORE } from '@basaltkit/permissions'
import { db, dropTenantSchema, tenantSchema } from '@basaltkit/prisma'
import { TENANCY } from '@basaltkit/tenancy'
import type { TenantDb } from '../src/db.js'

/**
 * The isolation tests of the two-plane pattern. A multi-tenant app without
 * them is one whose isolation is a belief: keep them green, and add your own
 * modules to test 7 as they arrive.
 *
 * Needs the migrated central database (\`pnpm db:migrate\`) and the tenant
 * migrations (prisma/tenants/migrations). Creates two throwaway tenants and
 * drops their schemas at the end. Skips without a database URL.
 */
const database = process.env['${prefix}_DATABASE_URL'] ?? process.env['DATABASE_URL']
const PASSWORD = 'Correct-Horse-9-Battery-Staple'

describe.skipIf(!database)('tenant isolation', () => {
  const suffix = randomBytes(3).toString('hex')
  const a = \`iso-a-\${suffix}\`
  const b = \`iso-b-\${suffix}\`
  const centralEmail = \`staff-\${suffix}@example.com\`
  let app: BasaltApp
  let server: { inject(options: { method: string; url: string; headers?: Record<string, string>; payload?: unknown }): Promise<{ statusCode: number; json(): any }> }

  const host = (tenant?: string) => (tenant ? \`\${tenant}.localhost\` : 'localhost')
  const call = (tenant: string | undefined, method: string, url: string, token?: string, payload?: unknown) =>
    server.inject({
      method,
      url,
      headers: { host: host(tenant), ...(token ? { authorization: \`Bearer \${token}\` } : {}) },
      ...(payload === undefined ? {} : { payload }),
    })
  /** Registers and signs in on a plane; returns the access token and the user id. */
  const account = async (tenant: string | undefined, email: string) => {
    expect((await call(tenant, 'POST', '/auth/register', undefined, { email, password: PASSWORD })).statusCode).toBe(202)
    const login = await call(tenant, 'POST', '/auth/login', undefined, { email, password: PASSWORD })
    expect(login.statusCode, JSON.stringify(login.json())).toBe(200)
    const token = login.json().accessToken as string
    const me = await call(tenant, 'GET', '/auth/me', token)
    return { token, id: me.json().id as string }
  }
  const tenancy = () => app.container.get(TENANCY)
  const owner = (tenant: string, userId: string) =>
    tenancy().run(tenant, () => app.container.get(ACCESS_STORE).assignRole(userId, 'owner', tenant))

  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js')
    app = await buildApp({ logLevel: 'silent' }).boot()
    server = app.container.get(FASTIFY) as unknown as typeof server
    await tenancy().create({ id: a, name: 'Tenant A' })
    await tenancy().create({ id: b, name: 'Tenant B' })
  }, 180_000)

  afterAll(async () => {
    if (!app) return
    const { central } = await import('../src/db.js')
    for (const id of [a, b]) {
      await central.tenant.deleteMany({ where: { id } })
      await dropTenantSchema(central, tenantSchema(id))
    }
    await central.authUser.deleteMany({ where: { email: centralEmail } })
    await app.shutdown()
  }, 60_000)

  it('1. a token issued on tenant A is a 401 on tenant B — also when B holds a user with the same id', async () => {
    const alice = await account(a, 'alice@example.com')
    expect((await call(a, 'GET', '/auth/me', alice.token)).statusCode).toBe(200)
    expect((await call(b, 'GET', '/auth/me', alice.token)).statusCode).toBe(401)
    // A row with alice's id in B's own users table: the token still does not pass.
    await tenancy().run(b, () =>
      db<TenantDb>().authUser.create({ data: { id: alice.id, email: \`copy-\${suffix}@example.com\`, passwordHash: 'x' } }),
    )
    expect((await call(b, 'GET', '/auth/me', alice.token)).statusCode).toBe(401)
  })

  it('2. the same e-mail on A and on B is two accounts', async () => {
    const onA = await account(a, 'same@example.com')
    const onB = await account(b, 'same@example.com')
    expect(onA.id).not.toBe(onB.id)
  })

  it('3. a host that resolves to no tenant is a 404 on every route', async () => {
    expect((await call(\`nosuch-\${suffix}\`, 'GET', '/health')).statusCode).toBe(404)
    expect((await call(\`nosuch-\${suffix}\`, 'POST', '/auth/login', undefined, { email: 'x@example.com', password: PASSWORD })).statusCode).toBe(404)
  })

  it('4. a central token is a 401 on a tenant host, and a tenant token a 401 on the apex', async () => {
    const staff = await account(undefined, centralEmail)
    const bob = await account(a, 'bob@example.com')
    expect((await call(undefined, 'GET', '/auth/me', staff.token)).statusCode).toBe(200)
    expect((await call(a, 'GET', '/auth/me', staff.token)).statusCode).toBe(401)
    expect((await call(undefined, 'GET', '/auth/me', bob.token)).statusCode).toBe(401)
  })

  it("5. a tenant owner calling a platform route on their own host gets a 404 (their '*' never reaches it)", async () => {
    const carol = await account(a, 'carol@example.com')
    await owner(a, carol.id)
    expect((await call(a, 'GET', '/platform/tenants', carol.token)).statusCode).toBe(404)
    // On the apex the route exists: an account without the platform role is refused.
    const outsider = await call(undefined, 'POST', '/auth/login', undefined, { email: centralEmail, password: PASSWORD })
    expect((await call(undefined, 'GET', '/platform/tenants', outsider.json().accessToken)).statusCode).toBe(403)
  })

  it("6. the central schema holds none of the tenant plane's content tables", async () => {
    const { central } = await import('../src/db.js')
    const rows = await central.$queryRaw<Array<{ t: string | null }>>\`SELECT to_regclass('public.notes')::text AS t\`
    expect(rows).toEqual([{ t: null }])
  })

  it("7. A cannot read, update or delete B's rows, and deleting a user in A leaves B intact", async () => {
    const dave = await account(a, 'dave@example.com')
    const erin = await account(b, 'dave@example.com')
    await owner(a, dave.id)
    await owner(b, erin.id)
    const created = await call(b, 'POST', '/notes', erin.token, { body: 'B only' })
    expect(created.statusCode).toBe(201)
    const noteId = created.json().id as string

    expect((await call(a, 'GET', \`/notes/\${noteId}\`, dave.token)).statusCode).toBe(404)
    expect((await call(a, 'DELETE', \`/notes/\${noteId}\`, dave.token)).statusCode).toBe(404)
    expect((await call(a, 'GET', '/notes', dave.token)).json().notes).toEqual([])
    expect((await call(b, 'GET', \`/notes/\${noteId}\`, erin.token)).statusCode).toBe(200)

    await tenancy().run(a, () => db<TenantDb>().authUser.delete({ where: { id: dave.id } }))
    expect((await call(b, 'GET', '/auth/me', erin.token)).json().email).toBe('dave@example.com')
    expect((await call(b, 'GET', '/notes', erin.token)).json().notes).toHaveLength(1)
  })
})
`
}

/** `tests/app.test.ts` of a schema-per-tenant app. */
export function schemaAppTest(options: ProjectOptions): string {
  const prefix = envPrefix(options.name)
  return `import { describe, expect, it } from 'vitest'
import { FASTIFY } from '@basaltkit/fastify'

// Needs the migrated central database: set ${prefix}_DATABASE_URL (see .env.example),
// then \`pnpm db:migrate\`. Without one the suite skips instead of failing.
const database = process.env['${prefix}_DATABASE_URL'] ?? process.env['DATABASE_URL']

describe.skipIf(!database)('app', () => {
  it('boots and answers on the central plane', async () => {
    const { buildApp } = await import('../src/app.js')
    const app = await buildApp({ logLevel: 'silent' }).boot()
    const server = app.container.get(FASTIFY)

    const index = await server.inject({ method: 'GET', url: '/', headers: { host: 'localhost' } })
    expect(index.statusCode).toBe(200)
    expect(index.json()).toMatchObject({ name: '${options.name}', plane: 'central' })

    const health = await server.inject({ method: 'GET', url: '/health', headers: { host: 'localhost' } })
    expect(health.statusCode).toBe(200)
    expect(health.json()).toMatchObject({ ok: true, tenant: null })
    await app.shutdown()
  })
})
`
}

/** The models of the CENTRAL plane: the tenant register, staff accounts, platform roles. */
export function schemaCentralPrisma(options: ProjectOptions): string {
  return `// The CENTRAL plane of ${options.name}: what the operator of the SaaS owns — the
// tenant register, the staff accounts and their platform roles. Migrated with
// \`pnpm db:migrate\` (prisma.config.ts at the root).
//
// Never add a tenant's tables here: they live in prisma/tenants/schema.prisma,
// one PostgreSQL schema per tenant. src/app.ts refuses to boot when one of them
// shows up in this database (assertMigrated.forbiddenTables).
//
// The blocks below are the reference models of the @basaltkit/*-prisma packages
// (what \`basalt prisma:sync\` merges).

generator client {
  provider = "prisma-client-js"
  // Imported as \`#central/client.js\` (package.json "imports").
  output   = "../generated/central"
}

datasource db {
  // The URL lives in prisma.config.ts (Prisma 7) — and in src/env.ts for the app.
  provider = "postgresql"
}
${[PRISMA_MODELS.tenancy, PRISMA_MODELS.auth, PRISMA_MODELS.permissions].map((block) => `\n${block}\n`).join('')}`
}

/** The models of the TENANT plane: each tenant's users, roles and data, in its own schema. */
export function schemaTenantPrisma(options: ProjectOptions): string {
  return `// The TENANT plane of ${options.name}: one PostgreSQL schema per tenant
// (\`tenant_<id>\`), each with its own users, roles and data. Migrated per schema
// when a tenant is created (onProvision) and by \`pnpm basalt tenant:migrate\`.
// Write the next migration with \`pnpm basalt tenant:migration:new <name>\` —
// never \`prisma migrate dev\` with this file.
//
// No model carries a tenantId: the schema IS the tenant.

generator client {
  provider = "prisma-client-js"
  // Imported as \`#tenant/client.js\` (package.json "imports").
  output   = "../../generated/tenant"
}

datasource db {
  provider = "postgresql"
}
${[PRISMA_MODELS.auth, PRISMA_MODELS.permissions].map((block) => `\n${block}\n`).join('')}
// ---------------------------------------------------------------------------
// Your models: a tenant's data, in that tenant's schema only. Add each new
// table to assertMigrated.forbiddenTables in src/app.ts, so the central
// database refuses to boot with it.

model Note {
  id        String   @id @default(uuid())
  authorId  String
  body      String
  createdAt DateTime @default(now())

  @@index([authorId])
  @@map("notes")
}
`
}
