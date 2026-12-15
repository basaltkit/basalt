import { type Container, createToken, ctx, definePlugin, type HookBus } from '@basaltkit/core'
import { type BasaltRoute, type HttpReply, type HttpRequest, route, withRouteMeta, type RouteMetaDefaults } from '@basaltkit/http'
import { z } from 'zod'
import type { ScimDirectory } from './directory.js'
import { getAttribute, parseScimFilter } from './filter.js'
import { applyScimPatch, readPatchBody } from './patch.js'
import { SCIM_SCHEMAS, ScimError, type ScimGroup, type ScimGroupInput, type ScimUser, type ScimUserInput } from './types.js'

/** Strip trailing slashes without a regex (a `/\/+$/` on caller input is a ReDoS shape). */
function trimSlashes(path: string): string {
  let end = path.length
  while (end > 0 && path.charCodeAt(end - 1) === 47) end -= 1
  return path.slice(0, end)
}

declare module '@basaltkit/core' {
  interface BasaltHooks {
    /** An identity provider created a user. */
    'scim:user_created': { tenantId?: string; user: ScimUser }
    /** A user was replaced or patched. `deactivated` / `reactivated` say when `active` flipped. */
    'scim:user_updated': { tenantId?: string; user: ScimUser; previous: ScimUser; deactivated: boolean; reactivated: boolean }
    'scim:user_deleted': { tenantId?: string; id: string }
    'scim:group_created': { tenantId?: string; group: ScimGroup }
    'scim:group_updated': { tenantId?: string; group: ScimGroup; previous: ScimGroup }
    'scim:group_deleted': { tenantId?: string; id: string }
  }
}

export interface ScimPluginOptions {
  /** Where users and groups are stored — see {@link ScimDirectory}. */
  directory: ScimDirectory
  /** Largest page a list returns; a bigger `count` is lowered to it (RFC 7644 §3.4.2.4). Default 100. */
  maxResults?: number
  /** Most bytes a request body may carry, for the service provider config. Default 1 MiB. */
  maxPayloadSize?: number
}

export interface Scim {
  directory: ScimDirectory
  hooks: HookBus
  maxResults: number
  maxPayloadSize: number
}

export const SCIM = createToken<Scim>('scim')

/**
 * Registers the SCIM directory. Pair it with {@link scimRoutes} on your adapter
 * plugin. Hooks: `scim:user_created`, `scim:user_updated` (with `deactivated`
 * when an identity provider switched someone off — revoke their sessions
 * there), `scim:user_deleted`, and the `scim:group_*` equivalents.
 */
export function scimPlugin(options: ScimPluginOptions) {
  if (!options?.directory) throw new TypeError('scimPlugin: `directory` is required')
  const maxResults = options.maxResults ?? 100
  if (!Number.isSafeInteger(maxResults) || maxResults < 1) throw new TypeError('scimPlugin: `maxResults` must be a positive integer')
  return definePlugin({
    name: 'basalt:scim',
    register({ container, hooks }) {
      container.singleton(SCIM, () => ({
        directory: options.directory,
        hooks,
        maxResults,
        maxPayloadSize: options.maxPayloadSize ?? 1024 * 1024,
      }))
    },
  })
}

export interface ScimRoutesOptions {
  /** Mount point. Default `/scim/v2` — the base URL you give the identity provider. */
  prefix?: string
  /**
   * Route meta, as defaults (a route's own keys win). Default
   * `{ scopes: ['scim:provision'], apiKey: 'required' }`: the identity provider calls
   * with an API key (`apiKeysPlugin` from `@basaltkit/auth`) bound to the
   * tenant and holding the `scim:provision` scope — the bearer token you paste
   * into its provisioning settings. `apiKey: 'required'` answers a request
   * without a valid key 401, as RFC 7644 §3.12 asks.
   */
  meta?: RouteMetaDefaults
  /**
   * The public base URL of the SCIM endpoint, for `meta.location` and the
   * `Location` header — e.g. `https://api.example.com/api/scim/v2` behind a
   * proxy that adds `/api`. A function gets the request (a tenant on its own
   * domain). Default: built from `X-Forwarded-Host`/`Host` plus `prefix`.
   */
  baseUrl?: string | ((request: HttpRequest) => string)
}

const SCIM_CONTENT_TYPE = 'application/scim+json; charset=utf-8'
const scim = (): Scim => (ctx().container as Container).get(SCIM)
const tenantId = (): string | undefined => (ctx() as { tenant?: { id?: string } }).tenant?.id

