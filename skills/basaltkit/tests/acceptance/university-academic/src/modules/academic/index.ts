/**
 * Public surface of the academic module. Other modules and the composition
 * root import from here — never the repository or internal files.
 */
export { academicPlugin } from './academic.plugin.js'
export { courseRoutes } from './course.routes.js'
export { academicCommands } from './academic.commands.js'
export { COURSE_SERVICE, type CourseService } from './course.service.js'
export { ACADEMIC_ROLE_CATALOG, ACADEMIC_ROLES, COURSE_PERMISSIONS, type AcademicRole } from './academic.permissions.js'
export { CourseDeactivated, type CourseDeactivatedPayload } from './academic.events.js'
export type { Course, CourseStatus, DegreeLevel } from './course.schema.js'
export { CourseCodeTakenError, CourseInactiveError, CourseNotFoundError } from './course.errors.js'
