# SCIM provisioning

Large clients manage their people in an identity provider — Microsoft Entra ID,
Okta, Google Workspace, JumpCloud. With SSO they sign in through it; with
**SCIM 2.0** (RFC 7643/7644) the identity provider also *creates* their accounts
in your app, keeps names and emails in step, and switches someone off the day
they leave. Procurement asks for both.

`@basaltkit/scim` is the SCIM server: the `/Users` and `/Groups` endpoints, the
filter language, PATCH as identity providers actually send it, paging and
SCIM error bodies. Your app supplies a **directory** — where provisioned
people live — behind a five-method contract. It works on Fastify, Express and
Hono alike.

```bash
pnpm add @basaltkit/scim
```

## Set it up

```ts
import { apiKeysPlugin } from '@basaltkit/auth'
import { scimPlugin, scimRoutes } from '@basaltkit/scim'

createApp({
  plugins: [
    tenancyPlugin({ /* … */ }),
    apiKeysPlugin({ store }),
    scimPlugin({ directory: new FirmScimDirectory() }),
    fastifyPlugin({ routes: [...appRoutes, ...scimRoutes()] }),
  ],
})
```

The identity provider calls `https://acme.yourapp.com/scim/v2` with a bearer
token. That token is an **API key bound to the tenant** with the
`scim:provision` scope — the routes require it by default:

```ts
const { key } = await apiKeys.issue({
  name: 'Entra ID provisioning',
  serviceId: 'scim:entra',
  tenantId: tenant.id,
  scopes: ['scim:provision'],
})
// Show `key` once; the firm's admin pastes it into Entra ID → Provisioning → Secret token.
```

A tenant-bound key works only inside its tenant, so one firm's identity
provider can never provision another. Change the guard with
`scimRoutes({ meta })` (route meta defaults) and the mount point with `prefix`.

A request with no key is answered `401 AUTH_APIKEY_REQUIRED` with
`WWW-Authenticate: Bearer`, as RFC 7644 asks (the routes declare
`apiKey: 'required'`). One whose key does not verify (unknown, revoked,
expired) gets `401 AUTH_APIKEY_INVALID` with `error="invalid_token"`, so the
identity provider can tell a dead key from a missing one. This applies to these
routes only: no global `rejectInvalid` is needed. A key without the scope gets
403.

`meta.location` and the `Location` header are built from `X-Forwarded-Host` /
`Host` plus `prefix`. Behind a proxy that adds a path (`/api`), give the public
base: `scimRoutes({ baseUrl: 'https://api.example.com/api/scim/v2' })`, or a
function of the request for tenants on their own domains.

## The directory

```ts
interface ScimDirectory {
  listUsers(query: { filter?, startIndex, count }): Promise<{ totalResults, resources }>
  getUser(id): Promise<ScimUser | null>
  createUser(input): Promise<ScimUser>            // ScimError.conflict() on a duplicate userName
  replaceUser(id, input): Promise<ScimUser | null> // PUT, and PATCH after the operations are applied
  deleteUser(id): Promise<boolean>
  groups?: ScimGroupDirectory                      // optional: without it /Groups answers 501
}
```

Every call runs inside the request, so `ctx().tenant` is the tenant whose
identity provider is calling. The routes do the protocol: a PATCH is read,
applied to the current user with `applyScimPatch`, validated, and handed to
`replaceUser` — the directory never sees a PatchOp. Filters arrive parsed
(`ScimFilter`); `equalityOf(filter, ['userName', 'externalId'])` gives the
`userName eq "…"` lookups identity providers send before every create, and
`matchesScimFilter` evaluates any filter in memory. A directory that cannot
answer a filter throws `new ScimError(400, '…', 'invalidFilter')`.

`MemoryScimDirectory` is the reference implementation, per tenant, for tests.

### Over `@basaltkit/auth` and `@basaltkit/teams`

