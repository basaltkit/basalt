# Audit trail — `@basaltkit/audit`

Who did what, when, in which tenant — append-only, optionally hash-chained.
(For a human-readable feed use `@basaltkit/activity`; the audit trail is the
record of evidence.)

```ts
import { auditPlugin, AUDIT } from '@basaltkit/audit'
import { prismaAuditStore } from '@basaltkit/audit-prisma'   // or auditSqlite…; MemoryAuditStore = dev only

auditPlugin({
  store: prismaAuditStore(prisma).store,   // the UNSCOPED base client
  // hooks: captured by default (auth:*, permission:*, team:* …) — select with `hooks`
  // events: ['**'] by default — EVERY EventBus event is recorded too (source 'event', after the emit,
  //   outside your transaction). If you record business facts yourself with record(…, { tx }), set
  //   events: [] (or list only patterns you do not record manually) — otherwise each action is audited twice.
  // redact: defaultAuditRedactor (secrets masked) | piiMinimizingRedactor | your own
  // integrity: { … } hash chain / signing key — read AuditPluginOptions in the installed .d.ts
  // actor: (c) => c?.user?.id ?? (c?.apiKey?.serviceId ? `svc:${c.apiKey.serviceId}` : undefined)
})
```

## Recording

```ts
const audit = container.get(AUDIT)

await audit.record('invoice.created', { invoiceId, number })          // actor/tenant/requestId/ip from ctx()
await audit.record('report.generated', { rows }, { tenantId: 'acme', actorId: 'job:nightly' }) // outside a request
await db.$transaction(async (tx) => {
  await tx.invoice.updateMany({ … })
  await audit.record('invoice.paid', { invoiceId }, { tx })            // commits / rolls back WITH the change
})
```

- Without `{ tx }`, `record()` writes on the store's own connection — a later
  rollback would leave an entry for a change that never happened. Inside a
  transaction always pass `tx` (store must implement `inTransaction`: prisma
  and sqlite stores do; memory throws).
- The scope can only narrow: inside a tenant/user context a different
  `tenantId`/`actorId` throws. Never forward client input into the scope.
- Payloads are frozen copies and redacted by the configured redactor; don't
  put secrets or full documents in them — ids and the facts that changed.
- With a hash chain, concurrent writers to one chain may hit
  `AuditChainConflictError` (409): retry the transaction.
- Prefer hooks capture for framework actions (logins, grants are already
  audited) and explicit `record(…, { tx })` for business facts. Pick ONE
  source per fact: transactional `record()` (recommended) or event capture.
- `AuditEntry.source` is `'manual'` (record), `'hook'` or `'event'` — filter on
  it when asserting in tests.

## Reading / verifying

```ts
await audit.trail({ event: 'invoice.paid', since, limit })     // in a request: forced to ctx().tenant
await audit.trail({ tenantId: 'acme', event: 'invoice.paid' })  // outside a context: pin one tenant
await audit.systemTrail({ … })     // deliberate cross-tenant read (operators) — not for tenant users
await audit.verify({ tenantId: 'acme' })  // integrity check of the chain
```

Inside a tenant context `trail()` always uses the context tenant (a
different `tenantId` in the query is overridden). With tenancy active and no
tenant at all, `trail()` throws (plain `Error`, "requires a tenant in context
or an explicit `tenantId`") instead of returning every tenant's rows. Erasure requests (GDPR) go through
`audit.redact(entryId, …)`, which keeps the chain verifiable — never delete or
update audit rows directly. `@basaltkit/audit-viewer` provides UI routes.
