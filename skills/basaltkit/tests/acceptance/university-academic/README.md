# university-academic

The **academic** module of a university management app: course management
(create, list, get, update, deactivate) on [BasaltKit](https://github.com/basaltkit/basalt).

Architecture:

- **One university, one installation, one PostgreSQL database, one schema.**
  The university is a domain entity, not a tenant. There is **no
  multi-tenancy**: no `tenancyPlugin`, no tenant context, no `tenant_id`
  columns in this app's tables, no per-institution schemas. (Some
  framework-owned tables — `audit_entries`, `outbox`, `auth_api_keys` — have a
  nullable `tenantId` column from their packages' reference models. It always
  stays `NULL` here.)
- **Modular monolith.** `src/modules/academic/` owns its table
  (`academic_courses`) and rules. Its public surface is `src/modules/academic/index.ts`:
  the `COURSE_SERVICE` application service (DI token), the
  `academic.course.deactivated` event (in-process via `EVENTS`, durable via the
  outbox), the role catalogue and the domain errors. Other modules must go
  through those, never through the repository or the table.
- **BasaltKit supplies the cross-cutting parts.** That covers HTTP (Fastify), Zod
  validation, error mapping, auth (`@basaltkit/auth`), RBAC
  (`@basaltkit/permissions`), the audit trail (`@basaltkit/audit`), the
  transactional outbox (`@basaltkit/events`), Prisma integration and logging.

## Prerequisites

- Node.js ≥ 22.9 and pnpm
- PostgreSQL ≥ 14

## Set up

```bash
pnpm install
cp .env.example .env          # skip if .env exists
# edit .env:
#   UNIVERSITY_ACADEMIC_DATABASE_URL       the app's database
#   UNIVERSITY_ACADEMIC_TEST_DATABASE_URL  a throwaway database for `pnpm test`
#   UNIVERSITY_ACADEMIC_APP_SECRET         required for `pnpm start` (openssl rand -base64 48)
```

Create both databases (for example with `createdb university_academic` and
`createdb university_academic_test`), then apply the migrations:

```bash
pnpm db:migrate        # development: prisma migrate dev (applies prisma/migrations)
pnpm db:deploy         # production:  prisma migrate deploy
pnpm basalt db:status  # where the migrations stand
```

The migrations:

| Migration | What it creates |
| --- | --- |
| `…_init` | auth tables (`@basaltkit/auth-prisma`) |
| `…_add_framework_permissions_audit_outbox` | `perm_*`, `audit_entries`, `outbox` (merged with `basalt prisma:sync`) |
| `…_add_academic_courses` | `academic_courses` + enums + CHECK constraints (duration 1–10, code format, non-blank name, `status = inactive ⇔ deactivated_at` set) |

Never use `prisma db push`. The app boots with `prismaPlugin({ assertMigrated: true })`
and refuses to start on a database without migration history.

## Run

```bash
pnpm dev                # watch mode, loads .env, NODE_ENV=development
pnpm build && pnpm start  # compiled server (NODE_ENV unset = production: APP_SECRET required)
pnpm basalt routes      # every route with its declared auth / permission
```

## Test

Vitest does not load `.env`, so export it first:

```bash
set -a; . ./.env; set +a
pnpm typecheck && pnpm test && pnpm build
```

When `UNIVERSITY_ACADEMIC_TEST_DATABASE_URL` is set, `vitest.config.ts`
points the app at that database and `tests/global-setup.ts` runs
`prisma migrate deploy` on it first. Without any database URL the integration
suites skip.

- `tests/academic.unit.test.ts` covers validation rules, the permission matrix
  against the real `Gate`, and `CourseService` with fakes (transaction
  ordering, error mapping, rollback, event after commit).
- `tests/academic.integration.test.ts` runs against real PostgreSQL with real
  auth (register → login → bearer token) and real grants. It covers create,
  duplicate code 409, 400s, list/get, update, deactivate, 401, 403, the
  per-profile matrix, rollback, business + audit + outbox atomicity, no
  duplicate audit, concurrent creates and deactivations, and the DB CHECK
  constraints.

## API

All routes need `Authorization: Bearer <accessToken>` (from `POST /auth/login`).

