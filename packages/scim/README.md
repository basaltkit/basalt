# @basaltkit/scim

SCIM 2.0 provisioning (RFC 7643/7644) for a Basalt app: the endpoints an identity provider — Microsoft Entra ID, Okta, Google Workspace, JumpCloud — calls to create the people of a tenant, keep them in step, and switch them off when they leave.

- **The protocol is handled.** `/Users` and `/Groups` (list, get, create, replace, PATCH, delete), `/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas`; `application/scim+json` in and out; SCIM error bodies (`409 uniqueness`, `400 invalidFilter`, …).
- **Filters** — `eq ne co sw ew gt ge lt le pr`, `and` / `or` / `not`, parentheses, value paths (`emails[type eq "work"]`), core and extension URNs. Parsed for you (`parseScimFilter`), evaluable in memory (`matchesScimFilter`), with `equalityOf()` for the indexed `userName eq "…"` lookups.
- **PATCH as identity providers send it** (`applyScimPatch`): `"Replace"`, `"False"` strings, path-less objects, `name.givenName`, `emails[type eq "work"].value` (created when missing), member removal by value. `id`, `meta` and `groups` are read-only.
- **Secure by default.** Every route needs an API key with the `scim:provision` scope (`apiKeysPlugin` from `@basaltkit/auth`); bind the key to the tenant and one firm's identity provider can never provision another. Passwords sent by the identity provider are dropped.
- **Your storage.** A five-method `ScimDirectory`; `MemoryScimDirectory` (per tenant) for tests.
- Adapter-agnostic: the same routes on Fastify, Express and Hono.

```bash
pnpm add @basaltkit/scim
```

## Use

```ts
import { scimPlugin, scimRoutes } from '@basaltkit/scim'

createApp({
  plugins: [
    apiKeysPlugin({ store }),
    scimPlugin({ directory: new FirmScimDirectory(), maxResults: 100 }),
    fastifyPlugin({ routes: [...appRoutes, ...scimRoutes({ prefix: '/scim/v2' })] }),
  ],
})

// The secret token the firm's admin pastes into the identity provider:
const { key } = await apiKeys.issue({ name: 'Entra ID', serviceId: 'scim:entra', tenantId, scopes: ['scim:provision'] })
```

A directory over `@basaltkit/auth` and `@basaltkit/teams` — deactivation removes the membership and calls `auth.revokeAllTokens()` — is in the [SCIM guide](https://basaltkit-docs.pages.dev/guide/scim).

## API

| API | Description |
|---|---|
| `scimPlugin({ directory, maxResults?, maxPayloadSize? })` | Registers the `SCIM` token. `maxResults` (default 100) caps a page. |
| `scimRoutes({ prefix?, meta? })` | The SCIM routes. `meta` are route defaults; default `{ scopes: ['scim:provision'] }`. |
| `ScimDirectory` | `listUsers({ filter?, startIndex, count })`, `getUser`, `createUser`, `replaceUser`, `deleteUser`, optional `groups` (`list`, `get`, `create`, `replace`, `delete`). Runs in the request: scope to `ctx().tenant`. |
| `MemoryScimDirectory` | In-memory directory per tenant, with groups. |
| `ScimError(status, detail, scimType?)` | Answered as a SCIM error body. `ScimError.conflict()`, `.notFound()`, `.invalidValue()`. |
| `parseScimFilter(text)` / `matchesScimFilter(resource, filter)` / `equalityOf(filter, attributes)` | The filter language. |
| `readPatchBody(body)` / `applyScimPatch(resource, operations)` | PATCH. |
| `toUserInput(body)` / `toGroupInput(body)` | Body validation (drops `id`, `meta`, `groups`, `schemas`, `password`). |
| `SCIM_SCHEMAS` | The schema and message URNs. |

Hooks: `scim:user_created`, `scim:user_updated` (`deactivated` / `reactivated` when `active` flipped), `scim:user_deleted`, `scim:group_created`, `scim:group_updated`, `scim:group_deleted` — each with `tenantId`.

Not supported (and advertised so): `/Bulk`, sorting, `/Me`, password changes, `If-Match`.
