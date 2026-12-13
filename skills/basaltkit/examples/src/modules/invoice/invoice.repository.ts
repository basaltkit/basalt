import { createToken } from '@basaltkit/core'
import { db } from '@basaltkit/prisma'
import { requireTenantId } from '@basaltkit/tenancy'
import type { PrismaClient } from '#db/client.js'
import type { CreateInvoiceInput, Invoice } from './invoice.schema.js'

/** The interactive-transaction client Prisma hands to `$transaction(async (tx) => …)`. */
export type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]

interface InvoiceRow {
  id: string
  number: string
  amountCents: number
  status: string
  ownerId: string
  paidAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export const toInvoice = (r: InvoiceRow): Invoice => ({
  id: r.id,
  number: r.number,
  amountCents: r.amountCents,
  status: r.status as Invoice['status'],
  ownerId: r.ownerId,
  paidAt: r.paidAt ? r.paidAt.toISOString() : null,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
})

export interface InvoiceRepository {
  list(): Promise<Invoice[]>
  find(id: string): Promise<Invoice | null>
  create(input: CreateInvoiceInput & { ownerId: string }): Promise<Invoice>
  /** Marks an open invoice paid inside the caller's transaction; null when not open/not found. */
  markPaid(tx: Tx, id: string): Promise<Invoice | null>
}

/**
 * Tenant-owned rows. `db()` is the request's client (the tenancy-extended one
 * registered with prismaPlugin); `requireTenantId()` fails closed with
 * TENANT_REQUIRED (400) instead of silently dropping the filter.
 */
export class PrismaInvoiceRepository implements InvoiceRepository {
  private get records() {
    return db<PrismaClient>().invoice
  }

  async list(): Promise<Invoice[]> {
    const rows = await this.records.findMany({ where: { tenantId: requireTenantId() }, orderBy: { createdAt: 'asc' } })
    return rows.map(toInvoice)
  }

  async find(id: string): Promise<Invoice | null> {
    const row = await this.records.findFirst({ where: { id, tenantId: requireTenantId() } })
    return row ? toInvoice(row) : null
  }

  async create(input: CreateInvoiceInput & { ownerId: string }): Promise<Invoice> {
    return toInvoice(await this.records.create({ data: { ...input, tenantId: requireTenantId() } }))
  }

  async markPaid(tx: Tx, id: string): Promise<Invoice | null> {
    const tenantId = requireTenantId()
    // Conditional update = the state transition and its precondition in one statement.
    const { count } = await tx.invoice.updateMany({
      where: { id, tenantId, status: 'open' },
      data: { status: 'paid', paidAt: new Date() },
    })
    if (count === 0) return null
    return toInvoice(await tx.invoice.findFirstOrThrow({ where: { id, tenantId } }))
  }
}

export const INVOICE_REPOSITORY = createToken<InvoiceRepository>('invoice.repository')
