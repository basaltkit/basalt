# Events, outbox, queues, scheduler

Choose by guarantee:

| Need | Mechanism | Guarantee |
| --- | --- | --- |
| In-process reaction, same request | `EventBus.emit` | runs now, in series; lost on crash; listener failures surface to the emitter |
| Framework extension point | `hooks.on/emit` (core.md) | same, but for framework moments |
| Must happen iff the write committed (integrations, cross-module, webhooks) | Outbox `enqueue(…, { tx })` + relay | at-least-once, survives crashes |
| Slow / retryable / scheduled-later work | Queue job | at-least-once on broker drivers; inline on the sync driver |
| Run an event listener on a worker | `queuedOn(bus, manager, Event, handler)` | queue semantics |
| Periodic work | `@basaltkit/scheduler` | once per tick (per server, or `.onOneServer()` with a lock) |

## Domain events — `@basaltkit/events`

```ts
import { defineEvent, EVENTS, eventsPlugin } from '@basaltkit/events'
import { z } from 'zod'

export const InvoicePaid = defineEvent('invoice.paid', z.object({ invoiceId: z.string(), amountCents: z.number().int() }))

// subscribe — in a plugin's boot()
container.get(EVENTS).on(InvoicePaid, async ({ invoiceId }, meta) => { … }, { priority: 0 })
container.get(EVENTS).on('invoice.*', handler)   // * = one segment, ** = any suffix

// publish — payload validated against the schema (EVENT_INVALID otherwise)
await container.get(EVENTS).emit(InvoicePaid, { invoiceId, amountCents })
```

No free `on()`/`emit()` functions — they are `EventBus` methods on the
`EVENTS` singleton (`eventsPlugin()` registers it). Emit **after** the
transaction commits. Name events `<aggregate>.<past-tense>`.

`emit` awaits every listener and rethrows their failures: a throwing
listener turns an already-committed operation into a 500 (and a client retry
into a 409). Listeners for best-effort side effects catch and log their own
errors; anything that must happen goes through the outbox. `auditPlugin`
records every emitted event by default — see audit.md before combining it
with `audit.record(…, { tx })`.

## Transactional outbox

```ts
import { outboxPlugin, OUTBOX } from '@basaltkit/events'
import { prismaOutboxStore } from '@basaltkit/events-prisma'   // or sqliteOutboxStore; MemoryOutboxStore = dev only

outboxPlugin({
  store: prismaOutboxStore(prisma, { claim: true }).store,  // claim: safe with several replicas (needs lockedUntil/lockedBy columns)
  dispatch: async (entry) => { /* deliver entry.event / entry.payload / entry.tenantId; throw to retry */ },
  intervalMs: 1_000,                     // relay timer; omit to relay manually
  // maxAttempts (10), backoff, concurrency, tenantConcurrency, onDead, onFlushError
})

// inside the business transaction:
await container.get(OUTBOX).enqueue('invoice.paid', payload, { tenantId, tx })
// drain now (tests, commands): await container.get(OUTBOX).relay()
```

- `captureEvents: ['invoice.*']` records bus events automatically but **not
  transactionally** — use explicit `enqueue(…, { tx })` when the event must
  match the data.
- `dispatch` must be idempotent (at-least-once): dedupe on `entry.id`.
- Dead entries (exhausted attempts) stay in the store with `lastError`; wire
  `onDead` to alerting.

## Queues — `@basaltkit/queue` (+ a backend)

```ts
import { defineJob, queuePlugin, QUEUE } from '@basaltkit/queue'
// production backends: bullmqQueuePlugin (@basaltkit/queue-bullmq), rabbitmqQueuePlugin, sqsQueuePlugin, kafkaQueuePlugin

export const sendReceiptJob = (handle: (p: ReceiptPayload) => Promise<void>) =>
  defineJob<ReceiptPayload>({
    name: 'invoice.send-receipt',   // unique per manager; routing key producer↔worker
    queue: 'invoices',              // must match a worker's queue
    schema: ReceiptPayload,         // validated at dispatch (JOB_INVALID)
    attempts: 3,
    backoff: { type: 'exponential', delay: '30s' },
    handle,
  })
```

**Jobs and DI.** The worker restores `requestId`, `tenant`/`tenantId` and a
minimal `user: { id }` from the envelope — **not** the container and not the
db client. Build jobs with a factory and give them a handler that resolves
services lazily from the app (validated pattern):

```ts
export function buildApp(options: BuildAppOptions = {}) {
  const receiptJob = sendReceiptJob(async ({ tenantId, invoiceId }) => {
    await app.container.get(TENANCY).run(tenantId, () =>       // attaches db/cache/storage for the tenant
      app.container.get(INVOICE_SERVICE).sendReceipt(invoiceId))
  })
  const app = createApp({
    plugins: [
      queuePlugin({ jobs: [receiptJob], ...(options.queueDriver ? { driver: options.queueDriver } : {}) }),
      invoicePlugin({ receiptJob }),   // the module dispatches the SAME instance
      // …
    ],
  })
  return app
}
// dispatch: await container.get(QUEUE).dispatch(receiptJob, { tenantId, invoiceId }, { delay: '5m' })
```

- `queuePlugin({ jobs })` without `driver` = **sync driver**: runs inline,
  errors reject `dispatch()`, at-most-once. Inline does **not** mean "in the
  request's context": even on the sync driver the handler runs in a fresh
  context rebuilt from the envelope (tenant id, user id) — no `db`, no
  container. Code that works with the sync driver in a request therefore
  needs the same `tenancy.run` as on a broker. Fine for dev/tests; production
  uses a broker plugin with `jobs` + `workers: [{ queue, concurrency }]`
  (same `jobs` list in producer and worker processes).
- Handlers must be idempotent (upserts, unique constraints, "already done?").
- Put the tenant id in the payload when the handler needs `tenancy.run`; the
  context's tenant is restored but `db()` is only attached by `tenancy.run`.
- Production hardening: `signingKey` (HMAC envelopes), `onJobFailed`, retention
  (`removeOnComplete/removeOnFail`), `basalt queue:*` inspection commands.
- Tests: `fakeQueue()` from `@basaltkit/testing` captures dispatches
  (`assertDispatched`) instead of running them.

## Scheduler — `@basaltkit/scheduler`

```ts
schedulerPlugin({
  define: (schedule) => {
    schedule.call('close-overdue', () => app.container.get(INVOICE_SERVICE).closeOverdue()).daily().at('03:00')
    // .everyMinute(), .hourly(), .weekly(), .monthly(), .cron('…'), .timezone('Africa/Luanda'),
    // .withoutOverlapping(), .onOneServer() (needs a lock store) — check the installed .d.ts
  },
})
```

`define` receives only the `Scheduler`; tasks run outside any request and
tenant — resolve services from `app.container` lazily and iterate tenants with
`tenancy.forEach` + `tenancy.run`. With several replicas use `.onOneServer()`
or a single scheduler process. `basalt schedule:list` shows the entries.
