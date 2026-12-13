import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { BasaltApp } from '@basaltkit/core'
import { AUDIT } from '@basaltkit/audit'
import { EVENTS, OUTBOX, type OutboxEntry } from '@basaltkit/events'
import { FASTIFY } from '@basaltkit/fastify'
import { GATE, GLOBAL_SCOPE } from '@basaltkit/permissions'
import { ACADEMIC_ROLES, CourseDeactivated, type AcademicRole } from '../src/modules/academic/index.js'

// Real PostgreSQL (UNIVERSITY_ACADEMIC_TEST_DATABASE_URL, migrated by
// tests/global-setup.ts), real auth (register → login → bearer token) and the
// real Gate with the Prisma access store. Skips when no database is configured.
const hasDb = Boolean(process.env['UNIVERSITY_ACADEMIC_DATABASE_URL'])

type Method = 'GET' | 'POST' | 'PATCH'
interface Actor {
  id: string
  headers: Record<string, string>
}

describe.skipIf(!hasDb)('academic courses (integration: Postgres + real auth + permissions)', () => {
  let app: BasaltApp
  let prisma: typeof import('../src/db.js')['prisma']
  const dispatched: OutboxEntry[] = []
  let admin: Actor
  let staff: Actor
  let nobody: Actor

  const server = () => app.container.get(FASTIFY)
  const call = async (method: Method, url: string, actor?: Actor, payload?: unknown) =>
    server().inject({ method, url, headers: actor?.headers ?? {}, ...(payload === undefined ? {} : { payload: payload as object }) })

  /** Registers and logs in a fresh user through the real auth routes; optionally assigns an academic role via the Gate. */
  async function signIn(role?: AcademicRole): Promise<Actor> {
    const email = `u-${randomUUID()}@university.test`
    const password = 'correct horse battery staple'
    expect((await server().inject({ method: 'POST', url: '/auth/register', payload: { email, password } })).statusCode).toBe(202)
    const login = await server().inject({ method: 'POST', url: '/auth/login', payload: { email, password } })
    expect(login.statusCode).toBe(200)
    const { user, accessToken } = login.json()
    if (role) await app.container.get(GATE).assignRole(user.id, role, GLOBAL_SCOPE)
    return { id: user.id, headers: { authorization: `Bearer ${accessToken}` } }
  }

  const newCode = () => `T-${randomUUID().slice(0, 8).toUpperCase()}`
  const validCourse = (over: Record<string, unknown> = {}) => ({
    code: newCode(),
    name: 'Computer Science',
    description: 'BSc in Computer Science',
    degreeLevel: 'bachelor',
    durationYears: 3,
    ...over,
  })
  async function createCourse(over: Record<string, unknown> = {}) {
    const res = await call('POST', '/courses', admin, validCourse(over))
    expect(res.statusCode).toBe(201)
    return res.json() as { id: string; code: string; status: string }
  }

  /** Audit rows / outbox rows written for one course (read straight from the tables). */
  const auditRows = (courseId: string, event?: string) =>
    prisma.auditEntry.findMany({ where: { ...(event ? { event } : {}), payload: { contains: courseId } } })
  const outboxRows = (courseId: string) => prisma.outboxEntry.findMany({ where: { payload: { contains: courseId } } })

  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js') // dynamic: env.ts validates at import
    prisma = (await import('../src/db.js')).prisma
    app = await buildApp({
      logLevel: 'silent',
      relayOutbox: false, // drained explicitly with OUTBOX.relay()
      dispatchOutbox: async (entry) => {
        dispatched.push(entry)
      },
    }).boot()
    admin = await signIn(ACADEMIC_ROLES.admin)
    staff = await signIn(ACADEMIC_ROLES.staff)
    nobody = await signIn()
  })
  afterAll(async () => {
    await app?.shutdown()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // 1 -----------------------------------------------------------------------
  it('creates a valid course (201), normalising the code, with one audit entry', async () => {
    const code = newCode()
    const res = await call('POST', '/courses', admin, validCourse({ code: `  ${code.toLowerCase()} ` }))
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body).toMatchObject({ code, name: 'Computer Science', degreeLevel: 'bachelor', durationYears: 3, status: 'active', deactivatedAt: null })
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/)
    const row = await prisma.course.findUnique({ where: { id: body.id } })
    expect(row?.code).toBe(code)
    const audits = await auditRows(body.id, 'academic.course.created')
    expect(audits).toHaveLength(1)
    expect(audits[0]?.actorId).toBe(admin.id)
  })

  // 2 -----------------------------------------------------------------------
  it('rejects a duplicate code with 409 COURSE_CODE_TAKEN (case-insensitive)', async () => {
    const { code } = await createCourse()
    for (const variant of [code, code.toLowerCase()]) {
      const res = await call('POST', '/courses', admin, validCourse({ code: variant }))
      expect(res.statusCode).toBe(409)
      expect(res.json().error.code).toBe('COURSE_CODE_TAKEN')
    }
    expect(await prisma.course.count({ where: { code } })).toBe(1)
  })

  // 3 -----------------------------------------------------------------------
  it('answers 400 HTTP_VALIDATION for invalid bodies, params and queries', async () => {
    const invalidBodies = [
      {},
      validCourse({ name: '' }),
      validCourse({ degreeLevel: 'diploma' }),
      validCourse({ durationYears: 0 }),
      validCourse({ durationYears: 42 }),
      validCourse({ durationYears: '3' }),
      validCourse({ code: 'bad code!' }),
      validCourse({ status: 'inactive' }),
    ]
    for (const payload of invalidBodies) {
      const res = await call('POST', '/courses', admin, payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      expect(res.json().error.code).toBe('HTTP_VALIDATION')
    }
    const { id } = await createCourse()
    expect((await call('PATCH', `/courses/${id}`, admin, {})).statusCode).toBe(400)
    expect((await call('PATCH', `/courses/${id}`, admin, { code: 'NEW-CODE' })).statusCode).toBe(400)
    expect((await call('GET', '/courses/not-a-uuid', admin)).statusCode).toBe(400)
    expect((await call('POST', '/courses/not-a-uuid/deactivate', admin)).statusCode).toBe(400)
    expect((await call('GET', '/courses?status=archived', admin)).statusCode).toBe(400)
  })

  // 4 -----------------------------------------------------------------------
  it('lists (with filters and paging) and gets one; unknown id → 404', async () => {
    const a = await createCourse({ degreeLevel: 'doctorate', durationYears: 4 })
    const list = await call('GET', '/courses?degreeLevel=doctorate&status=active&limit=100', staff)
    expect(list.statusCode).toBe(200)
    const page = list.json()
    expect(page).toMatchObject({ limit: 100, offset: 0 })
    expect(page.total).toBeGreaterThanOrEqual(1)
    expect(page.items.map((c: { id: string }) => c.id)).toContain(a.id)
    expect(page.items.every((c: { degreeLevel: string; status: string }) => c.degreeLevel === 'doctorate' && c.status === 'active')).toBe(true)

    const one = await call('GET', `/courses/${a.id}`, staff)
    expect(one.statusCode).toBe(200)
    expect(one.json()).toMatchObject({ id: a.id, code: a.code, degreeLevel: 'doctorate' })

    const missing = await call('GET', `/courses/${randomUUID()}`, staff)
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('COURSE_NOT_FOUND')
  })

  // 5 -----------------------------------------------------------------------
  it('updates a course (staff allowed); missing → 404; inactive → 409', async () => {
    const { id } = await createCourse()
    const res = await call('PATCH', `/courses/${id}`, staff, { name: 'Software Engineering', durationYears: 4, description: null })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ id, name: 'Software Engineering', durationYears: 4, description: null })
    const audits = await auditRows(id, 'academic.course.updated')
    expect(audits).toHaveLength(1)
    expect(audits[0]?.actorId).toBe(staff.id)

    expect((await call('PATCH', `/courses/${randomUUID()}`, staff, { name: 'x' })).statusCode).toBe(404)

    expect((await call('POST', `/courses/${id}/deactivate`, admin)).statusCode).toBe(200)
    const inactive = await call('PATCH', `/courses/${id}`, admin, { name: 'Too late' })
    expect(inactive.statusCode).toBe(409)
    expect(inactive.json().error.code).toBe('COURSE_INACTIVE')
  })

  // 6 -----------------------------------------------------------------------
  it('deactivates (200); again → 409 COURSE_ALREADY_INACTIVE (never 403); missing → 404', async () => {
    const { id } = await createCourse()
    const res = await call('POST', `/courses/${id}/deactivate`, admin)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ id, status: 'inactive' })
    expect(res.json().deactivatedAt).toEqual(expect.any(String))

    const again = await call('POST', `/courses/${id}/deactivate`, admin)
    expect(again.statusCode).toBe(409)
    expect(again.json().error.code).toBe('COURSE_ALREADY_INACTIVE')

    const missing = await call('POST', `/courses/${randomUUID()}/deactivate`, admin)
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('COURSE_NOT_FOUND')
  })

  // 7 -----------------------------------------------------------------------
  it('refuses unauthenticated callers with 401 on every operation', async () => {
    const { id } = await createCourse()
    const requests: [Method, string, unknown?][] = [
      ['GET', '/courses'],
      ['GET', `/courses/${id}`],
      ['POST', '/courses', validCourse()],
      ['PATCH', `/courses/${id}`, { name: 'x' }],
      ['POST', `/courses/${id}/deactivate`],
    ]
    for (const [method, url, payload] of requests) {
      const res = await call(method, url, undefined, payload)
      expect(res.statusCode, `${method} ${url}`).toBe(401)
      expect(res.json().error.code).toBe('AUTH_REQUIRED')
    }
    const forged = await call('GET', '/courses', { id: 'x', headers: { authorization: 'Bearer not.a.jwt' } })
    expect(forged.statusCode).toBe(401)
    expect((await prisma.course.findUnique({ where: { id } }))?.status).toBe('active')
  })

  // 8 -----------------------------------------------------------------------
  it('refuses a signed-in user without an academic role with 403 on every operation', async () => {
    const { id } = await createCourse()
    const requests: [Method, string, unknown?][] = [
      ['GET', '/courses'],
      ['GET', `/courses/${id}`],
      ['POST', '/courses', validCourse()],
      ['PATCH', `/courses/${id}`, { name: 'x' }],
      ['POST', `/courses/${id}/deactivate`],
      ['POST', '/courses', { garbage: true }], // guards run before validation: 403, not 400
    ]
    for (const [method, url, payload] of requests) {
      const res = await call(method, url, nobody, payload)
      expect(res.statusCode, `${method} ${url}`).toBe(403)
      expect(res.json().error.code).toBe('PERMISSION_DENIED')
    }
    expect((await prisma.course.findUnique({ where: { id } }))?.status).toBe('active')
  })

  // 9 -----------------------------------------------------------------------
  it('enforces the permission matrix per profile', async () => {
    const expected: Record<string, Record<'read' | 'create' | 'update' | 'deactivate', boolean>> = {
      admin: { read: true, create: true, update: true, deactivate: true },
      staff: { read: true, create: false, update: true, deactivate: false },
      nobody: { read: false, create: false, update: false, deactivate: false },
    }
    const actors: Record<string, Actor> = { admin, staff, nobody }
    for (const [name, allowed] of Object.entries(expected)) {
      const actor = actors[name]!
      const { id } = await createCourse()
      const outcomes = {
        read: (await call('GET', `/courses/${id}`, actor)).statusCode,
        create: (await call('POST', '/courses', actor, validCourse())).statusCode,
        update: (await call('PATCH', `/courses/${id}`, actor, { name: `by ${name}` })).statusCode,
        deactivate: (await call('POST', `/courses/${id}/deactivate`, actor)).statusCode,
      }
      expect(outcomes, name).toEqual({
        read: allowed.read ? 200 : 403,
        create: allowed.create ? 201 : 403,
        update: allowed.update ? 200 : 403,
        deactivate: allowed.deactivate ? 200 : 403,
      })
    }
  })

  // 10 ----------------------------------------------------------------------
  it('rolls everything back when a write inside the transaction fails', async () => {
    const emitted = vi.fn()
    const off = app.container.get(EVENTS).on(CourseDeactivated, emitted)
    try {
      // The service holds the container's singletons, so spies on them reach it.
      const failures = [
        () => vi.spyOn(app.container.get(OUTBOX), 'enqueue').mockRejectedValueOnce(new Error('outbox down')),
        () => vi.spyOn(app.container.get(AUDIT), 'record').mockRejectedValueOnce(new Error('audit down')),
      ]
      for (const fail of failures) {
        const { id } = await createCourse()
        const spy = fail()
        const res = await call('POST', `/courses/${id}/deactivate`, admin)
        expect(res.statusCode).toBe(500)
        expect(res.json().error.message).not.toContain('down') // internals never leak
        expect(spy).toHaveBeenCalledWith(expect.any(String), expect.anything(), expect.objectContaining({ tx: expect.anything() }))

        const row = await prisma.course.findUnique({ where: { id } })
        expect(row?.status).toBe('active')
        expect(row?.deactivatedAt).toBeNull()
        expect(await auditRows(id, 'academic.course.deactivated')).toHaveLength(0)
        expect(await outboxRows(id)).toHaveLength(0)
        spy.mockRestore()

        // And the course is still deactivatable afterwards — nothing half-done.
        expect((await call('POST', `/courses/${id}/deactivate`, admin)).statusCode).toBe(200)
      }
      // Only the two successful retries emitted the event.
      expect(emitted).toHaveBeenCalledTimes(2)
    } finally {
      off()
    }
  })

  // 11 + 12 -----------------------------------------------------------------
  it('commits business change + audit + outbox together, audits once, emits after commit', async () => {
    const { id, code } = await createCourse()
    const seenByListener: string[] = []
    const off = app.container.get(EVENTS).on(CourseDeactivated, async ({ courseId }) => {
      if (courseId !== id) return
      // Read on the pool, OUTSIDE the transaction: only committed data is visible.
      const row = await prisma.course.findUnique({ where: { id } })
      seenByListener.push(row?.status ?? 'missing')
    })
    try {
      expect((await call('POST', `/courses/${id}/deactivate`, admin)).statusCode).toBe(200)
    } finally {
      off()
    }
    expect(seenByListener).toEqual(['inactive']) // the event ran after the commit

    const row = await prisma.course.findUniqueOrThrow({ where: { id } })
    expect(row.status).toBe('inactive')

    // Exactly one audit entry for the fact, written by the service (source manual),
    // even though CourseDeactivated was also emitted on the bus (auditPlugin events: []).
    const audits = await auditRows(id)
    const deactivations = audits.filter((a) => a.event === 'academic.course.deactivated')
    expect(deactivations).toHaveLength(1)
    expect(deactivations[0]).toMatchObject({ source: 'manual', actorId: admin.id })
    expect(audits.filter((a) => a.source === 'event')).toHaveLength(0)
    const trail = await app.container.get(AUDIT).trail({ event: 'academic.course.deactivated', limit: 1000 })
    expect(trail.filter((e) => (e.payload as { courseId?: string }).courseId === id)).toHaveLength(1)

    // Exactly one outbox entry, same facts, pending until relayed.
    const outbox = await outboxRows(id)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]).toMatchObject({ event: 'academic.course.deactivated', publishedAt: null })
    expect(JSON.parse(outbox[0]!.payload!)).toMatchObject({ courseId: id, code })
    expect(outbox[0]!.createdAt.getTime()).toBeLessThanOrEqual(row.updatedAt.getTime() + 1000)

    await app.container.get(OUTBOX).relay()
    expect(dispatched.filter((e) => (e.payload as { courseId?: string }).courseId === id)).toHaveLength(1)
    expect((await outboxRows(id))[0]?.publishedAt).not.toBeNull()
  })

  // 13 ----------------------------------------------------------------------
  it('keeps integrity under concurrency: one create wins per code, one deactivation wins per course', async () => {
    const code = newCode()
    const creates = await Promise.all(Array.from({ length: 8 }, () => call('POST', '/courses', admin, validCourse({ code }))))
    const createStatuses = creates.map((r) => r.statusCode).sort()
    expect(createStatuses).toEqual([201, 409, 409, 409, 409, 409, 409, 409])
    expect(creates.filter((r) => r.statusCode === 409).every((r) => r.json().error.code === 'COURSE_CODE_TAKEN')).toBe(true)
    expect(await prisma.course.count({ where: { code } })).toBe(1)
    const winner = creates.find((r) => r.statusCode === 201)!.json() as { id: string }
    expect(await auditRows(winner.id, 'academic.course.created')).toHaveLength(1)

    const emitted = vi.fn()
    const off = app.container.get(EVENTS).on(CourseDeactivated, emitted)
    try {
      const deactivations = await Promise.all(
        Array.from({ length: 8 }, () => call('POST', `/courses/${winner.id}/deactivate`, admin)),
      )
      expect(deactivations.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409, 409, 409, 409, 409])
      expect(deactivations.filter((r) => r.statusCode === 409).every((r) => r.json().error.code === 'COURSE_ALREADY_INACTIVE')).toBe(true)
    } finally {
      off()
    }
    expect(emitted).toHaveBeenCalledTimes(1)
    expect(await auditRows(winner.id, 'academic.course.deactivated')).toHaveLength(1)
    expect(await outboxRows(winner.id)).toHaveLength(1)

    // Concurrent update vs deactivate: never a half state — either the update
    // landed before (200) or it saw the inactive course (409).
    const other = await createCourse()
    const [upd, deact] = await Promise.all([
      call('PATCH', `/courses/${other.id}`, staff, { name: 'Racing' }),
      call('POST', `/courses/${other.id}/deactivate`, admin),
    ])
    expect(deact.statusCode).toBe(200)
    expect([200, 409]).toContain(upd.statusCode)
    expect((await prisma.course.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('inactive')
  })

  it('the database itself rejects invariant violations (CHECK constraints)', async () => {
    await expect(
      prisma.course.create({ data: { code: newCode(), name: 'X', degreeLevel: 'master', durationYears: 99 } }),
    ).rejects.toThrow()
    await expect(
      prisma.course.create({ data: { code: 'lower-case', name: 'X', degreeLevel: 'master', durationYears: 2 } }),
    ).rejects.toThrow()
    await expect(
      prisma.course.create({ data: { code: newCode(), name: 'X', degreeLevel: 'master', durationYears: 2, status: 'inactive' } }),
    ).rejects.toThrow() // inactive requires deactivatedAt
  })
})
