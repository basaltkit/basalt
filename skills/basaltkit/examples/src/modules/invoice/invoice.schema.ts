import { z } from 'zod'

export const InvoiceStatus = z.enum(['open', 'paid'])

export const InvoiceSchema = z.object({
  id: z.string(),
  number: z.string(),
  amountCents: z.number().int(),
  status: InvoiceStatus,
  ownerId: z.string(),
  paidAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Invoice = z.infer<typeof InvoiceSchema>

export const CreateInvoiceSchema = z.object({
  number: z.string().trim().min(1).max(40),
  amountCents: z.number().int().positive(),
})
export type CreateInvoiceInput = z.infer<typeof CreateInvoiceSchema>

export const InvoiceIdParams = z.object({ id: z.string().min(1) })
