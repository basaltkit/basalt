/** SCIM schema and message URNs (RFC 7643 §8.7, RFC 7644 §3). */
export const SCIM_SCHEMAS = {
  user: 'urn:ietf:params:scim:schemas:core:2.0:User',
  group: 'urn:ietf:params:scim:schemas:core:2.0:Group',
  enterpriseUser: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User',
  listResponse: 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  patchOp: 'urn:ietf:params:scim:api:messages:2.0:PatchOp',
  error: 'urn:ietf:params:scim:api:messages:2.0:Error',
  serviceProviderConfig: 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig',
  resourceType: 'urn:ietf:params:scim:schemas:core:2.0:ResourceType',
  schema: 'urn:ietf:params:scim:schemas:core:2.0:Schema',
} as const

/** Resource metadata, filled by the routes from what the directory returns. */
export interface ScimMeta {
  resourceType?: 'User' | 'Group'
  created?: string
  lastModified?: string
  location?: string
  version?: string
}

export interface ScimEmail {
  value: string
  type?: string
  primary?: boolean
}

export interface ScimName {
  formatted?: string
  familyName?: string
  givenName?: string
  middleName?: string
}

/**
 * A provisioned person, as the identity provider describes them. Attributes
 * the core schema does not name (`phoneNumbers`, `title`, an extension under
 * its URN such as the enterprise `employeeNumber`) are kept as received, so a
 * directory can store what it needs and ignore the rest.
 */
export interface ScimUser {
  id: string
  /** The identity provider's own id for this person. */
  externalId?: string
  /** Unique within the tenant, compared without case — usually the work email. */
  userName: string
  /** `false` is how an identity provider deactivates someone: they must lose access. */
  active: boolean
  displayName?: string
  name?: ScimName
  emails?: ScimEmail[]
  /** Read-only: the groups the directory reports this user in. */
  groups?: { value: string; display?: string }[]
  meta?: ScimMeta
  [attribute: string]: unknown
}

/** What a create or replace carries: the user without the server-owned fields (`id`, `meta`, `groups`). */
export interface ScimUserInput {
  externalId?: string
  userName: string
  active: boolean
  displayName?: string
  name?: ScimName
  emails?: ScimEmail[]
  [attribute: string]: unknown
}

export interface ScimGroupMember {
  /** The member's `id` (a user's, or a nested group's). */
  value: string
  display?: string
  type?: 'User' | 'Group'
}

export interface ScimGroup {
  id: string
  externalId?: string
  displayName: string
  members: ScimGroupMember[]
  meta?: ScimMeta
  [attribute: string]: unknown
}

/** What a create or replace carries: the group without `id` and `meta`. */
export interface ScimGroupInput {
  externalId?: string
  displayName: string
  members: ScimGroupMember[]
  [attribute: string]: unknown
}

/** The `scimType` keywords of RFC 7644 §3.12. */
export type ScimErrorType =
  | 'invalidFilter'
  | 'tooMany'
  | 'uniqueness'
  | 'mutability'
  | 'invalidSyntax'
  | 'invalidPath'
  | 'noTarget'
  | 'invalidValue'
  | 'invalidVers'
  | 'sensitive'

/**
 * A SCIM error. Thrown by the routes and by a directory (`ScimError.conflict()`
 * for a duplicate `userName`); answered as the SCIM error body
 * (`{ schemas: [Error], status, scimType?, detail }`) with its status.
 */
export class ScimError extends Error {
  readonly status: number
  readonly scimType: ScimErrorType | undefined

  constructor(status: number, detail: string, scimType?: ScimErrorType) {
    super(detail)
    this.name = 'ScimError'
    this.status = status
    this.scimType = scimType
  }

  /** 409 `uniqueness`: another resource already has this `userName` / `displayName` / `externalId`. */
  static conflict(detail = 'A resource with this identifier already exists.'): ScimError {
    return new ScimError(409, detail, 'uniqueness')
  }

  static notFound(detail = 'Resource not found.'): ScimError {
    return new ScimError(404, detail)
  }

  static invalidValue(detail: string): ScimError {
    return new ScimError(400, detail, 'invalidValue')
  }

  toBody(): Record<string, unknown> {
    return {
      schemas: [SCIM_SCHEMAS.error],
      status: String(this.status),
      ...(this.scimType !== undefined ? { scimType: this.scimType } : {}),
      detail: this.message,
    }
  }
}
