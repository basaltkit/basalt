import { describe, expect, it, vi } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import type { Audit } from '@basaltkit/audit'
import { EventBus, type Outbox } from '@basaltkit/events'
import { Gate, GLOBAL_SCOPE, MemoryAccessStore } from '@basaltkit/permissions'
import { Prisma } from '#db/client.js'
import { ACADEMIC_ROLE_CATALOG, ACADEMIC_ROLES, COURSE_PERMISSIONS } from '../src/modules/academic/academic.permissions.js'
import { CourseDeactivated } from '../src/modules/academic/academic.events.js'
import { CourseService } from '../src/modules/academic/course.service.js'
import type { CourseRepository, Tx } from '../src/modules/academic/course.repository.js'
import { CreateCourseSchema, ListCoursesQuery, UpdateCourseSchema, type Course } from '../src/modules/academic/course.schema.js'

// ---------------------------------------------------------------------------
// Validation rules (Zod schemas used by the routes)

describe('course schemas', () => {
  const valid = { code: ' cs-bsc ', name: ' Computer Science ', degreeLevel: 'bachelor', durationYears: 3 }

  it('accepts a valid course and normalises the code to upper case', () => {
    const parsed = CreateCourseSchema.parse(valid)
    expect(parsed.code).toBe('CS-BSC')
    expect(parsed.name).toBe('Computer Science')
  })

  it.each([
    ['empty name', { name: '  ' }],
    ['unknown degree level', { degreeLevel: 'diploma' }],
    ['zero duration', { durationYears: 0 }],
    ['duration above the max', { durationYears: 11 }],
    ['fractional duration', { durationYears: 2.5 }],
    ['code with spaces', { code: 'CS BSC' }],
    ['code starting with "-"', { code: '-CS' }],
    ['code too long', { code: 'A'.repeat(21) }],
    ['status is not client-settable', { status: 'inactive' }],
  ])('rejects %s', (_label, patch) => {
    expect(CreateCourseSchema.safeParse({ ...valid, ...patch }).success).toBe(false)
  })

  it('requires the mandatory fields', () => {
    expect(CreateCourseSchema.safeParse({ code: 'X1' }).success).toBe(false)
  })

  it('update: at least one field, code and status are immutable', () => {
    expect(UpdateCourseSchema.safeParse({}).success).toBe(false)
    expect(UpdateCourseSchema.safeParse({ code: 'NEW' }).success).toBe(false)
    expect(UpdateCourseSchema.safeParse({ status: 'inactive' }).success).toBe(false)
    expect(UpdateCourseSchema.safeParse({ name: 'Renamed' }).success).toBe(true)
  })

  it('list query coerces and bounds paging', () => {
    expect(ListCoursesQuery.parse({ limit: '10' })).toEqual({ limit: 10, offset: 0 })
    expect(ListCoursesQuery.safeParse({ limit: '1000' }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Permission matrix — the real Gate with the module's role catalogue

describe('academic role catalogue (real Gate)', () => {
  const matrix: Record<string, Record<keyof typeof COURSE_PERMISSIONS, boolean>> = {
    [ACADEMIC_ROLES.admin]: { read: true, create: true, update: true, deactivate: true },
    [ACADEMIC_ROLES.staff]: { read: true, create: false, update: true, deactivate: false },
    none: { read: false, create: false, update: false, deactivate: false },
  }

  it.each(Object.entries(matrix))('%s', async (role, expected) => {
    const gate = new Gate({ store: new MemoryAccessStore(), roleCatalog: ACADEMIC_ROLE_CATALOG })
    const user = { id: `user-${role}` }
    if (role !== 'none') await gate.assignRole(user.id, role, GLOBAL_SCOPE)
    for (const [operation, permission] of Object.entries(COURSE_PERMISSIONS)) {
      expect(await gate.can(user, permission), `${role} ${operation}`).toBe(expected[operation as keyof typeof COURSE_PERMISSIONS])
    }
  })
})

// ---------------------------------------------------------------------------
// CourseService with fakes: ordering and error mapping, no database

const course = (over: Partial<Course> = {}): Course => ({
  id: '00000000-0000-4000-8000-000000000001',
  code: 'CS-BSC',
  name: 'Computer Science',
  description: null,
  degreeLevel: 'bachelor',
  durationYears: 3,
  status: 'active',
  deactivatedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
})

function harness(repo: Partial<CourseRepository>) {
  const calls: string[] = []
  const tx = { marker: 'tx' } as unknown as Tx
  // A fake Prisma client whose $transaction runs the callback then "commits".
  const client = {
    async $transaction<T>(fn: (t: Tx) => Promise<T>) {
      calls.push('begin')
      try {
        const result = await fn(tx)
        calls.push('commit')
        return result
      } catch (error) {
        calls.push('rollback')
        throw error
      }
    },
  }
  const audit = { record: vi.fn(async (event: string) => void calls.push(`audit:${event}`)) }
  const outbox = { enqueue: vi.fn(async (event: string) => void calls.push(`outbox:${event}`)) }
  const events = new EventBus()
  events.on(CourseDeactivated, () => void calls.push('event'))
  const service = new CourseService({
    repository: repo as CourseRepository,
    audit: audit as unknown as Audit,
    outbox: outbox as unknown as Outbox,
    events,
  })
  const run = <T>(fn: () => Promise<T>) => runWithContext({ db: client }, fn)
  return { service, run, calls, audit, outbox, tx }
}

describe('CourseService (unit, fakes)', () => {
  it('deactivate: data, audit and outbox inside the transaction; event only after commit', async () => {
    const h = harness({ deactivate: async () => course({ status: 'inactive', deactivatedAt: '2026-02-01T00:00:00.000Z' }) })
    const result = await h.run(() => h.service.deactivate(course().id))
    expect(result.status).toBe('inactive')
    expect(h.calls).toEqual([
      'begin',
      'audit:academic.course.deactivated',
      'outbox:academic.course.deactivated',
      'commit',
      'event',
    ])
    expect(h.audit.record).toHaveBeenCalledWith('academic.course.deactivated', expect.anything(), { tx: h.tx })
    expect(h.outbox.enqueue).toHaveBeenCalledWith('academic.course.deactivated', expect.anything(), { tx: h.tx })
  })

  it('deactivate: missing course → COURSE_NOT_FOUND (404), nothing written, no event', async () => {
    const h = harness({ deactivate: async () => null, find: async () => null })
    await expect(h.run(() => h.service.deactivate(course().id))).rejects.toMatchObject({ code: 'COURSE_NOT_FOUND', status: 404 })
    expect(h.calls).toEqual(['begin', 'rollback'])
  })

  it('deactivate: already inactive → COURSE_ALREADY_INACTIVE (409)', async () => {
    const h = harness({ deactivate: async () => null, find: async () => course({ status: 'inactive' }) })
    await expect(h.run(() => h.service.deactivate(course().id))).rejects.toMatchObject({
      code: 'COURSE_ALREADY_INACTIVE',
      status: 409,
    })
    expect(h.calls).not.toContain('event')
  })

  it('deactivate: an outbox failure rolls back and emits nothing', async () => {
    const h = harness({ deactivate: async () => course({ status: 'inactive' }) })
    h.outbox.enqueue.mockRejectedValueOnce(new Error('outbox down'))
    await expect(h.run(() => h.service.deactivate(course().id))).rejects.toThrow('outbox down')
    expect(h.calls).toEqual(['begin', 'audit:academic.course.deactivated', 'rollback'])
  })

  it('create: a unique violation on code becomes COURSE_CODE_TAKEN (409)', async () => {
    const unique = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' })
    const h = harness({
      insert: async () => {
        throw unique
      },
    })
    await expect(
      h.run(() => h.service.create({ code: 'CS-BSC', name: 'CS', degreeLevel: 'bachelor', durationYears: 3 })),
    ).rejects.toMatchObject({ code: 'COURSE_CODE_TAKEN', status: 409 })
  })

  it('update: inactive course → COURSE_INACTIVE (409), not 403', async () => {
    const h = harness({ updateActive: async () => null, find: async () => course({ status: 'inactive' }) })
    await expect(h.run(() => h.service.update(course().id, { name: 'X' }))).rejects.toMatchObject({
      code: 'COURSE_INACTIVE',
      status: 409,
    })
  })
})
