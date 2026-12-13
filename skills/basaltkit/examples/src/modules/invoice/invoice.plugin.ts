import { definePlugin } from '@basaltkit/core'
import { AUDIT } from '@basaltkit/audit'
import { EVENTS, OUTBOX } from '@basaltkit/events'
import { LOGGER } from '@basaltkit/logger'
import { QUEUE } from '@basaltkit/queue'
import { InvoicePaid } from './invoice.events.js'
import type { sendReceiptJob } from './invoice.jobs.js'
import { INVOICE_REPOSITORY, PrismaInvoiceRepository } from './invoice.repository.js'
import { INVOICE_SERVICE, InvoiceService } from './invoice.service.js'

export interface InvoicePluginOptions {
  /** The SAME job instance given to the queue plugin's `jobs`. */
  receiptJob: ReturnType<typeof sendReceiptJob>
}

export const invoicePlugin = (options: InvoicePluginOptions) =>
  definePlugin({
    name: 'app:invoice',
    // Boot after the services it resolves and subscribes to.
    dependsOn: ['basalt:events', 'basalt:audit', 'basalt:outbox', 'basalt:queue', 'basalt:logger'],
    // register: bindings only — no I/O, no resolving other plugins' services eagerly.
    register({ container }) {
      container.singleton(INVOICE_REPOSITORY, () => new PrismaInvoiceRepository())
      container.singleton(
        INVOICE_SERVICE,
        (c) =>
          new InvoiceService({
            repository: c.get(INVOICE_REPOSITORY),
            audit: c.get(AUDIT),
            outbox: c.get(OUTBOX),
            events: c.get(EVENTS),
            queue: c.get(QUEUE),
            receiptJob: options.receiptJob,
          }),
      )
    },
    // boot: subscribe. An in-process listener for a side effect that may be lost on a crash;
    // anything that must survive one goes through the outbox (see InvoiceService.pay).
    boot({ container }) {
      const logger = container.get(LOGGER)
      container.get(EVENTS).on(InvoicePaid, ({ invoiceId, amountCents }) => {
        logger.info({ invoiceId, amountCents }, 'invoice paid')
      })
    },
  })
