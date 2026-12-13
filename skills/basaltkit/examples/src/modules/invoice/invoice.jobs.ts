import { defineJob } from '@basaltkit/queue'
import { z } from 'zod'

export const ReceiptPayload = z.object({ tenantId: z.string(), invoiceId: z.string() })
export type ReceiptPayload = z.infer<typeof ReceiptPayload>

/**
 * A job FACTORY: the worker's context carries tenant/user ids, not the DI
 * container, so the handler is injected by whoever owns the services
 * (src/app.ts resolves it lazily, after boot). Handlers must be idempotent:
 * every broker driver delivers at-least-once.
 */
export const sendReceiptJob = (handle: (payload: ReceiptPayload) => Promise<void>) =>
  defineJob<ReceiptPayload>({
    name: 'invoice.send-receipt',
    queue: 'invoices',
    schema: ReceiptPayload,
    attempts: 3,
    backoff: { type: 'exponential', delay: '30s' },
    handle,
  })
