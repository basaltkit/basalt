# Validated examples

Every file here compiles and passes its tests on a fresh
`create-basalt --prisma` app with the published packages listed in
`SKILL.md` (`validated-against`). `scripts/validate.sh` reproduces that run
from scratch — re-run it after a framework release.

| File | Shows |
| --- | --- |
| `src/app.ts` | Composition root: create-basalt `--prisma` app + audit, outbox, queue, permissions, the invoice module; job factory resolving services lazily from `app.container` and entering `tenancy.run` |
| `src/modules/invoice/invoice.schema.ts` | Zod schemas → API types, params schema |
| `src/modules/invoice/invoice.repository.ts` | Tenant-owned Prisma repository on `db()`, `requireTenantId()`, `Tx` type, conditional state transition |
| `src/modules/invoice/invoice.service.ts` | Business service: one transaction = state change + `audit.record(…, { tx })` + `outbox.enqueue(…, { tenantId, tx })`; event + job **after** commit |
| `src/modules/invoice/invoice.events.ts` | `defineEvent` with a schema |
| `src/modules/invoice/invoice.jobs.ts` | `defineJob` factory with injected handler |
| `src/modules/invoice/invoice.policy.ts` | `definePolicy` deciding `invoices:pay` per resource |
| `src/modules/invoice/invoice.plugin.ts` | Module plugin: DI bindings in `register`, event subscription in `boot`, `dependsOn` |
| `src/modules/invoice/invoice.routes.ts` | Routes with Zod validation, `meta.auth`, `meta.can` (RBAC + resource requirement), `canResource()` |
| `src/plugins/read-only-mode.plugin.ts` | A custom cross-cutting plugin: token + enricher + guard via metadata buckets, `RequestContext` augmentation |
| `tests/read-only-mode.test.ts` | `createTestApp`, `actingAs`, `MemoryAccessStore` grants, 503/400/403 paths |
| `tests/invoice.integration.test.ts` | Real Postgres + real auth (register/login/bearer) + Gate grants; validation 400, 401/403, policy, transactional audit + outbox (`relay()`), rollback of an audit entry |
| `prisma/invoice.prisma` | Tenant-owned model (`tenantId`, indexes, composite uniques) |

To apply them to another app, adapt names; do not copy `src/app.ts` over an
existing composition root — merge the plugin lines you need.

Re-validate:

```bash
docker run -d --name basalt-skill-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55499:5432 postgres:17-alpine
docker exec basalt-skill-pg psql -U postgres -c 'create database skill_check'
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55499/skill_check skills/basaltkit/scripts/validate.sh
docker rm -f basalt-skill-pg
```
