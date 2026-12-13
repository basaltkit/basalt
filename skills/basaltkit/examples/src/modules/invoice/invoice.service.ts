import { createToken, ctx } from '@basaltkit/core'
import type { Audit } from '@basaltkit/audit'
import type { EventBus, Outbox } from '@basaltkit/events'
import { HttpError } from '@basaltkit/fastify'
import { db } from '@basaltkit/prisma'
import type { QueueManager } from '@basaltkit/queue'
import { requireTenantId } from '@basaltkit/tenancy'
import type { PrismaClient } from '#db/client.js'
import { InvoicePaid } from './invoice.events.js'
import type { sendReceiptJob } from './invoice.jobs.js'
import type { InvoiceRepository } from './invoice.repository.js'
import type { CreateInvoiceInput, Invoice } from './invoice.schema.js'

export interface InvoiceServiceDeps {
  repository: InvoiceRepository
  audit: Audit
  outbox: Outbox
  events: EventBus
  queue: QueueManager
  receiptJob: ReturnType<typeof sendReceiptJob>
}

export class InvoiceService {
  constructor(private readonly deps: InvoiceServiceDeps) {}

  list() {
    return this.deps.repository.list()
  }

  get(id: string) {
    return this.deps.repository.find(id)
  }

  async create(input: CreateInvoiceInput): Promise<Invoice> {
    const user = ctx().user as { id: string } | undefined
    if (!user) throw new HttpError(401, 'AUTH_REQUIRED', 'Authentication required')
    const invoice = await this.deps.repository.create({ ...input, ownerId: user.id })
    // Outside a transaction: the audit store writes on its own connection.
    await this.deps.audit.record('invoice.created', { invoiceId: invoice.id, number: invoice.number })
    return invoice
  }

  /**
   * One transaction: the state change, its audit entry and its outbox entry
   * commit together or not at all. In-process reactions (event bus, queue)
   * run only AFTER the commit, so they never observe a rolled-back state.
   */
  async pay(id: string): Promise<Invoice> {
    const tenantId = requireTenantId()
    const paid = await db<PrismaClient>().$transaction(async (tx) => {
      const invoice = await this.deps.repository.markPaid(tx, id)
      if (!invoice) return null
      const payload = { invoiceId: invoice.id, amountCents: invoice.amountCents }
      await this.deps.audit.record('invoice.paid', payload, { tx })
      await this.deps.outbox.enqueue(InvoicePaid.name, payload, { tenantId, tx })
      return invoice
    })
    if (!paid) throw new HttpError(409, 'INVOICE_NOT_PAYABLE', 'Invoice is not open.')

    await this.deps.events.emit(InvoicePaid, { invoiceId: paid.id, amountCents: paid.amountCents })
    await this.deps.queue.dispatch(this.deps.receiptJob, { tenantId, invoiceId: paid.id })
    return paid
  }
}

export const INVOICE_SERVICE = createToken<InvoiceService>('invoice.service')