Identity is central (one account per email), membership is per tenant. A
provisioned user is an account plus a membership; deactivating removes the
membership and signs them out everywhere. The SCIM attributes the account does
not have (`externalId`, `name`, `active`) live in a small table of your own,
scoped to the tenant:

```ts
import { randomBytes } from 'node:crypto'
import { ctx } from '@basaltkit/core'
import { ScimError, type ScimDirectory, type ScimUser, type ScimUserInput } from '@basaltkit/scim'

class FirmScimDirectory implements ScimDirectory {
  async createUser(input: ScimUserInput): Promise<ScimUser> {
    const tenantId = ctx().tenant!.id
    if (await db().scimUser.findFirst({ where: { userName: input.userName.toLowerCase() } })) throw ScimError.conflict()
    // Reuse the account if the person already has one; otherwise create one whose
    // password nobody knows — they sign in through the identity provider.
    const account =
      (await users.findByEmail(input.userName)) ??
      (await auth.register(input.userName, randomBytes(32).toString('base64url'), { emailVerified: true }))
    if (input.active) await teams.addMember(tenantId, account.id, 'member')
    const row = await db().scimUser.create({ data: toRow(account.id, input) })
    return toScim(row)
  }

  async replaceUser(id: string, input: ScimUserInput): Promise<ScimUser | null> {
    const tenantId = ctx().tenant!.id
    const row = await db().scimUser.findUnique({ where: { id } })
    if (!row) return null
    if (row.active && !input.active) {
      await teams.removeMember(tenantId, row.userId) // loses access to this firm
      await auth.revokeAllTokens(row.userId) // and every session ends now
    } else if (!row.active && input.active) {
      await teams.addMember(tenantId, row.userId, 'member')
    }
    return toScim(await db().scimUser.update({ where: { id }, data: toRow(row.userId, input) }))
  }
  // listUsers, getUser, deleteUser: reads of the same table
}
```

Map groups the same way — onto teams roles, or onto your own groups — or leave
`groups` out.

## What identity providers send, handled

- **Filters**: `eq ne co sw ew gt ge lt le pr`, `and`, `or`, `not (…)`,
  parentheses, value paths (`emails[type eq "work"]`), core-schema URNs
  (`urn:…:core:2.0:User:userName`) and extensions (`urn:…:enterprise:2.0:User:department`).
  `userName` compares without case; `id` and `externalId` exactly.
- **PATCH** (`applyScimPatch`): capitalised operations (`"Replace"`), `"True"`
  / `"False"` strings for booleans, operations without a path (an object of
  attributes), sub-attributes (`name.givenName`), value filters
  (`emails[type eq "work"].value` — created when missing), and member removal
  by value (`{ op: 'Remove', path: 'members', value: [{ value: id }] }`). `id`,
  `meta` and `groups` never change.
- **Paging**: `startIndex` (1-based) and `count`, capped at `maxResults`
  (default 100, advertised in `/ServiceProviderConfig`).
- **Passwords** are never stored: an SSO user signs in at the identity provider.
- **Errors** are SCIM bodies: `{ schemas: [Error], status, scimType, detail }`,
  e.g. 409 `uniqueness`, 400 `invalidFilter` / `invalidValue` / `invalidSyntax`,
  404, 501 for groups when the directory has none.

## Hooks

| Hook | Payload |
|---|---|
| `scim:user_created` | `{ tenantId?, user }` |
| `scim:user_updated` | `{ tenantId?, user, previous, deactivated, reactivated }` |
| `scim:user_deleted` | `{ tenantId?, id }` |
| `scim:group_created` / `scim:group_updated` / `scim:group_deleted` | `{ tenantId?, group }` / `{ …, group, previous }` / `{ tenantId?, id }` |

`auditPlugin({ hooks: ['scim:**', …] })` puts every provisioning change on the
audit trail.

## Not included

Bulk operations (`/Bulk`), sorting, `/Me` and password changes are advertised as
unsupported in `/ServiceProviderConfig`; identity providers fall back to
one request per change.
