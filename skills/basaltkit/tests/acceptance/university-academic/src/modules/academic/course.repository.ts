import { createToken } from '@basaltkit/core'
import { db } from '@basaltkit/prisma'
import { Prisma, type PrismaClient } from '#db/client.js'
import type { Course, CreateCourseInput, ListCoursesQuery, UpdateCourseInput } from './course.schema.js'

/** The interactive-transaction client Prisma hands to `$transaction(async (tx) => …)`. */
export type Tx = Prisma.TransactionClient

interface CourseRow {
  id: string
  code: string
  name: string
  description: string | null
  degreeLevel: Course['degreeLevel']
  durationYears: number
  status: Course['status']
  deactivatedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

// Map the Prisma row (Date columns) to the API type (ISO-string timestamps).
export const toCourse = (r: CourseRow): Course => ({
  id: r.id,
  code: r.code,
  name: r.name,
  description: r.description,
  degreeLevel: r.degreeLevel,
  durationYears: r.durationYears,
  status: r.status,
  deactivatedAt: r.deactivatedAt ? r.deactivatedAt.toISOString() : null,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
})

/** True when `error` is Postgres' unique violation surfaced by Prisma (P2002). */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

export interface CourseRepository {
  list(query: ListCoursesQuery): Promise<{ items: Course[]; total: number }>
  find(id: string, tx?: Tx): Promise<Course | null>
  findByCode(code: string): Promise<Course | null>
  insert(tx: Tx, input: CreateCourseInput): Promise<Course>
  /** Updates an ACTIVE course; null when it does not exist or is not active. */
  updateActive(tx: Tx, id: string, input: UpdateCourseInput): Promise<Course | null>
  /** `active -> inactive` in ONE conditional statement; null when not found or already inactive. */
  deactivate(tx: Tx, id: string, at: Date): Promise<Course | null>
}

/**
 * Prisma-backed. Single-tenant: no tenant filter (the university is a domain
 * entity, not a tenant). `db()` is the request's client registered by
 * prismaPlugin — read lazily, never captured at construction.
 */
export class PrismaCourseRepository implements CourseRepository {
  private get client() {
    return db<PrismaClient>()
  }

  async list(query: ListCoursesQuery): Promise<{ items: Course[]; total: number }> {
    const where: Prisma.CourseWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.degreeLevel ? { degreeLevel: query.degreeLevel } : {}),
    }
    const [rows, total] = await Promise.all([
      this.client.course.findMany({ where, orderBy: { code: 'asc' }, take: query.limit, skip: query.offset }),
      this.client.course.count({ where }),
    ])
    return { items: rows.map(toCourse), total }
  }

  async find(id: string, tx?: Tx): Promise<Course | null> {
    const row = await (tx ?? this.client).course.findUnique({ where: { id } })
    return row ? toCourse(row) : null
  }

  async findByCode(code: string): Promise<Course | null> {
    const row = await this.client.course.findUnique({ where: { code } })
    return row ? toCourse(row) : null
  }

  async insert(tx: Tx, input: CreateCourseInput): Promise<Course> {
    return toCourse(
      await tx.course.create({
        data: {
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          degreeLevel: input.degreeLevel,
          durationYears: input.durationYears,
        },
      }),
    )
  }

  async updateActive(tx: Tx, id: string, input: UpdateCourseInput): Promise<Course | null> {
    // Precondition (still active) and write in one statement: a concurrent
    // deactivation cannot slip between a read and this update.
    const { count } = await tx.course.updateMany({ where: { id, status: 'active' }, data: input })
    if (count === 0) return null
    return this.find(id, tx)
  }

  async deactivate(tx: Tx, id: string, at: Date): Promise<Course | null> {
    // Conditional update = the state transition and its precondition in one
    // statement. Under concurrency Postgres serialises the row lock and re-checks
    // `status = 'active'`, so exactly one caller gets count = 1.
    const { count } = await tx.course.updateMany({
      where: { id, status: 'active' },
      data: { status: 'inactive', deactivatedAt: at },
    })
    if (count === 0) return null
    return this.find(id, tx)
  }
}

export const COURSE_REPOSITORY = createToken<CourseRepository>('academic.course.repository')
