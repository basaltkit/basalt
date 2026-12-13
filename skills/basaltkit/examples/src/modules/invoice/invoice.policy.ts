import { definePolicy } from '@basaltkit/permissions'
import type { Invoice } from './invoice.schema.js'

/**
 * Resource policy: decides WHO may pay ONE invoice (`invoices:pay`). It only runs
 * when a resource is passed (a `meta.can` resource requirement, or
 * gate.can(user, perm, invoice)). State preconditions ("is it still open?") are
 * not authorization: the service answers them with 409, so a caller is never
 * told "forbidden" for a request that is merely out of date.
 */
export const InvoicePolicy = definePolicy<Invoice>('invoices', {
  pay: (user, invoice) => invoice.ownerId === user.id,
})
