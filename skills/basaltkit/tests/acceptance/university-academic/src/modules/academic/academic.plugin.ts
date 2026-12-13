import { definePlugin } from '@basaltkit/core'
import { AUDIT } from '@basaltkit/audit'
import { EVENTS, OUTBOX } from '@basaltkit/events'
import { LOGGER } from '@basaltkit/logger'
import { CourseDeactivated } from './academic.events.js'
import { COURSE_REPOSITORY, PrismaCourseRepository } from './course.repository.js'
import { COURSE_SERVICE, CourseService } from './course.service.js'

/**
 * The academic module. Owns the `academic_courses` table; exposes COURSE_SERVICE
 * and the `academic.course.*` events as its public surface (see index.ts).
 */
export const academicPlugin = definePlugin({
  name: 'app:academic',
  // Boots after the services it resolves and subscribes to. The permissions and
  // auth plugins enforce this module's route meta; they are composed in src/app.ts.
  dependsOn: ['basalt:prisma', 'basalt:events', 'basalt:audit', 'basalt:outbox', 'basalt:logger'],
  register({ container }) {
    container.singleton(COURSE_REPOSITORY, () => new PrismaCourseRepository())
    container.singleton(
      COURSE_SERVICE,
      (c) =>
        new CourseService({
          repository: c.get(COURSE_REPOSITORY),
          audit: c.get(AUDIT),
          outbox: c.get(OUTBOX),
          events: c.get(EVENTS),
        }),
    )
  },
  boot({ container }) {
    // Best-effort in-process reaction (runs after commit). It must not throw:
    // a failing listener would turn an already-committed deactivation into a 500.
    const logger = container.get(LOGGER)
    container.get(EVENTS).on(CourseDeactivated, ({ courseId, code }) => {
      logger.info({ courseId, code }, 'course deactivated')
    })
  },
})
