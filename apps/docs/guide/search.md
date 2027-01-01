# Search

`@basaltkit/search` gives your app full-text search that is **tenant-scoped by
construction** — every query is forced to the caller's tenant, so results never
leak between tenants. In an app with no `tenancyPlugin` there is no tenant to
scope to: `tenantId` becomes optional on both `index()` and `search()`, and both
resolve to one internal scope, `SINGLE_TENANT_SCOPE` (`'@single'` — outside the
tenant-id grammar, so no tenant can ever be handed those documents), so they
always agree (see [Beyond SaaS](/guide/beyond-saas)). It ships an in-memory driver for dev/test and a
Meilisearch driver for production, behind one API; the separate
[Postgres](#already-on-postgres) and [Elasticsearch / OpenSearch](#elasticsearch-opensearch)
driver packages plug into the same seam.

Inside a tenant context the context tenant is authoritative: a `tenantId` passed
to `search()`, `remove()`, or on a document given to `index()`/`bulk()` must
name that tenant, and any other value throws `SearchTenantMismatchError`
(`403 SEARCH_TENANT_MISMATCH`) — so forwarding a client's `?tenantId=` can never
widen a query or plant a document in another tenant. Outside a tenant context
(jobs, CLI) the explicit value selects the tenant. `reindex()` follows the same
rule for *what it rebuilds* — inside a tenant context only that tenant — but
keeps the tenant each sync rule maps for *each row*: it never takes one from the
context, so a rule whose `document` omits `tenantId` is refused
(`TenantRequiredError`) whenever a tenant could exist. A tenant id
equal to `SINGLE_TENANT_SCOPE` — from the context, an argument, a document or a
`reindex()` row — is refused with `SearchTenantReservedError`
(`400 SEARCH_TENANT_RESERVED`).

::: warning Upgrading single-tenant indexes
Before `@basaltkit/search` 2.0 the single-tenant scope was `'default'` — a valid
tenant id, so a tenant named `default` found, overwrote and removed the
single-tenant documents. The index is derived data: rebuild it once
(`search.reindex(name)` for rules with a `backfill`, or re-run your indexing).
With `@basaltkit/search-postgres` you can re-key in place instead:
`UPDATE basalt_search SET tenant_id = '@single', document = jsonb_set(document, '{tenantId}', '"@single"') WHERE tenant_id = 'default'`.
Meilisearch and Elasticsearch derive the primary key from the tenant, so there
only a rebuild works. Skip it if `default` was ever a real tenant.
:::

[[toc]]

## Setup

```ts
import { createApp } from '@basaltkit/core'
import { searchPlugin, SEARCH, defineIndex } from '@basaltkit/search'

const app = await createApp({
  plugins: [
    searchPlugin({
      indexes: [defineIndex({ name: 'notes', fields: ['title', 'body'], filterable: ['folder'] })],
    }),
  ],
}).boot()

const search = app.container.get(SEARCH)
```

`defineIndex` declares which fields are searchable (`fields`) and which can be
filtered (`filterable`); `tenantId` is always filterable.

## Index and query

```ts
// index — the document carries its id and tenantId
await search.index('notes', { id: '1', tenantId: 'acme', title: 'Hello world', body: 'first note', folder: 'inbox' })

// query — tenant from options, or from the request context
const result = await search.search('notes', 'hello', { tenantId: 'acme', filters: { folder: 'inbox' } })
result.hits // [{ id, score, document }] — most relevant first
result.total
```

Inside a request, the tenant comes from `ctx().tenant` automatically:

```ts
import { z } from 'zod'
import { route } from '@basaltkit/fastify'
import { SEARCH } from '@basaltkit/search'
import { app } from './app.js'

const search = app.container.get(SEARCH)

export const searchNotes = route({
  method: 'GET',
  url: '/search',
  query: z.object({ q: z.string() }),
  handler: ({ query }) => search.search('notes', query.q), // tenant implicit
})
```

If no tenant can be determined, `search`/`remove` throw `TenantRequiredError`.

To seed an index (backfill, migration), `bulk` upserts many documents at once —
each still carries its own `tenantId`:

```ts
await search.bulk('notes', [
  { id: '1', tenantId: 'acme', title: 'Hello world', body: 'first note' },
  { id: '2', tenantId: 'acme', title: 'Release plan', body: 'ship it' },
])
```

## Relevance (in-memory driver)

The `MemorySearchDriver` tokenizes the searchable fields and scores by **term
frequency** with **prefix matching** (`qui` matches `quick`). It requires every
query term to match (**AND** semantics) and searches only the declared fields.
It's deterministic and dependency-free — ideal for dev and tests. Production
relevance (typo tolerance, stemming) is the Meilisearch driver's job.

A query only reads its own tenant's documents: the driver keeps each tenant's
documents, and their vocabulary, apart. Each document is tokenized once, by the
first query that needs it, and its tokens are kept until the document is
re-indexed or removed (or the index's searchable fields change), so the first
query after a restart costs more than the next ones. Treat an indexed document
as immutable: to change what it matches, index it again; editing the object in
place does not update its tokens.

## Keeping the index in sync

Wire domain hooks to the index and it maintains itself:

```ts
import { searchPlugin, defineIndex, syncRule } from '@basaltkit/search'

searchPlugin({
  indexes: [defineIndex({ name: 'notes', fields: ['title', 'body'] })],
  sync: [
    syncRule({ hook: 'note:created', index: 'notes',
      document: (p) => ({ id: p.note.id, tenantId: p.tenantId, title: p.note.title, body: p.note.body }) }),
    syncRule({ hook: 'note:updated', index: 'notes',
      document: (p) => ({ id: p.note.id, tenantId: p.tenantId, title: p.note.title, body: p.note.body }) }),
    syncRule({ hook: 'note:deleted', index: 'notes',
      remove: (p) => ({ tenantId: p.tenantId, id: p.noteId }) }),
  ],
})
```

`document` upserts a document (on create/update); `remove` deletes one. Return
`null` to skip an event.

### Emit the hook from your code

`sync` only *reacts* — something has to **emit** the hook on the core `HookBus`.
Pass it to your service (plugins receive it in `register`/`boot`) and emit after
the write:

```ts
// post.plugin.ts — hand the HookBus to the service
register({ container, hooks }) {
  container.singleton(POST_SERVICE, (c) => new PostService(c.get(POST_REPOSITORY), hooks))
}

// post.service.ts — emit after persisting
async create(input) {
  const post = await this.repository.create(input)
  await this.hooks.emit('post:created', { tenantId: ctx().tenant?.id ?? 'demo', id: post.id, name: post.name })
  return post
}
```

### Type the hook payloads

`BasaltHooks` has an index signature (`[hook: string]: unknown`), so a hook works
at runtime **without** declaring it. But then its payload is `unknown`, and the
`document` / `remove` mappers won't type-check (`p.id` errors). Declare the
payloads once — in any file that's part of the compilation — to get full type
safety on both `emit` and `syncRule`:

```ts
declare module '@basaltkit/core' {
  interface BasaltHooks {
    'post:created': { tenantId: string; id: string; name: string }
    'post:updated': { tenantId: string; id: string; name: string }
    'post:deleted': { tenantId: string; id: string }
  }
}
```

::: tip Not mandatory to run
The declaration isn't required for the code to run — it's what makes `emit()` and
the `syncRule` mappers type-safe. Skip it and the payload is `unknown` (you'd
cast, or annotate each mapper inline).
:::

## Who may see a hit

A driver filters by the fields you declared `filterable`, and nothing else. In a
product where visibility depends on a policy — a confidential matter is visible
only to the people assigned to it — that leaves search as the one surface with
no answer.

```ts
const page = await search.search('matters', q, {
  limit: 20,
  authorize: async (hits) => {
    const rows = await matters.findMany({ id: { in: hits.map((h) => h.id) } })
    const allowed = new Set(
      (await Promise.all(rows.map(async (m) => ((await gate.can(user, 'matter:read', m)) ? m.id : null))))
        .filter(Boolean),
    )
    return hits.filter((h) => allowed.has(h.id))
  },
})
```

::: danger Do not put the ACL in the index
Copying `assigneeIds` and `confidential` into the document and filtering there
is faster, and it makes the index a **second copy of an access rule**. Remove
someone from a confidential matter: the database changes, the index does not,
and search keeps showing it to them until somebody reindexes.

A stale index gives an old result. A stale ACL gives an unauthorized one.
:::

The hook runs after the driver, which is what lets the package keep asking until
your page is full — the thing you cannot do from outside without guessing an
over-fetch factor. `offset` counts authorized hits, so page two continues where
page one ended.

| Option | What it does |
| --- | --- |
| `authorize` | Returns the hits the caller may see, in the order given. Must not reorder — relevance is the driver's to decide |
| `maxScan` | How many driver rows a search may scan before giving up. Default: 20 pages, floor 200, capped by `searchPlugin({ maxScan })` (default `10000`); a larger per-call value throws `SearchPaginationError` |
| `totalExact` *(on the result)* | Whether `total` is the whole truth. A driver's total counts rows the caller may not see, and rendering it would put "42 results" above three rows |

Callers without the hook are untouched: one driver call, same behaviour.

`authorize` is the tool for engine hits. For database listings and counts, ask the
policy for its list form instead — see
[Policies decide one object, not a list](/guide/authorization#policies-decide-one-object-not-a-list).

## Searching inside documents

To find a word inside an uploaded PDF or Word file, index its text.
[`@basaltkit/text-extract`](/reference/packages/text-extract) reads PDF (with
the optional `unpdf` peer, in a worker thread), DOCX, ODT, RTF and text. It
returns the text page by page, or in chunks of about 3000 characters:

```ts
import { extractText } from '@basaltkit/text-extract'

const { content } = await files.download(file.id)
const text = await extractText({ content, contentType: file.contentType, name: file.name })
if (text.status === 'extracted') {
  await search.bulk('documents', text.parts.map((part) => ({ id: `${file.id}:${part.number}`, fileId: file.id, text: part.text })))
}
```

Run it in a job, not in the upload request: a 2000-page PDF takes seconds.
`extractText` never throws on a file it cannot read. It returns a status
(`no_text` for a scan that needs OCR, `too_large`, `failed`…) for the UI to show.

## Rebuilding an index

A rule fed by events knows only what was created after the rule existed. Add
search to data you already have and you get a box that returns nothing for
everything old — and an empty result is indistinguishable from "there is none".

Give the rule a `backfill` and the same declaration works in both directions:

```ts
syncRule({
  hook: 'matter:opened',
  index: 'matters',
  document: ({ matter }) => ({ id: matter.id, tenantId: matter.tenantId, number: matter.number }),
  backfill: async function* () {
    for (let page = 0; ; page++) {
      const rows = await matters.page(page, 500)
      if (rows.length === 0) return
      yield rows.map((matter) => ({ matter }))   // the same payload the hook carries
    }
  },
})

await search.reindex('matters', { all: true })       // every tenant, from a job or the CLI
await tenancy.forEach(() => search.reindex('matters')) // one tenant at a time
```

`backfill` yields **hook payloads**, not rows, so one `document` function serves
both paths. A second mapping written by hand is the drift this prevents: let it
disagree and the same search returns different things depending on whether a
record predates the last rebuild.

Every row is mapped and validated **before** the index is cleared, so a rebuild
that would fail leaves the old index in place instead of an empty one. That takes
two walks over `backfill` (memory stays bounded by one page); rows that change
between the walks can still fail the second one — rerun `reindex()` then. The
scope is then cleared, not appended to — a rebuild that appends leaves documents
for records that no longer exist — and an index whose rules have no `backfill`
raises, rather than reporting a rebuild that did nothing.

### What a rebuild clears

A rebuild clears before it writes, so its reach is never guessed:

| Where / how | Clears | Writes |
| --- | --- | --- |
| Inside a tenant context (request, `tenancy.run`, `tenancy.forEach`), or `{ tenantId }` | That tenant's documents only | The rows mapped to that tenant; other tenants' rows are skipped |
| `{ all: true }`, outside a tenant context | The whole index | Every row — `backfill` must yield every tenant's records |
| No option, no tenant context, tenancy registered | Refused — `SearchReindexScopeError` (`400 SEARCH_REINDEX_SCOPE`) | — |
| No option, single-tenant app | The whole index | Every row |

So rebuilding one tenant at a time is safe, and it is the way to go with a
database-per-tenant `backfill`: inside `tenancy.run(id, …)` (or
`tenancy.forEach`) the backfill's `db()` is that tenant's database, and the other
tenants' documents stay where they are. `{ all: true }` inside a tenant context,
and a `tenantId` naming another tenant than the context's, are refused
(`SearchReindexScopeError`, `SearchTenantMismatchError`).

A scoped rebuild clears through the driver's `clearTenant(index, tenantId)`,
which every built-in driver implements (Meilisearch delete-by-filter, Postgres
`DELETE … WHERE tenant_id`, Elasticsearch `_delete_by_query`). A custom driver
without it gets `SearchDriverCapabilityError` (`501 SEARCH_DRIVER_UNSUPPORTED`)
before anything is read or cleared — never a fallback to `clear()`, which would
wipe every tenant.

In a multi-tenant app `document` must return `tenantId`, scoped rebuild or not:
the tenant of a row never comes from the context, because a backfill over a
shared table would file every tenant's rows under it. A row without one throws
`TenantRequiredError` whenever `@basaltkit/tenancy` is registered, the rebuild
runs inside a tenant context, or it is scoped. Only a single-tenant app with no
context tenant files tenant-less rows under `SINGLE_TENANT_SCOPE`.

## Production with Meilisearch

```ts
import { searchPlugin, MeilisearchDriver, defineIndex } from '@basaltkit/search'

searchPlugin({
  driver: new MeilisearchDriver({ host: process.env.MEILI_HOST!, apiKey: process.env.MEILI_KEY }),
  indexes: [defineIndex({ name: 'notes', fields: ['title', 'body'], filterable: ['folder'] })],
})
```

The driver talks to the Meilisearch REST API directly (no SDK). Each document
gets a compound primary key so ids never collide across tenants, and **every
search is constrained with a `tenantId` filter** — the same isolation guarantee
as the in-memory driver. Your `filterable` fields are declared as Meilisearch
filterable attributes automatically.

## Already on Postgres?

If you'd rather not run a separate search service, `@basaltkit/search-postgres`
uses Postgres' native full-text search (`tsvector` / `ts_rank`) — bring your
`pg` client:

```ts
import { PostgresSearchDriver } from '@basaltkit/search-postgres'
searchPlugin({ driver: new PostgresSearchDriver({ client: pgPool }), indexes: [/* … */] })
```

It creates one GIN-indexed table for all indexes, feeds the searchable fields
into `to_tsvector`, ranks with `ts_rank`, and constrains every query to the
tenant — the same isolation guarantee, no extra infrastructure.

`table` may be schema-qualified (`table: 'app.search'`); the GIN index is named
with the separator flattened (`app_search_tsv_idx`), because Postgres does not
allow a schema-qualified index name. It still lands in the table's own schema.

### An index in each tenant's schema: `registerIndexes: 'per-tenant'`

With schema-per-tenant, the search table can live in each tenant's own schema.
Give the driver a client that runs on the request's `db()`, and isolation comes
from the connection instead of a `tenant_id` filter. The indexes must then be
registered inside each tenant's context, not once at boot, where there is no
tenant:

```ts
searchPlugin({ driver, indexes: [PARTIES, DOCUMENTS], registerIndexes: 'per-tenant' })
```

Nothing is registered at boot. A tenant's indexes are registered in its own
context the first time it uses search in the process (`index`, `bulk`,
`remove`, `search`, `reindex`). A failure is retried on the next call. To do it
up front, for example when a tenant is provisioned, call
`search.registerIndexes()` inside `tenancy.run(id, …)`.

### Under row-level security, add `searchFunction`

If the search table is protected by Postgres RLS (`rlsPolicySql`,
`tenancyExtension({ rls: true })`), **the GIN index silently stops being used**:
`@@` is not a `LEAKPROOF` operator, so it can never be evaluated before the
row-security policy, and every search becomes a sequential scan over every
tenant's documents (measured: 14.7 ms instead of 1.9 ms on 30 200 documents, and
it grows with the corpus).

Generate a tenant-scoped `SECURITY DEFINER` search function with
`rlsSearchFunctionSql` from `@basaltkit/prisma` and point the driver at it:

```ts
new PostgresSearchDriver({ client: pgPool, searchFunction: 'basalt_search_scoped' })
```

The function takes no tenant parameter — it reads the same `current_setting(…)`
the policy reads, so an unset tenant returns no rows. Do **not** reach for
`ALTER FUNCTION … LEAKPROOF` instead: it weakens the rule database-wide. Full
recipe and plans in the
[security guide](/guide/security#_3-automatic-tenant-scoping-covers-the-orm-—-not-raw-sql-or-foreign-key-scalars) and the
[`@basaltkit/search-postgres` README](https://github.com/basaltkit/basalt/tree/main/packages/search-postgres#row-level-security-the-gin-index-trap).

## Elasticsearch / OpenSearch

For large-scale relevance, `@basaltkit/search-elasticsearch` targets the
Elasticsearch 8.x / OpenSearch 2.x REST API directly (no SDK), with an injectable
`fetch`:

```ts
import { ElasticsearchDriver } from '@basaltkit/search-elasticsearch'

searchPlugin({
  driver: new ElasticsearchDriver({ node: process.env.ES_NODE!, apiKey: process.env.ES_API_KEY }),
  indexes: [defineIndex({ name: 'notes', fields: ['title', 'body'], filterable: ['folder'] })],
})
```

`register` maps searchable fields as `text` (with a `.keyword` sub-field) and
filterable fields as `keyword`; `search` uses `multi_match` with an exact
`track_total_hits`. Documents get a compound `<tenantId>:<id>` id — **each
segment percent-encoded**, so a `:` inside a tenant id or document id can't make
tenant `a:b` + id `c` collide with tenant `a` + id `b:c` — and **every search
carries a mandatory `tenantId` filter**, the same isolation guarantee as every
other driver. Plain UUID/slug ids are unchanged by the encoding. The bulk body
carries that id verbatim and the `/_doc/<id>` path encodes it once more (ES
decodes path segments), so `index()`, `bulk()` and `remove()` always address the
same document.

::: warning Auth: password vs API key
`username` + `password` use HTTP **Basic auth**. `apiKey` sends the header
`Authorization: ApiKey <key>` and expects an **API key** from
`POST /_security/api_key` — not your user's password. Passing the password as
`apiKey` returns `401`.
:::

## Testing your Elasticsearch connection

Before (or after) wiring it into your app, confirm the cluster and credentials
work end-to-end.

**1. Ping the cluster** — is it reachable and are the credentials valid?

```bash
curl -u elastic:$ELASTICSEARCH_PASSWORD http://localhost:9200     # Basic auth
curl -H "Authorization: ApiKey $ES_API_KEY" http://localhost:9200 # or an API key
```

A JSON body with `version.number` means you're in. A `401 security_exception`
means the credentials are wrong.

**2. Smoke-test the driver** — index a throwaway document, search it, verify
tenant isolation, then clean up. Save as `smoke.mjs` and run
`node --env-file=.env smoke.mjs`:

```ts
import { ElasticsearchDriver } from '@basaltkit/search-elasticsearch'

const driver = new ElasticsearchDriver({
  node: process.env.ELASTICSEARCH_URL,
  username: process.env.ELASTICSEARCH_USERNAME, // or apiKey: process.env.ES_API_KEY
  password: process.env.ELASTICSEARCH_PASSWORD,
  refresh: 'wait_for', // make writes visible immediately (tests only)
})

const INDEX = 'basalt_smoke_test'
await driver.register({ name: INDEX, fields: ['title'], filterable: [] })
await driver.index(INDEX, { id: '1', tenantId: 'demo', title: 'Hello Basalt' })

const found = await driver.search(INDEX, { tenantId: 'demo', q: 'hello' })
console.log('found:', found.total, found.hits[0]?.document.title) // → 1 'Hello Basalt'

const other = await driver.search(INDEX, { tenantId: 'other', q: 'hello' })
console.log('other tenant sees:', other.total) // → 0  (isolation holds)

await driver.clear(INDEX) // leave no trace
```

Seeing `found: 1 'Hello Basalt'` and `other tenant sees: 0` confirms indexing,
relevance, and tenant isolation all work against your cluster.

**3. In the app** — `searchPlugin` calls `register` for every index at boot, so a
bad connection or bad credentials **fail fast at startup**. If the app boots, the
connection is good; then hit your search route.

## Filters and paging

```ts
await search.search('notes', 'report', {
  tenantId: 'acme',
  filters: { folder: 'work' },        // exact match; an array means "any of"
  limit: 20,
  offset: 40,
})
```

Both usually come from a query string, so `search()` checks them before any
driver runs and throws a `400` rather than forwarding them:

- `limit`/`offset` must be non-negative integers, `limit` at most `maxLimit`
  (default `1000`) and `offset` at most `maxOffset` (default `10000` — the window
  Elasticsearch enforces anyway; past it, narrow with a filter) — both set on
  `searchPlugin({ maxLimit, maxOffset })` — `SearchPaginationError`
  (`SEARCH_INVALID_PAGINATION`).
- On an index listed in `searchPlugin({ indexes })`, a filter may only name a
  `filterable` field (or `tenantId`) — `SearchFilterNotFilterableError`
  (`SEARCH_FILTER_NOT_FILTERABLE`). Otherwise any stored field becomes an oracle
  for values the index never meant to expose.
- A filter value must be a string, a finite number, a boolean, or a flat array
  of those — `SearchFilterValueError` (`SEARCH_INVALID_FILTER_VALUE`).
  `null`/`undefined` are refused, not dropped: `{ ownerId: user?.id }` with no
  user must not quietly become "every owner".

## Reference

| API | Purpose |
| --- | --- |
| `defineIndex({ name, fields, filterable? })` | Declare an index. |
| `searchPlugin({ driver?, indexes?, sync?, maxLimit?, maxOffset?, maxScan? })` | Register the service, indexes and sync rules. |
| `SEARCH` | DI token → the `Search` service. |
| `search.index/bulk/remove/search` | Index, bulk-index, remove, query. |
| `search.reindex(index, { tenantId?, all? })` | Rebuild from the rules' `backfill` — one tenant (the context's, or `tenantId`) or, with `all`, every tenant. |
| `MemorySearchDriver` · `MeilisearchDriver` | Built-in dev/test and production backends. |
| `PostgresSearchDriver` (`@basaltkit/search-postgres`) | Postgres full-text backend — no separate search service. |
| `ElasticsearchDriver` (`@basaltkit/search-elasticsearch`) | Elasticsearch / OpenSearch backend for large-scale relevance. |

See the [notes SaaS cookbook](/cookbook/notes-saas) for search in a full app.
