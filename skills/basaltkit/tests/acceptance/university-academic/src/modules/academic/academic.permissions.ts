/**
 * Authorization contract of the academic module (RBAC, default-deny Gate from
 * @basaltkit/permissions).
 *
 * The roles are defined in CODE (`roleCatalog` of permissionsPlugin, wired in
 * src/app.ts), so the matrix below is reviewed with the code and cannot drift in
 * the database. Only role ASSIGNMENTS live in the database (perm_user_roles),
 * written through the Gate (`gate.assignRole`, audited `permission:*` hooks) —
 * see the `academic:assign-role` command.
 *
 * | Operation  | academic-admin | academic-staff | no role |
 * | ---------- | -------------- | -------------- | ------- |
 * | read       | yes            | yes            | no (403) |
 * | create     | yes            | no             | no      |
 * | update     | yes            | yes            | no      |
 * | deactivate | yes            | no             | no      |
 *
 * Policy for users without an academic role: course data is internal academic
 * administration data, so they are refused (403) — least privilege. A public
 * course catalogue, if needed, should be a separate read model/route.
 */
export const COURSE_PERMISSIONS = {
  read: 'courses:read',
  create: 'courses:create',
  update: 'courses:update',
  deactivate: 'courses:deactivate',
} as const

export const ACADEMIC_ROLES = {
  admin: 'academic-admin',
  staff: 'academic-staff',
} as const
export type AcademicRole = (typeof ACADEMIC_ROLES)[keyof typeof ACADEMIC_ROLES]

/** Pass to `permissionsPlugin({ roleCatalog })`. Explicit lists (no wildcard) so a new permission is never granted by accident. */
export const ACADEMIC_ROLE_CATALOG: Readonly<Record<AcademicRole, readonly string[]>> = {
  [ACADEMIC_ROLES.admin]: [
    COURSE_PERMISSIONS.read,
    COURSE_PERMISSIONS.create,
    COURSE_PERMISSIONS.update,
    COURSE_PERMISSIONS.deactivate,
  ],
  [ACADEMIC_ROLES.staff]: [COURSE_PERMISSIONS.read, COURSE_PERMISSIONS.update],
}

export const isAcademicRole = (value: string): value is AcademicRole =>
  Object.values(ACADEMIC_ROLES).includes(value as AcademicRole)