function send(reply: HttpReply, status: number, body?: unknown): void {
  reply.code(status)
  if (body === undefined) {
    reply.send()
    return
  }
  reply.header('content-type', SCIM_CONTENT_TYPE)
  reply.send(JSON.stringify(body))
}

/** Runs a handler and answers any error as a SCIM error body. */
async function respond(reply: HttpReply, run: () => Promise<{ status: number; body?: unknown; headers?: Record<string, string> }>): Promise<void> {
  try {
    const { status, body, headers } = await run()
    for (const [name, value] of Object.entries(headers ?? {})) reply.header(name, value)
    send(reply, status, body)
  } catch (error) {
    if (error instanceof ScimError) {
      send(reply, error.status, error.toBody())
      return
    }
    throw error
  }
}

const requestBaseUrl = (request: HttpRequest, prefix: string): string => {
  const host = request.headers['x-forwarded-host'] ?? request.headers['host']
  const proto = String(request.headers['x-forwarded-proto'] ?? 'https').split(',')[0]!.trim()
  return host ? `${proto}://${String(host).split(',')[0]!.trim()}${prefix}` : prefix
}

function readList(query: unknown, max: number): { filter?: ReturnType<typeof parseScimFilter>; startIndex: number; count: number } {
  const q = (query ?? {}) as Record<string, unknown>
  const raw = (name: string): string | undefined => {
    const value = getAttribute(q, name)
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw new ScimError(400, `"${name}" must be given once.`, 'invalidValue')
    return value
  }
  const filterText = raw('filter')
  const startText = raw('startIndex')
  const countText = raw('count')
  const startIndex = startText === undefined ? 1 : Number(startText)
  const count = countText === undefined ? max : Number(countText)
  if (!Number.isInteger(startIndex)) throw ScimError.invalidValue('startIndex must be an integer.')
  if (!Number.isInteger(count)) throw ScimError.invalidValue('count must be an integer.')
  return {
    ...(filterText !== undefined ? { filter: parseScimFilter(filterText) } : {}),
    startIndex: Math.max(1, startIndex),
    count: Math.min(Math.max(0, count), max),
  }
}

const MAX_ID = 256
const isText = (v: unknown, max = MAX_ID): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v)

/** Validates a user body and drops the server-owned fields. */
export function toUserInput(body: unknown): ScimUserInput {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ScimError(400, 'The body must be a User object.', 'invalidSyntax')
  const input: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    const lower = key.toLowerCase()
    if (lower === 'id' || lower === 'meta' || lower === 'groups' || lower === 'schemas') continue
    if (lower === 'password') continue // never stored: an SSO user signs in at the identity provider
    const canonical = ({ username: 'userName', externalid: 'externalId', displayname: 'displayName' } as Record<string, string>)[lower] ?? (lower === 'active' ? 'active' : lower === 'name' ? 'name' : lower === 'emails' ? 'emails' : key)
    input[canonical] = value
  }
  if (!isText(input['userName'])) throw ScimError.invalidValue('userName is required: a non-empty string of at most 256 characters.')
  input['userName'] = (input['userName'] as string).trim()
  if (input['externalId'] !== undefined && input['externalId'] !== null && !isText(input['externalId'])) throw ScimError.invalidValue('externalId must be a string.')
  if (input['externalId'] === null) delete input['externalId']
  const active = input['active']
  if (active === undefined) input['active'] = true
  else if (typeof active === 'string' && /^(true|false)$/i.test(active)) input['active'] = active.toLowerCase() === 'true'
  else if (typeof active !== 'boolean') throw ScimError.invalidValue('active must be a boolean.')
  const emails = input['emails']
  if (emails !== undefined) {
    if (!Array.isArray(emails) || emails.some((e) => !isText(getAttribute(e, 'value'), 320))) throw ScimError.invalidValue('emails must be a list of { value }.')
  }
  return input as ScimUserInput
}

/** Validates a group body and drops the server-owned fields. */
export function toGroupInput(body: unknown): ScimGroupInput {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ScimError(400, 'The body must be a Group object.', 'invalidSyntax')
  const input: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    const lower = key.toLowerCase()
    if (lower === 'id' || lower === 'meta' || lower === 'schemas') continue
    const canonical = ({ displayname: 'displayName', externalid: 'externalId', members: 'members' } as Record<string, string>)[lower] ?? key
    input[canonical] = value
  }
  if (!isText(input['displayName'])) throw ScimError.invalidValue('displayName is required.')
  const members = input['members'] ?? []
  if (!Array.isArray(members) || members.some((m) => !isText(getAttribute(m, 'value')))) throw ScimError.invalidValue('members must be a list of { value }.')
  input['members'] = members.map((m) => {
    const display = getAttribute(m, 'display')
    const type = getAttribute(m, 'type')
    return { value: getAttribute(m, 'value') as string, ...(typeof display === 'string' ? { display } : {}), ...(type === 'User' || type === 'Group' ? { type } : {}) }
  })
  return input as ScimGroupInput
}