| Method | Path | Permission | Success | Errors |
| --- | --- | --- | --- | --- |
| GET | `/courses?status=&degreeLevel=&limit=&offset=` | `courses:read` | 200 `{ items, total, limit, offset }` (ordered by code, limit ≤ 100) | 400, 401, 403 |
| GET | `/courses/:id` | `courses:read` | 200 course | 400 (id not a UUID), 401, 403, 404 `COURSE_NOT_FOUND` |
| POST | `/courses` | `courses:create` | 201 course | 400 `HTTP_VALIDATION`, 401, 403, 409 `COURSE_CODE_TAKEN` |
| PATCH | `/courses/:id` | `courses:update` | 200 course | 400, 401, 403, 404, 409 `COURSE_INACTIVE` |
| POST | `/courses/:id/deactivate` | `courses:deactivate` | 200 course | 400, 401, 403, 404, 409 `COURSE_ALREADY_INACTIVE` |

Course fields:

- `code` is 2–20 characters of `A-Z 0-9 -`, compared case-insensitively
  (stored in upper case), unique, and cannot be changed after creation.
- `name` is required, up to 200 characters.
- `description` is optional, up to 2000 characters.
- `degreeLevel` is `bachelor | master | doctorate`.
- `durationYears` is an integer from 1 to 10.
- `status` is `active | inactive`. It can only change through `deactivate`,
  and there is no reactivation yet.
- `deactivatedAt`, `createdAt` and `updatedAt` are ISO timestamps.

Request bodies are strict: unknown fields, including `status` or a changed
`code`, return 400.

Error body (every adapter): `{ "error": { "code", "message", "details"? } }`.
A state conflict is always **409**, never 403.

### Deactivation is transactional

`CourseService.deactivate` runs **one** Prisma interactive transaction. Inside
it:

1. A conditional `UPDATE … WHERE id = $1 AND status = 'active'` makes the
   precondition and the change one statement. Under concurrency exactly one
   caller wins.
2. `audit.record('academic.course.deactivated', …, { tx })` writes the audit
   entry.
3. `outbox.enqueue('academic.course.deactivated', …, { tx })` writes the
   outbox entry.

Either all three commit or none do. Only **after** the commit is
`CourseDeactivated` emitted on the in-process `EventBus`. The outbox relay
(every 1 s) then delivers the entry; until an integration consumes it, the
default dispatch logs it (`BuildAppOptions.dispatchOutbox` replaces that).

`auditPlugin` is configured with `events: []`. Business facts are recorded
once, inside their transaction; the default (`['**']`) would record the bus
event a second time. Framework hooks (`auth:*`, `permission:*`) are still
audited.

## Permissions

RBAC is enforced server-side by `permissionsPlugin`, a default-deny Gate. Each
route declares `meta: { auth: true, can: 'courses:<action>' }`.

| Operation | `academic-admin` | `academic-staff` | signed in, no academic role |
| --- | --- | --- | --- |
| read (list, get) | yes | yes | **no (403)**, see the policy below |
| create | yes | no (403) | no (403) |
| update | yes | yes | no (403) |
| deactivate | yes | no (403) | no (403) |
| anonymous | 401 on every route | | |

**Policy for users without an academic role:** course administration data is
internal, so least privilege applies and they get 403. A public course
catalogue, if one is needed, should be a separate read model or route.

### How roles are defined and seeded

- **Role definitions live in code.** `ACADEMIC_ROLE_CATALOG` in
  `src/modules/academic/academic.permissions.ts` is passed to
  `permissionsPlugin({ roleCatalog })`. Because they are not stored in the
  database, the matrix is reviewed with the code and cannot drift.
- **Role assignments live in the database** (`perm_user_roles`, scope
  `@global`, since this is a single-tenant app). They are written through the
  Gate, which emits audited `permission:role_*` hooks. Use the CLI command:

```bash
# the user must have registered first (POST /auth/register)
pnpm basalt academic:assign-role alice@university.example academic-admin
pnpm basalt academic:assign-role bob@university.example academic-staff
pnpm basalt academic:assign-role bob@university.example academic-staff --revoke
```

## Layout

```
src/app.ts                       composition root (plugins, stores, roleCatalog, outbox, audit)
src/modules/academic/
  index.ts                       public surface of the module
  academic.plugin.ts             DI bindings + post-commit listener
  academic.permissions.ts        permissions + role catalogue (the matrix above)
  academic.events.ts             CourseDeactivated event + audit/outbox event names
  academic.commands.ts           `academic:assign-role` CLI command
  course.schema.ts               Zod schemas (bodies, params, query, API type)
  course.errors.ts               domain errors (404/409) — BasaltError with status
  course.repository.ts           Prisma repository (conditional state transitions)
  course.service.ts              application service (transactions, audit, outbox)
  course.routes.ts               REST routes with meta.auth / meta.can
prisma/schema.prisma             framework models + academic models
tests/                           unit + integration suites, global setup
```
