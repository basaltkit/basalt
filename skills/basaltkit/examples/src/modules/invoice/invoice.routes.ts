import { ctx, type Container } from '@basaltkit/core'
import { HttpError, route } from '@basaltkit/fastify'
import { canResource, type CanResourceInput } from '@basaltkit/permissions'
import { z } from 'zod'
import { INVOICE_SERVICE } from './invoice.service.js'
import { CreateInvoiceSchema, InvoiceIdParams, InvoiceSchema, type Invoice } from './invoice.schema.js'

// Resolve per request from the request-scoped container (never at module scope:
// there is no context at import time). `container` is optional on RequestContext.
const service = () => (ctx().container as Container).get(INVOICE_SERVICE)

export const invoiceRoutes = [
  route({
    method: 'GET',
    url: '/invoices',
    meta: { auth: true, can: 'invoices:read' },
    response: { 200: z.array(InvoiceSchema) },
    async handler() {
      return service().list()
    },
  }),

  route({
    method: 'GET',
    url: '/invoices/:id',
    params: InvoiceIdParams,
    meta: { auth: true, can: 'invoices:read' },
    async handler({ params }) {
      const invoice = await service().get(params.id)
      if (!invoice) throw new HttpError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.')
      return invoice
    },
  }),

  route({
    method: 'POST',
    url: '/invoices',
    body: CreateInvoiceSchema, // invalid body → 400 HTTP_VALIDATION before the handler runs
    meta: { auth: true, can: 'invoices:create' },
    response: { 201: InvoiceSchema },
    async handler({ body, reply }) {
      return reply.code(201).send(await service().create(body))
    },
  }),

  route({
    method: 'POST',
    url: '/invoices/:id/pay',
    params: InvoiceIdParams,
    meta: {
      auth: true,
      // RBAC grant AND the resource policy (InvoicePolicy.pay) must both pass.
      can: [
        'invoices:pay',
        { permission: 'invoices:pay', resource: ({ params }: CanResourceInput) => service().get(params.id) },
      ],
    },
    async handler() {
      // The guard already loaded and authorized the invoice — read it back, don't reload.
      const invoice = canResource<Invoice>('invoices:pay')
      return service().pay(invoice.id)
    },
  }),
]