function present<T extends ScimUser | ScimGroup>(resource: T, kind: 'User' | 'Group', base: string): Record<string, unknown> {
  const schema = kind === 'User' ? SCIM_SCHEMAS.user : SCIM_SCHEMAS.group
  const extensions = Object.keys(resource).filter((k) => k.toLowerCase().startsWith('urn:'))
  return {
    schemas: [schema, ...extensions],
    ...resource,
    meta: { ...resource.meta, resourceType: kind, location: `${base}/${kind === 'User' ? 'Users' : 'Groups'}/${resource.id}` },
  }
}

const listBody = (resources: unknown[], total: number, startIndex: number) => ({
  schemas: [SCIM_SCHEMAS.listResponse],
  totalResults: total,
  startIndex,
  itemsPerPage: resources.length,
  Resources: resources,
})

const etag = (resource: { meta?: { version?: string } }): Record<string, string> => (resource.meta?.version ? { etag: resource.meta.version } : {})

const groupsOf = (s: Scim) => {
  if (!s.directory.groups) throw new ScimError(501, 'This service provider does not support groups.')
  return s.directory.groups
}

const idParams = z.object({ id: z.string().min(1).max(MAX_ID) })

/**
 * The SCIM 2.0 endpoints (RFC 7644) over the {@link ScimDirectory} registered
 * by {@link scimPlugin}: `/Users` and `/Groups` (list with `filter`,
 * `startIndex`, `count`; get; create; replace; PATCH; delete), plus
 * `/ServiceProviderConfig`, `/ResourceTypes` and `/Schemas`. Bodies are read as
 * JSON or `application/scim+json` and answered as `application/scim+json`;
 * errors are SCIM error bodies.
 *
 * Secure by default: every route needs an API key with the `scim:provision`
 * scope, bound to the tenant (`meta` to change it). Each tenant's identity
 * provider gets its own key, so it can only ever provision that tenant.
 */
