# @basaltkit/admin

## 2.1.0

### Minor Changes

- c3986a8: Master-detail, for example a team's members or a note's shares (LexFirma C1).
  
  - `defineResource({ relations: { members: { resource, foreignKey, label } } })` declares a detail.
    - `resource.relations()`, `relation(name)` and `relationScope(name, parent)` read it.
    - `UnknownRelationError` is thrown for a name that is not declared.
  - `scopedDataSource(source, { teamId })` narrows a data source to one parent:
    - `list` filters by the parent and drops any row outside it, even when the backend ignores the filter;
    - `create` sets the foreign key, and `update` keeps it;
    - `get`, `update` and `remove` treat another parent's row as missing.
  - `ListParams.filters` holds exact-match filters, honoured by `memoryDataSource`.
  - `RelatedList` (React and shadcn) shows one parent's detail with an add form. The foreign key is neither shown nor asked for.
  - `DataTable` gets `hiddenColumns`, and `ResourceForm` gets `fixedValues`.

## 2.0.0

### Major Changes

- d5ca076: **Zod 3 is no longer supported.** These packages now require zod 4.
  
  The peer range was `^3.24.0 || ^4.0.0`. It is now `^4.0.0`, which is a breaking
  change for any application still on zod 3: the install will refuse the peer
  rather than fail somewhere subtle at runtime, which is the point of declaring it.
  
  The move itself was overdue — the repository has been testing against zod 4 only
  for some time, through a workspace override, so the second half of that range was
  a claim nobody was checking. Supporting a major version you never run is worse
  than not supporting it: it holds back the API surface (a schema written against
  zod 4's `z.iso.datetime()` cannot be expressed in 3) while promising a
  compatibility that would break on first contact.
  
  **Upgrading.** Most applications need only `pnpm add zod@^4`. Zod's own 3-to-4
  migration guide covers the API changes; the ones that touch Basalt users most are
  `z.string().datetime()` becoming `z.iso.datetime()`, and error customisation
  moving from `message`/`invalid_type_error` to a single `error` parameter.
  
  The peer asks for `^4.0.0` and not the version this repo happens to test —
  requiring the newest 4.x would force every consumer to move in step with us for
  no reason. `@basaltkit/ai` takes zod as a direct dependency rather than a peer,
  so its range narrowing is not breaking for anyone.
  
  **The zod 3 code goes with it.** `@basaltkit/http` carried a hand-rolled
  `switch` over `_def.typeName` — 75 lines reimplementing what zod 4's
  `z.toJSONSchema` does natively — reachable only when the native converter was
  absent, which now never happens. `@basaltkit/mcp` normalised two shapes of
  `_def` for every introspection. Both are gone, along with the coverage test
  that existed solely to drive the dead path by mocking zod's converter away.
  
  `create-app` also scaffolded UI applications pinned to `zod@^3.24.0`. A project
  generated after this change would have failed its own install against the new
  peer; it now scaffolds `^4.0.0`.

### Minor Changes

- 36ab1a1: `defineResource` accepts field labels and enum option labels.
  
  Every label was derived from the field name through `humanize()`, which is an
  English transformation of an identifier — `taxId` reads *Tax Id*, `idDocumentNumber`
  reads *Id Document Number* — and an enum's options came out as the stored values:
  `person`, `company`, `bi`. In an application written in another language the
  generated form ends up half in English and half in database values, which is
  enough to make hand-writing the form the easier option. It is not only a
  translation problem: an English admin whose field name is the developer's name
  for the thing has it too.
  
  ```ts
  defineResource({
    name: 'contacts',
    schema: ContactSchema,
    fields: {
      taxId: { label: 'NIF' },
      kind: { label: 'Tipo', options: { person: 'Pessoa', company: 'Empresa' } },
    },
  })
  ```
  
  One map, keyed by field name, covering the table and both form modes — the same
  translation should not need three copies.
  
  **Labelling never changes what is stored.** `field.options` still holds
  `['person', 'company']`, which is what the form submits and the schema
  validates; the display text lands in a separate `field.optionLabels`, read
  through the new `optionLabel(field, value)`. Making `options` value/label pairs
  would have read better and broken every renderer, including third-party ones;
  this way a renderer that has never heard of the feature shows exactly what it
  shows today. An option left unlabelled keeps its raw value, and a key naming no
  field is ignored — a rename leaves stale entries behind, and refusing to
  describe the resource over a leftover translation would be a poor trade.
  
  `DataTable` shows the label in enum cells too: a table reading `person` beside a
  form reading *Pessoa* is worse than either alone. `formatCell` now takes a
  `Field` as well as a bare `FieldType`, which behaves as before. `ResourceForm`
  gains `chooseLabel` for an empty select's placeholder, mirroring `submitLabel` —
  the last hardcoded English string inside a translated form.

### Patch Changes

- 36ab1a1: Drop the `node:crypto` import so the package bundles for the browser.
  
  `memoryDataSource` used `randomUUID` from `node:crypto` to mint an id, and the
  barrel re-exports that module — so importing `defineResource` pulled a Node
  builtin into the bundle. This package is the engine two React bindings render;
  its destination is the browser, and bundlers failed outright:
  
  ```
  "randomUUID" is not exported by "__vite-browser-external"
  ```
  
  Every consuming application had to alias `node:crypto` to a shim of its own.
  
  The id now comes from `globalThis.crypto.randomUUID()` where it exists, with a
  counter fallback. Not `crypto.randomUUID()` alone: that requires a secure
  context and is undefined on plain http — how a developer reaches a dev server
  from a phone on the local network — so it would have moved the failure rather
  than removed it. Ids from an in-memory source need only be unique within one
  process.
  
  `node:crypto` was the only Node builtin in the package, so the whole entry point
  is now isomorphic. A test asserts that no file under `src` imports from `node:`,
  because that failure surfaces in the consumer's bundler, far from the line that
  caused it.

## 1.0.2

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.

## 1.0.5

### Patch Changes

- Lockstep 1.0.5 release. No code changes in this package; it moves with the
  ecosystem-wide durable/Redis backend expansion (tenancy, events outbox,
  webhooks, rate-limiting, idempotency). Internal `@basaltkit/*` dependencies now
  use caret ranges (`workspace:^`).

## 1.0.0

### Major Changes

- **First stable release.** The public API is now covered by semantic versioning: breaking changes only in a new major, features in a minor, fixes in a patch. No functional change from 0.32.0 — this release marks the stability commitment across the `@basaltkit/*` ecosystem.

## 0.24.0

## 0.23.0

## 0.22.0

## 0.21.0

## 0.20.0

## 0.19.0

## 0.18.0

## 0.17.0

## 0.16.0

## 0.15.0

## 0.14.0

## 0.13.0

## 0.12.0

## 0.11.0

## 0.10.0

## 0.9.0

## 0.8.1

## 0.8.0

## 0.7.0

## 0.6.0

## 0.5.1

## 0.5.0

## 0.4.0

## 0.3.0

## 0.1.0

### Minor Changes

- Initial public release of the Basalt ecosystem — a batteries-included,
  self-hosted toolkit for building SaaS applications on Node.js with Fastify,
  Prisma, Zod and TypeScript.

  Included in 0.1.0:

  - **Foundation**: core (DI container, plugin lifecycle, AsyncLocalStorage
    context, hooks), config, env, events, logger.
  - **Infrastructure**: fastify adapter (typed routes, enrichers, guards),
    prisma (tenant-scoping extension, per-tenant client pool), cache, queue,
    scheduler, storage, mailer, cli.
  - **SaaS domain**: tenancy (resolvers, per-request context, hooks), auth
    (password hashing, JWT with refresh rotation + reuse detection, sessions),
    permissions (roles, wildcards, policies, tenant scoping), subscriptions
    (plans, trials, feature limits, gateway drivers, idempotent webhooks),
    audit, activity, notifications.
  - **Developer experience**: testing (createTestApp, mail/queue fakes, time
    travel), create-basalt, sdk (typed client from Zod endpoints),
    generator (basalt make).
  - **Admin/product**: admin and dashboard (headless engines), admin-react
    (React binding).

  This is an early, pre-1.0 release: APIs may change before 1.0, and several
  stores ship in-memory (see KNOWN_LIMITATIONS.md).
