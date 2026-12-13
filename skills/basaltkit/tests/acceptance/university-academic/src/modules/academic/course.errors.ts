import { BasaltError } from '@basaltkit/core'

/**
 * Domain errors of the academic module. They extend BasaltError with a numeric
 * `status`, which @basaltkit/http maps to `{ error: { code, message, details } }`
 * with that status on every adapter — so the service stays HTTP-agnostic and
 * can be called from commands, jobs or other modules.
 */
export class CourseNotFoundError extends BasaltError {
  readonly status = 404
  constructor(id: string) {
    super('COURSE_NOT_FOUND', 'Course not found.', { details: { id } })
  }
}

export class CourseCodeTakenError extends BasaltError {
  readonly status = 409
  constructor(code: string) {
    super('COURSE_CODE_TAKEN', `A course with code ${code} already exists.`, { details: { code } })
  }
}

/** A state conflict — never a 403: the caller is allowed, the course is just not in the right state. */
export class CourseInactiveError extends BasaltError {
  readonly status = 409
  constructor(id: string, operation: 'update' | 'deactivate') {
    super(
      operation === 'deactivate' ? 'COURSE_ALREADY_INACTIVE' : 'COURSE_INACTIVE',
      operation === 'deactivate' ? 'Course is already inactive.' : 'Inactive courses cannot be changed.',
      { details: { id, status: 'inactive' } },
    )
  }
}
