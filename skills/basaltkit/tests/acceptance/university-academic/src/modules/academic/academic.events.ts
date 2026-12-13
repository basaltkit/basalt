import { defineEvent } from '@basaltkit/events'
import { z } from 'zod'

/**
 * Public contract of the academic module: other modules subscribe to these
 * (in-process, through the EVENTS bus) or consume the outbox entry of the same
 * name (durable, at-least-once). Payloads carry ids and facts, never documents.
 */
export const CourseDeactivatedPayload = z.object({
  courseId: z.string(),
  code: z.string(),
  deactivatedAt: z.string(),
})
export type CourseDeactivatedPayload = z.infer<typeof CourseDeactivatedPayload>

/** Emitted on the EventBus AFTER the deactivation committed. */
export const CourseDeactivated = defineEvent('academic.course.deactivated', CourseDeactivatedPayload)

/** Audit event names (one source per fact: recorded transactionally by the service). */
export const AUDIT_EVENTS = {
  created: 'academic.course.created',
  updated: 'academic.course.updated',
  deactivated: 'academic.course.deactivated',
} as const

/** Outbox event names (integration events for other modules / external systems). */
export const OUTBOX_EVENTS = {
  deactivated: 'academic.course.deactivated',
} as const
