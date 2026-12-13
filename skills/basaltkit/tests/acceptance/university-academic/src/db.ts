import { PrismaPg } from '@prisma/adapter-pg'
// The generated client (./generated/prisma), through the package.json
// "imports" alias — the same specifier works under tsx and from dist/.
import { PrismaClient } from '#db/client.js'
import { env } from './env.js'

/**
 * The base client. Prisma 7 talks to PostgreSQL through a driver adapter, so the
 * connection string is passed here; prisma.config.ts hands the CLI the same one.
 *
 * Application code can also reach it with `db<PrismaClient>()` from
 * @basaltkit/prisma, which returns the client registered by prismaPlugin.
 */
export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
})

/** Registered by prismaPlugin in src/app.ts. */
export const db = prisma
