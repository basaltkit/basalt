import { createToken } from '@basaltkit/core'
import type { Audit } from '@basaltkit/audit'
import type { EventBus, Outbox } from '@basaltkit/events'
import { db } from '@basaltkit/prisma'
import type { PrismaClient } from '#db/client.js'
import { AUDIT_EVENTS, CourseDeactivated, OUTBOX_EVENTS, type CourseDeactivatedPayload } from './academic.events.js'
import { CourseCodeTakenError, CourseInactiveError, CourseNotFoundError } from './course.errors.js'
import { isUniqueViolation, type CourseRepository, type Tx } from './course.repository.js'
import type { Course, CourseList, CreateCourseInput, ListCoursesQuery, UpdateCourseInput } from './course.schema.js'

export interface CourseServiceDeps {
  repository: CourseRepository
  audit: Audit
  outbox: Outbox
  events: EventBus
  now?: () => Date
}

/**
 * Application service of the academic module — the only entry point to course
 * data (routes, commands and other modules go through it, never the repository).
 *
 * Authorization is NOT decided here: routes declare `meta.can` and the
 * permissions plugin enforces it before the handler runs. This service enforces
 * existence (404) and state rules (409).
 *
 * Every write runs in one transaction with its audit entry (`record(…, { tx })`,
 * so auditPlugin is configured with `events: []` — one audit source per fact).
 */
export class CourseService {
  private readonly now: () => Date

  constructor(private readonly deps: CourseServiceDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  private get client() {
    return db<PrismaClient>()
  }

  async list(query: ListCoursesQuery): Promise<CourseList> {
    const { items, total } = await this.deps.repository.list(query)
    return { items, total, limit: query.limit, offset: query.offset }
  }

  async get(id: string): Promise<Course> {
    const course = await this.deps.repository.find(id)
    if (!course) throw new CourseNotFoundError(id)
    return course
  }

  async create(input: CreateCourseInput): Promise<Course> {
    try {
      return await this.client.$transaction(async (tx) => {
        const course = await this.deps.repository.insert(tx, input)
        await this.deps.audit.record(AUDIT_EVENTS.created, { courseId: course.id, code: course.code }, { tx })
        return course
      })
    } catch (error) {
      // The unique index on `code` is the arbiter: concurrent creates with the same
      // code race in the database, exactly one commits, the others land here.
      if (isUniqueViolation(error)) throw new CourseCodeTakenError(input.code)
      throw error
    }
  }

  async update(id: string, input: UpdateCourseInput): Promise<Course> {
    return this.client.$transaction(async (tx) => {
      const course = await this.deps.repository.updateActive(tx, id, input)
      if (!course) throw await this.missingOrInactive(tx, id, 'update')
      await this.deps.audit.record(AUDIT_EVENTS.updated, { courseId: id, fields: Object.keys(input).sort() }, { tx })
      return course
    })
  }

  /**
   * The transactional showcase. In ONE transaction: the state transition, its
   * audit entry and its outbox entry — all commit or none. The in-process event
   * is emitted only after the commit, so no listener ever sees a rolled-back
   * state. 404 when the course does not exist, 409 when it is already inactive.
   */
  async deactivate(id: string): Promise<Course> {
    const course = await this.client.$transaction(async (tx) => {
      const deactivated = await this.deps.repository.deactivate(tx, id, this.now())
      if (!deactivated) throw await this.missingOrInactive(tx, id, 'deactivate')
      const payload: CourseDeactivatedPayload = {
        courseId: deactivated.id,
        code: deactivated.code,
        deactivatedAt: deactivated.deactivatedAt ?? this.now().toISOString(),
      }
      await this.deps.audit.record(AUDIT_EVENTS.deactivated, payload, { tx })
      await this.deps.outbox.enqueue(OUTBOX_EVENTS.deactivated, payload, { tx })
      return deactivated
    })

    // After commit. Listeners are best-effort in-process reactions; anything that
    // must happen is consumed from the outbox entry written above.
    await this.deps.events.emit(CourseDeactivated, {
      courseId: course.id,
      code: course.code,
      deactivatedAt: course.deactivatedAt ?? '',
    })
    return course
  }

  /** Why a conditional write matched no row: the course is missing (404) or not active (409). */
  private async missingOrInactive(tx: Tx, id: string, operation: 'update' | 'deactivate') {
    const existing = await this.deps.repository.find(id, tx)
    return existing ? new CourseInactiveError(id, operation) : new CourseNotFoundError(id)
  }
}

export const COURSE_SERVICE = createToken<CourseService>('academic.course.service')
