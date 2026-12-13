import { defineEvent } from '@basaltkit/events'
import { z } from 'zod'

/** Domain event, validated on emit. Listeners subscribe through the EVENTS bus. */
export const InvoicePaid = defineEvent(
  'invoice.paid',
  z.object({ invoiceId: z.string(), amountCents: z.number().int() }),
)
