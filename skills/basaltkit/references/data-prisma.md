# Data: Prisma, transactions, migrations

Package `@basaltkit/prisma` (4.x on Prisma 7). Key exports: `prismaPlugin`,
`db`, `tenantClient`, `DB`, `DB_POOL`, `tenancyExtension`, `tenantTransaction`,
`pgSchemaClient`, `readReplica`, `assertMigrated`, `rlsPolicySql`,
`prismaSyncCommand`, `migrateTenants`, errors (`MissingTenantError`
`PRISMA_TENANT_MISSING`, `RawQueryInTenantContextError` `PRISMA_RAW_IN_TENANT`,
`CrossTenantWriteError`, `DbUnavailableError`, `DatabaseNotMigratedError`).

## The create-basalt `--prisma` shape

```ts
// src/db.ts
import { PrismaPg } from '@prisma/adapter-pg'
import { tenancyExtension } from '@basaltkit/prisma'
import { PrismaClient } from '#db/client.js'          // generated into ./generated/prisma via package.json "imports"
import { env } from './env.js'

export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) }) // UNSCOPED: framework stores
export const db = prisma.$extends(tenancyExtension()) // app data: filters reads, stamps writes, fails closed

// src/app.ts
prismaPlugin({ client: db, assertMigrated: true })  // assertMigrated fails the BOOT on an unmigrated/wrong DB
```

Single-tenant apps: `export const db = prisma` (no extension) and no
`tenantId` columns.

## Using the client

```ts
import { db } from '@basaltkit/prisma'
import type { PrismaClient } from '#db/client.js'

const rows = await db<PrismaClient>().invoice.findMany({ where: { tenantId: requireTenantId() } })
```

`db()` returns the request's client (`ctx().db`, set by prismaPlugin's
enricher, by `tenancy:switched` inside `tenancy.run`, and in CLI commands).
Outside those it throws `DbUnavailableError` — in jobs/schedules wrap the
work in `tenancy.run(id, …)` (multi-tenant) or import the client from
`src/db.ts` (single-tenant). Repositories read `db()` lazily in a getter;
never capture it at construction or module load.

## Transactions

Interactive transaction on the request client; pass `tx` down explicitly.

```ts
const paid = await db<PrismaClient>().$transaction(async (tx) => {
  const { count } = await tx.invoice.updateMany({                 // precondition + transition in one statement
    where: { id, tenantId, status: 'open' }, data: { status: 'paid', paidAt: new Date() },
  })
  if (count === 0) return null
  const invoice = await tx.invoice.findFirstOrThrow({ where: { id, tenantId } })
  await audit.record('invoice.paid', { invoiceId: id }, { tx })            // commits/rolls back with it
  await outbox.enqueue('invoice.paid', { invoiceId: id }, { tenantId, tx }) // ditto
  return invoice
}) // options: { isolationLevel: 'Serializable', timeout }
// after commit: emit in-process events, dispatch jobs
```

- Repository methods that participate take a `tx` parameter
  (`type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]`).
- With `tenancyExtension`, the `tx` client is extended too — tenant
  filtering still applies inside the transaction (validated).
- With `tenancyExtension({ rls: true })` open transactions with
  `tenantTransaction(db, async (tx) => …)` (sets the tenant GUC first); a plain
  `$transaction` sees no rows under RLS.
- Only stores implementing `inTransaction` accept `{ tx }` (audit-prisma,
  audit-sqlite, events-prisma, events-sqlite). With a memory store
  `audit.record(…, { tx })` throws, but `MemoryOutboxStore` **accepts and
  silently ignores** `tx` — an in-memory outbox is never transactional; use a
  database store wherever atomicity matters (and in tests that prove it).
- Unique violations: map Prisma's `P2002` to a domain 409 in the service
  (`error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'`);
  rely on the DB constraint, not a check-then-insert (races).
- Serialization/`AuditChainConflictError` (409) failures: retry the whole
  transaction.
- Raw SQL inside a tenant context is refused (`PRISMA_RAW_IN_TENANT`) — use
  model queries, or run raw SQL in central code with the tenant predicate
  written by hand.

## Schema and migrations

- **New app order:** `pnpm db:migrate --name init` (scaffold schema) →
  `pnpm basalt prisma:sync --yes` → `pnpm db:migrate --name <framework_models>`.
  On create-basalt ≤ 1.17 bins `prisma:sync` boots the app, and
  `assertMigrated: true` refuses an unmigrated database ("the database is not
  migrated"). From 1.18 the bin runs it without booting (`npx
  create-basalt@latest update` patches an untouched bin) — the order above
  still works everywhere.
- Framework models: `pnpm basalt prisma:sync --yes` merges the models of every
  installed `@basaltkit/*-prisma` package into `prisma/schema.prisma`
  (`--only=<domains>` comma-separated, `--migrate` to run `prisma migrate dev` after). `ai:doctor` flags drift
  (`framework-schema-drift`).
- Your models: tenant-owned ones get `tenantId String` + `@@index([tenantId])`
  (+ `@@unique([tenantId, id])` for composite FKs). Relations between
  tenant-scoped models use composite foreign keys including `tenantId`
  (`ai:doctor` rule `tenant-fk-not-composite`).
- `pnpm db:migrate --name <change>` (prisma migrate dev) then
  `pnpm db:generate` (Prisma 7 `migrate dev` does not regenerate). Production:
  `pnpm db:deploy`. **Never `prisma db push`** — no migration history, and
  `assertMigrated` will refuse the boot (`schema-not-migrated`).
- Per-tenant schemas/databases: `basalt tenant:migrate` / `migrateTenants`
  with the plugin's `onMigrate`.

## Durable framework stores

Each stateful package has `@basaltkit/<domain>-prisma` and `-sqlite`
(auth, teams, tenancy, permissions, audit, events, notifications, comments,
activity, subscriptions, webhooks, files…). Wire them with the **unscoped**
`prisma` client: `prismaAuthStores(prisma)`, `prismaTeamsStores(prisma)`,
`prismaAccessStore(prisma).store`, `prismaAuditStore(prisma).store`,
`prismaOutboxStore(prisma, { claim: true }).store`. Leaving a plugin on its
in-memory default in an app with a database is flagged
(`plugin-default-memory-store`). Under schema-per-tenant, give stores
`tenantClient<T>()` instead of a fixed client.

## SQLite (no server)

`make:resource X --sqlite` generates a `node:sqlite` repository and an
append-only `MIGRATIONS` list in `src/db.ts`; `*-sqlite` stores share the file
(`sqliteAuthStores(database())`). Transactions: `db.exec('BEGIN')` … pass
`{ tx: database }` to audit/outbox … `COMMIT`.
