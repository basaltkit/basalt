import { ctx, type Container } from '@basaltkit/core'
import { route } from '@basaltkit/fastify'
import { COURSE_PERMISSIONS } from './academic.permissions.js'
import { COURSE_SERVICE } from './course.service.js'
import {
  CourseIdParams,
  CourseListSchema,
  CourseSchema,
  CreateCourseSchema,
  ListCoursesQuery,
  UpdateCourseSchema,
} from './course.schema.js'

// Resolve per request from the request-scoped container (never at module scope).
const service = () => (ctx().container as Container).get(COURSE_SERVICE)

/**
 * Security is declared per route and enforced by the plugins:
 *  - `auth: true`  → authPlugin: anonymous → 401 AUTH_REQUIRED
 *  - `can: '…'`    → permissionsPlugin: missing grant → 403 PERMISSION_DENIED
 * Guards run before validation, so an unauthorized caller never learns whether
 * its body was valid. Business-state conflicts are 409s from the service.
 */
export const courseRoutes = [
  route({
    method: 'GET',
    url: '/courses',
    query: ListCoursesQuery,
    meta: { auth: true, can: COURSE_PERMISSIONS.read },
    response: { 200: CourseListSchema },
    async handler({ query }) {
      return service().list(query)
    },
  }),

  route({
    method: 'GET',
    url: '/courses/:id',
    params: CourseIdParams,
    meta: { auth: true, can: COURSE_PERMISSIONS.read },
    response: { 200: CourseSchema },
    async handler({ params }) {
      return service().get(params.id)
    },
  }),

  route({
    method: 'POST',
    url: '/courses',
    body: CreateCourseSchema,
    meta: { auth: true, can: COURSE_PERMISSIONS.create },
    response: { 201: CourseSchema },
    async handler({ body, reply }) {
      return reply.code(201).send(await service().create(body))
    },
  }),

  route({
    method: 'PATCH',
    url: '/courses/:id',
    params: CourseIdParams,
    body: UpdateCourseSchema,
    meta: { auth: true, can: COURSE_PERMISSIONS.update },
    response: { 200: CourseSchema },
    async handler({ params, body }) {
      return service().update(params.id, body)
    },
  }),

  route({
    method: 'POST',
    url: '/courses/:id/deactivate',
    params: CourseIdParams,
    meta: { auth: true, can: COURSE_PERMISSIONS.deactivate },
    response: { 200: CourseSchema },
    async handler({ params }) {
      return service().deactivate(params.id)
    },
  }),
]
