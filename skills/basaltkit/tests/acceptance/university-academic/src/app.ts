import { createApp } from '@basaltkit/core'
import { configPlugin } from '@basaltkit/config'
import { eventsPlugin } from '@basaltkit/events'
import { fastifyPlugin, securityPlugin } from '@basaltkit/fastify'
import { loggerPlugin, type LogLevel } from '@basaltkit/logger'
import { prismaPlugin } from '@basaltkit/prisma'
import { db, prisma } from './db.js'
import { authPlugin, authRoutes, mfaRoutes } from '@basaltkit/auth'
import { prismaAuthStores } from '@basaltkit/auth-prisma'
import { env } from './env.js'
import { commandsPlugin, type CommandDefinition } from '@basaltkit/cli'
import { appRoutes } from './routes.js'
import { auditPlugin } from '@basaltkit/audit'
import { prismaAuditStore } from '@basaltkit/audit-prisma'
import { outboxPlugin, type OutboxDispatch } from '@basaltkit/events'
import { prismaOutboxStore } from '@basaltkit/events-prisma'
import { LOGGER } from '@basaltkit/logger'
import { permissionsPlugin } from '@basaltkit/permissions'
import { prismaAccessStore } from '@basaltkit/permissions-prisma'
import { ACADEMIC_ROLE_CATALOG, academicPlugin, courseRoutes } from './modules/academic/index.js'

/** Users, sessions, refresh tokens, email/reset tokens, MFA and API keys. */
const authStores = prismaAuthStores(prisma)

export interface BuildAppOptions {
  logLevel?: LogLevel
  pretty?: boolean
  /** Dev/CLI commands (make:*, ai:*, prisma:sync) — passed ONLY by bin/basalt.ts. */
  commands?: CommandDefinition[]
  /** Where committed outbox entries are delivered. Default: logged (no external consumer yet). Tests pass a spy. */
  dispatchOutbox?: OutboxDispatch
  /** Relay the outbox on a 1 s timer (default true). Tests turn it off and call OUTBOX.relay() themselves. */
  relayOutbox?: boolean
}

export function buildApp(options: BuildAppOptions = {}) {
  // Until an integration consumes them, committed outbox entries are logged. The
  // dispatch only runs after boot, so resolving the logger lazily is safe.
  const dispatchOutbox: OutboxDispatch =
    options.dispatchOutbox ??
    ((entry) => {
      app.container.get(LOGGER).info({ outboxId: entry.id, event: entry.event }, 'outbox entry dispatched')
    })
  const app = createApp({
    plugins: [
      configPlugin({ app: { name: 'university-academic' } }),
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
      // `db` is the application client (src/db.ts): db<PrismaClient>() in a
      // handler returns it. No tenancy, so queries are not filtered by tenant.
      client: db,
      // Fail the BOOT when this database is not the migrated one — a shell that
      // exported another project's DATABASE_URL, a typo in the database name.
      // Without it the app starts and dies on the first query instead. Needs
      // `prisma migrate dev`/`migrate deploy` (they write _prisma_migrations);
      // `prisma db push` does not, so never use it against this app.
      assertMigrated: true,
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
      ...(options.commands && options.commands.length > 0 ? [commandsPlugin(options.commands)] : []),
      // Single-tenant RBAC: no tenancyPlugin, so every grant lives in GLOBAL_SCOPE.
      // Roles are defined in code (roleCatalog); only assignments are stored.
      permissionsPlugin({
        store: prismaAccessStore(prisma).store,
        roleCatalog: { ...ACADEMIC_ROLE_CATALOG },
      }),
      // events: [] — business facts are recorded explicitly with audit.record(…, { tx })
      // inside their transaction; the default (['**']) would ALSO record every bus
      // event after commit, giving two entries per action. Framework hooks
      // (auth:*, permission:*) stay captured by default.
      auditPlugin({ store: prismaAuditStore(prisma).store, events: [] }),
      outboxPlugin({
        store: prismaOutboxStore(prisma, { claim: true }).store,
        dispatch: dispatchOutbox,
        ...(options.relayOutbox === false ? {} : { intervalMs: 1_000 }),
      }),
      academicPlugin,
      fastifyPlugin({
        routes: [...courseRoutes, ...appRoutes, ...authRoutes(), ...mfaRoutes()],
        // Rejections and failures go to the structured logger (JSON, level-filtered)
        // instead of the adapter's default console output.
        onError: ({ error, status, code, method, url }) => {
          const logger = app.container.get(LOGGER)
          if (status >= 500) logger.error({ err: error, status, code, method, url }, 'request failed')
          else logger.warn({ status, code, method, url }, 'request rejected')
        },
      }),
    ],
  })
  return app
}