export function scimRoutes(options: ScimRoutesOptions = {}): BasaltRoute[] {
  const prefix = trimSlashes(options.prefix ?? '/scim/v2')
  const body = z.unknown()
  const configured = options.baseUrl
  const baseUrl = (request: HttpRequest, path: string): string => {
    if (configured === undefined) return requestBaseUrl(request, path)
    const value = typeof configured === 'function' ? configured(request) : configured
    let end = value.length
    while (end > 0 && value[end - 1] === '/') end--
    return value.slice(0, end)
  }

  const routes: BasaltRoute[] = [
    route({
      method: 'GET',
      url: `${prefix}/ServiceProviderConfig`,
      handler: ({ reply }) =>
        respond(reply, async () => {
          const s = scim()
          return {
            status: 200,
            body: {
              schemas: [SCIM_SCHEMAS.serviceProviderConfig],
              patch: { supported: true },
              bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
              filter: { supported: true, maxResults: s.maxResults },
              changePassword: { supported: false },
              sort: { supported: false },
              // ETag headers are sent (meta.version), but If-Match is not enforced.
              etag: { supported: false },
              authenticationSchemes: [
                { type: 'oauthbearertoken', name: 'Bearer token', description: 'An API key with the scim:provision scope.', primary: true },
              ],
            },
          }
        }),
    }),
    route({
      method: 'GET',
      url: `${prefix}/ResourceTypes`,
      handler: ({ reply, request }) =>
        respond(reply, async () => {
          const base = baseUrl(request, prefix)
          const types = [
            { id: 'User', name: 'User', endpoint: '/Users', schema: SCIM_SCHEMAS.user, schemaExtensions: [{ schema: SCIM_SCHEMAS.enterpriseUser, required: false }] },
            ...(scim().directory.groups ? [{ id: 'Group', name: 'Group', endpoint: '/Groups', schema: SCIM_SCHEMAS.group }] : []),
          ].map((t) => ({ schemas: [SCIM_SCHEMAS.resourceType], ...t, meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/${t.id}` } }))
          return { status: 200, body: listBody(types, types.length, 1) }
        }),
    }),
    route({
      method: 'GET',
      url: `${prefix}/Schemas`,
      handler: ({ reply }) =>
        respond(reply, async () => {
          const schemas = [
            { id: SCIM_SCHEMAS.user, name: 'User', attributes: USER_ATTRIBUTES },
            ...(scim().directory.groups ? [{ id: SCIM_SCHEMAS.group, name: 'Group', attributes: GROUP_ATTRIBUTES }] : []),
          ].map((s) => ({ schemas: [SCIM_SCHEMAS.schema], ...s }))
          return { status: 200, body: listBody(schemas, schemas.length, 1) }
        }),
    }),

    // ---- Users
    route({
      method: 'GET',
      url: `${prefix}/Users`,
      handler: ({ reply, request }) =>
        respond(reply, async () => {
          const s = scim()
          const query = readList(request.query, s.maxResults)
          const page = await s.directory.listUsers(query)
          const base = baseUrl(request, prefix)
          return { status: 200, body: listBody(page.resources.map((u) => present(u, 'User', base)), page.totalResults, query.startIndex) }
        }),
    }),
    route({
      method: 'GET',
      url: `${prefix}/Users/:id`,
      params: idParams,
      handler: ({ reply, request, params }) =>
        respond(reply, async () => {
          const user = await scim().directory.getUser(params.id)
          if (!user) throw ScimError.notFound()
          return { status: 200, body: present(user, 'User', baseUrl(request, prefix)), headers: etag(user) }
        }),
    }),
    route({
      method: 'POST',
      url: `${prefix}/Users`,
      body,
      handler: ({ reply, request }) =>
        respond(reply, async () => {
          const s = scim()
          const user = await s.directory.createUser(toUserInput(request.body))
          await s.hooks.emit('scim:user_created', { ...withTenant(), user })
          const resource = present(user, 'User', baseUrl(request, prefix))
          return { status: 201, body: resource, headers: { location: (resource['meta'] as { location: string }).location, ...etag(user) } }
        }),
    }),
    route({
      method: 'PUT',
      url: `${prefix}/Users/:id`,
      params: idParams,
      body,
      handler: ({ reply, request, params }) =>
        respond(reply, async () => {
          const s = scim()
          const previous = await s.directory.getUser(params.id)
          if (!previous) throw ScimError.notFound()
          const user = await s.directory.replaceUser(params.id, toUserInput(request.body))
          if (!user) throw ScimError.notFound()
          await emitUserUpdated(s, user, previous)
          return { status: 200, body: present(user, 'User', baseUrl(request, prefix)), headers: etag(user) }
        }),
    }),
    route({
      method: 'PATCH',
      url: `${prefix}/Users/:id`,
      params: idParams,
      body,
      handler: ({ reply, request, params }) =>
        respond(reply, async () => {
          const s = scim()
          const operations = readPatchBody(request.body)
          const previous = await s.directory.getUser(params.id)
          if (!previous) throw ScimError.notFound()
          const patched = applyScimPatch(previous, operations)
          const user = await s.directory.replaceUser(params.id, toUserInput(patched))
          if (!user) throw ScimError.notFound()
          await emitUserUpdated(s, user, previous)
          return { status: 200, body: present(user, 'User', baseUrl(request, prefix)), headers: etag(user) }
        }),
    }),
    route({
      method: 'DELETE',
      url: `${prefix}/Users/:id`,
      params: idParams,
      handler: ({ reply, params }) =>
        respond(reply, async () => {
          const s = scim()
          if (!(await s.directory.deleteUser(params.id))) throw ScimError.notFound()
          await s.hooks.emit('scim:user_deleted', { ...withTenant(), id: params.id })
          return { status: 204 }
        }),
    }),

    // ---- Groups
    route({
      method: 'GET',
      url: `${prefix}/Groups`,
      handler: ({ reply, request }) =>
        respond(reply, async () => {
          const s = scim()
          const groups = groupsOf(s)
          const query = readList(request.query, s.maxResults)
          const page = await groups.list(query)
          const base = baseUrl(request, prefix)
          return { status: 200, body: listBody(page.resources.map((g) => present(g, 'Group', base)), page.totalResults, query.startIndex) }
        }),
    }),
    route({
      method: 'GET',
      url: `${prefix}/Groups/:id`,
      params: idParams,
      handler: ({ reply, request, params }) =>
        respond(reply, async () => {
          const group = await groupsOf(scim()).get(params.id)
          if (!group) throw ScimError.notFound()
          return { status: 200, body: present(group, 'Group', baseUrl(request, prefix)), headers: etag(group) }
        }),
    }),
    route({
      method: 'POST',
      url: `${prefix}/Groups`,
      body,
      handler: ({ reply, request }) =>
        respond(reply, async () => {
          const s = scim()
          const group = await groupsOf(s).create(toGroupInput(request.body))
          await s.hooks.emit('scim:group_created', { ...withTenant(), group })
          const resource = present(group, 'Group', baseUrl(request, prefix))
          return { status: 201, body: resource, headers: { location: (resource['meta'] as { location: string }).location, ...etag(group) } }
        }),
    }),
    route({
      method: 'PUT',
      url: `${prefix}/Groups/:id`,
      params: idParams,
      body,
      handler: ({ reply, request, params }) =>
        respond(reply, async () => {
          const s = scim()
          const groups = groupsOf(s)
          const previous = await groups.get(params.id)
          if (!previous) throw ScimError.notFound()
          const group = await groups.replace(params.id, toGroupInput(request.body))
          if (!group) throw ScimError.notFound()
          await s.hooks.emit('scim:group_updated', { ...withTenant(), group, previous })
          return { status: 200, body: present(group, 'Group', baseUrl(request, prefix)), headers: etag(group) }
        }),
    }),
    route({
      method: 'PATCH',
      url: `${prefix}/Groups/:id`,
      params: idParams,
      body,
      handler: ({ reply, request, params }) =>
        respond(reply, async () => {
          const s = scim()
          const groups = groupsOf(s)
          const operations = readPatchBody(request.body)
          const previous = await groups.get(params.id)
          if (!previous) throw ScimError.notFound()
          const group = await groups.replace(params.id, toGroupInput(applyScimPatch(previous, operations)))
          if (!group) throw ScimError.notFound()
          await s.hooks.emit('scim:group_updated', { ...withTenant(), group, previous })
          // RFC 7644 §3.5.2: 204 is allowed; Entra ID and Okta accept both. 200 with the group is clearer.
          return { status: 200, body: present(group, 'Group', baseUrl(request, prefix)), headers: etag(group) }
        }),
    }),
    route({
      method: 'DELETE',
      url: `${prefix}/Groups/:id`,
      params: idParams,
      handler: ({ reply, params }) =>
        respond(reply, async () => {
          const s = scim()
          if (!(await groupsOf(s).delete(params.id))) throw ScimError.notFound()
          await s.hooks.emit('scim:group_deleted', { ...withTenant(), id: params.id })
          return { status: 204 }
        }),
    }),
  ]

  return withRouteMeta(routes, { scopes: ['scim:provision'], apiKey: 'required', ...options.meta })
}

const withTenant = (): { tenantId?: string } => {
  const id = tenantId()
  return id !== undefined ? { tenantId: id } : {}
}

async function emitUserUpdated(s: Scim, user: ScimUser, previous: ScimUser): Promise<void> {
  await s.hooks.emit('scim:user_updated', {
    ...withTenant(),
    user,
    previous,
    deactivated: previous.active !== false && user.active === false,
    reactivated: previous.active === false && user.active !== false,
  })
}

const attribute = (name: string, type: string, extra: Record<string, unknown> = {}) => ({
  name,
  type,
  multiValued: false,
  required: false,
  caseExact: false,
  mutability: 'readWrite',
  returned: 'default',
  uniqueness: 'none',
  ...extra,
})

const USER_ATTRIBUTES = [
  attribute('userName', 'string', { required: true, uniqueness: 'server' }),
  attribute('externalId', 'string', { caseExact: true }),
  attribute('active', 'boolean'),
  attribute('displayName', 'string'),
  attribute('name', 'complex', {
    subAttributes: ['formatted', 'familyName', 'givenName', 'middleName'].map((n) => attribute(n, 'string')),
  }),
  attribute('emails', 'complex', {
    multiValued: true,
    subAttributes: [attribute('value', 'string'), attribute('type', 'string'), attribute('primary', 'boolean')],
  }),
  attribute('groups', 'complex', { multiValued: true, mutability: 'readOnly' }),
]

const GROUP_ATTRIBUTES = [
  attribute('displayName', 'string', { required: true, uniqueness: 'server' }),
  attribute('externalId', 'string', { caseExact: true }),
  attribute('members', 'complex', {
    multiValued: true,
    subAttributes: [attribute('value', 'string', { mutability: 'immutable' }), attribute('display', 'string'), attribute('type', 'string')],
  }),
]
