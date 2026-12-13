import { createApp, definePlugin } from '@basaltkit/core'
import { configPlugin } from '@basaltkit/config'
import { eventsPlugin } from '@basaltkit/events'
import { fastifyPlugin, securityPlugin } from '@basaltkit/fastify'
import { loggerPlugin, type LogLevel } from '@basaltkit/logger'
import { prismaPlugin } from '@basaltkit/prisma'
import { db, prisma } from './db.js'
import { headerResolver, subdomainResolver, tenancyPlugin } from '@basaltkit/tenancy'
import { prismaTenantSource } from '@basaltkit/tenancy-prisma'
import { authPlugin, authRoutes, mfaRoutes } from '@basaltkit/auth'
import { prismaAuthStores } from '@basaltkit/auth-prisma'
import { env } from './env.js'
import { TEAMS, teamsPlugin, tenantMembershipPlugin } from '@basaltkit/teams'
import { prismaTeamsStores } from '@basaltkit/teams-prisma'
import { commandsPlugin, type CommandDefinition } from '@basaltkit/cli'
import { appRoutes } from './routes.js'
import { invoicePlugin } from './modules/invoice/invoice.plugin.js'
import { sendReceiptJob } from './modules/invoice/invoice.jobs.js'
import { InvoicePolicy } from './modules/invoice/invoice.policy.js'
import { INVOICE_SERVICE } from './modules/invoice/invoice.service.js'
import { auditPlugin } from '@basaltkit/audit'
import { prismaAuditStore } from '@basaltkit/audit-prisma'
import { outboxPlugin } from '@basaltkit/events'
import { prismaOutboxStore } from '@basaltkit/events-prisma'
import { queuePlugin, type QueueDriver } from '@basaltkit/queue'
import { permissionsPlugin } from '@basaltkit/permissions'
import { prismaAccessStore } from '@basaltkit/permissions-prisma'
import { TENANCY } from '@basaltkit/tenancy'
import { invoiceRoutes } from './modules/invoice/invoice.routes.js'

/** Tenants live in the `tenants` table — seed one with `pnpm db:seed`. */
const tenants = prismaTenantSource(prisma)

/** Users, sessions, refresh tokens, email/reset tokens, MFA and API keys. */
const authStores = prismaAuthStores(prisma)

/** Memberships and invitations (`team_memberships`, `team_invitations`). */
const teamStores = prismaTeamsStores(prisma)

export interface BuildAppOptions {
  logLevel?: LogLevel
  pretty?: boolean
  /** Dev/CLI commands (make:*, ai:*, prisma:sync) — passed ONLY by bin/basalt.ts. */
  commands?: CommandDefinition[]
  /** Queue driver — omitted = the inline sync driver (dev/tests). Production passes a broker driver. */
  queueDriver?: QueueDriver
  /** Where committed outbox entries go (webhook, broker, …). Tests pass a spy. */
  dispatchOutbox?: (entry: { id: string; event: string; payload: unknown; tenantId?: string }) => Promise<void>
}

export function buildApp(options: BuildAppOptions = {}) {
  // Jobs need services, but a worker's context has no DI container: resolve lazily from the
  // app (the handler only ever runs after boot) and enter the tenant so db() and every
  // tenant-scoped package resolve the job's tenant.
  const receiptJob = sendReceiptJob(async ({ tenantId, invoiceId }) => {
    await app.container.get(TENANCY).run(tenantId, () => app.container.get(INVOICE_SERVICE).get(invoiceId))
  })
  const app = createApp({
    plugins: [
      configPlugin({ app: { name: 'prisma-app' } }),
      loggerPlugin({ level: options.logLevel ?? 'info', ...(options.pretty ? { pretty: true } : {}) }),
      eventsPlugin(),
      securityPlugin({
      // Secure response headers (HSTS, X-Frame-Options, nosniff, …) are on by
      // default, and so is a global per-IP rate limit (auth routes add their
      // own stricter budget). Behind a proxy, make the adapter set request.ip
      // from it; with several replicas, pass a shared `store`.
      rateLimit: { limit: 120, windowMs: 60_000 },
      // Add a CORS allow-list if a browser app on another origin calls the API:
      // cors: { origin: ['https://app.example.com'], credentials: true },
    }),
      prismaPlugin({
      // `db` is the tenant-scoped client (src/db.ts): db<PrismaClient>() in a
      // handler returns it, already filtered by the request's tenant.
      client: db,
      // Fail the BOOT when this database is not the migrated one — a shell that
      // exported another project's DATABASE_URL, a typo in the database name.
      // Without it the app starts and dies on the first query instead. Needs
      // `prisma migrate dev`/`migrate deploy` (they write _prisma_migrations);
      // `prisma db push` does not, so never use it against this app.
      assertMigrated: true,
    }),
      tenancyPlugin({
      source: tenants,
      resolvers: [headerResolver(), subdomainResolver({ base: 'localhost' })],
    }),
      authPlugin({
      users: authStores.users,
      sessions: authStores.sessions,
      refreshTokens: authStores.refreshTokens,
      // Email verification and password reset.
      tokens: authStores.tokens,
      mfa: authStores.mfa,
      secret: env.APP_SECRET,
    }),
      teamsPlugin({
      memberships: teamStores.memberships,
      invitations: teamStores.invitations,
    }),
      // Rejects authenticated requests for a tenant the user is not a member of.
      tenantMembershipPlugin(),
      // Dev-only seed: each new registrant joins the 'demo' tenant so the scaffold
      // works out of the box. Never in production — add members explicitly there
      // (on tenant creation, or via TEAMS invite()/accept()).
      ...(env.NODE_ENV === 'production' ? [] : [demoMembershipSeed()]),
      ...(options.commands && options.commands.length > 0 ? [commandsPlugin(options.commands)] : []),
      // events: [] — business facts are recorded explicitly with audit.record(…, { tx }) inside
      // their transaction; the default (['**']) would ALSO record every bus event after commit,
      // giving two entries per action. Framework hooks (auth:*, permission:*…) stay captured.
      auditPlugin({ store: prismaAuditStore(prisma).store, events: [] }),
      outboxPlugin({
        store: prismaOutboxStore(prisma, { claim: true }).store,
        dispatch: options.dispatchOutbox ?? (async () => {}),
        intervalMs: 1_000,
      }),
      queuePlugin({ jobs: [receiptJob], ...(options.queueDriver ? { driver: options.queueDriver } : {}) }),
      permissionsPlugin({ store: prismaAccessStore(prisma).store, policies: [InvoicePolicy] }),
      invoicePlugin({ receiptJob }),
      fastifyPlugin({ routes: [...invoiceRoutes, ...appRoutes, ...authRoutes(), ...mfaRoutes()] }),
    ],
  })
  return app
}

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
