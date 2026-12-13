import { z } from 'zod'

/**
 * Degree levels a course can lead to. Kept in sync with the Prisma enum
 * `DegreeLevel` (prisma/schema.prisma) — a mismatch fails `pnpm typecheck` in
 * course.repository.ts.
 */
export const DEGREE_LEVELS = ['bachelor', 'master', 'doctorate'] as const
export const DegreeLevelSchema = z.enum(DEGREE_LEVELS)
export type DegreeLevel = z.infer<typeof DegreeLevelSchema>

/** Controlled lifecycle: `active -> inactive` (deactivate). No reactivation in this module yet. */
export const COURSE_STATUSES = ['active', 'inactive'] as const
export const CourseStatusSchema = z.enum(COURSE_STATUSES)
export type CourseStatus = z.infer<typeof CourseStatusSchema>

/** Sensible bounds for a programme's nominal duration. Mirrored by a DB CHECK constraint. */
export const MIN_DURATION_YEARS = 1
export const MAX_DURATION_YEARS = 10

/**
 * Course code: business key, case-insensitive (normalised to upper case before
 * it is stored), 2–20 chars of A–Z, 0–9 and '-', not starting with '-'.
 * Mirrored by a DB CHECK constraint.
 */
export const CourseCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{1,19}$/, 'Use 2-20 letters, digits or "-" (not starting with "-").')

const NameSchema = z.string().trim().min(1).max(200)
const DescriptionSchema = z.string().trim().max(2000).nullable()
const DurationSchema = z.number().int().min(MIN_DURATION_YEARS).max(MAX_DURATION_YEARS)

export const CourseSchema = z.object({
  id: z.string().uuid(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  degreeLevel: DegreeLevelSchema,
  durationYears: z.number().int(),
  status: CourseStatusSchema,
  deactivatedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Course = z.infer<typeof CourseSchema>

export const CreateCourseSchema = z
  .object({
    code: CourseCodeSchema,
    name: NameSchema,
    description: DescriptionSchema.optional(),
    degreeLevel: DegreeLevelSchema,
    durationYears: DurationSchema,
  })
  .strict()
export type CreateCourseInput = z.infer<typeof CreateCourseSchema>

/**
 * Editable fields. `code` is immutable (other modules reference courses by it)
 * and `status` only changes through dedicated transitions (deactivate).
 * `.strict()` turns an attempt to send them into a 400 instead of silently
 * ignoring it.
 */
export const UpdateCourseSchema = z
  .object({
    name: NameSchema,
    description: DescriptionSchema,
    degreeLevel: DegreeLevelSchema,
    durationYears: DurationSchema,
  })
  .partial()
  .strict()
  .refine((input) => Object.keys(input).length > 0, { message: 'Send at least one field to update.' })
export type UpdateCourseInput = z.infer<typeof UpdateCourseSchema>

export const CourseIdParams = z.object({ id: z.string().uuid() })

export const ListCoursesQuery = z.object({
  status: CourseStatusSchema.optional(),
  degreeLevel: DegreeLevelSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
})
export type ListCoursesQuery = z.infer<typeof ListCoursesQuery>

export const CourseListSchema = z.object({
  items: z.array(CourseSchema),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
})
export type CourseList = z.infer<typeof CourseListSchema>
