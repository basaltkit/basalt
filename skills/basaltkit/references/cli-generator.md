# CLI and generators

## Entry points in an app

- `pnpm basalt <command>` → `tsx bin/basalt.ts`. `bin/basalt.ts` forwards
  `update|add|doctor|info` to create-basalt (before importing the app),
  runs `upgrade` and `make:*` without booting, and boots the app **with dev
  commands** for everything else (`runCli({ app })`). Dev tools
  (`@basaltkit/generator`, `@basaltkit/ai`) are imported only there — never
  from `src/`.
- Global launcher: `npm i -g @basaltkit/cli` → `basalt …` uses the app's
  versions; `basalt new` → create-basalt.

```bash
pnpm basalt list                 # grouped commands; `basalt list make`, `basalt help <cmd>`
pnpm basalt routes               # routes with their declared guards — check security meta here
pnpm basalt dev [--worker]       # watch + restart; starts even if the app can't boot yet
pnpm basalt info | doctor        # versions / project health (create-basalt)
pnpm basalt update [--dry]       # bump dependencies (create-basalt)
pnpm basalt add ui|cli|mcp       # add a feature to an existing app
pnpm basalt upgrade              # framework codemods
pnpm basalt prisma:sync --yes    # merge @basaltkit/*-prisma models into prisma/schema.prisma
pnpm basalt schedule:list
pnpm basalt tenant:list | tenant:create <id> --name=… | tenant:run <id> <command>
```

Commands come from packages via the `commands` metadata bucket; a package's
commands appear only when its plugin is registered (e.g. `tenant:*` with
tenancy, `queue:*` with a queue plugin). Write your own command as a
`CommandDefinition` and pass it through `commandsPlugin([...])` in
`bin/basalt.ts`'s `buildApp({ commands })` — read `CommandDefinition` in
`@basaltkit/cli`'s `.d.ts`.

## Generators — `@basaltkit/generator`

```bash
pnpm basalt make:resource Invoice            # schema, repository, service, plugin, routes, test + wires src/app.ts
pnpm basalt make:resource Invoice --prisma   # Prisma repository + model appended to schema.prisma (default when prisma/schema.prisma exists)
pnpm basalt make:resource Invoice --sqlite   # node:sqlite repository + MIGRATIONS step
pnpm basalt make:resource Webhook --public   # no meta.auth (deliberately public)
pnpm basalt make:resource Note --no-tenant   # no tenant scoping (single-tenant data)
pnpm basalt make:resource Doc --tenant=schema   # schema-/database-per-tenant: no tenantId column
pnpm basalt make:service Billing             # minimal service (no repo/schema siblings) — orchestration, rules
pnpm basalt make:schema|make:repository|make:plugin|make:routes|make:test <Name>
# common: --module=<name> (≥ 1.9) --dir=<project root> --force --no-register --soft-delete
```

`--dir` is the **project root** (where `src/app.ts` lives), not a module
folder: `--dir=src/modules/academic` nests a whole `src/…` tree, writes a
separate `.prisma` file and cannot wire `src/app.ts`. The module folder is
named after the resource unless you pass `--module=<name>` (generator ≥ 1.9):
`make:resource Course --module=academic` writes `src/modules/academic/course.*.ts`
and wires it; on ≤ 1.8 generate, then move the files and fix the imports.

Generated code is the house style: `src/modules/<kebab>/<kebab>.{schema,repository,service,plugin,routes}.ts`,
tokens `<NAME>_SERVICE`/`<NAME>_REPOSITORY`, routes wrapped with
`meta.auth: true`, tenant-scoped repositories using `requireTenantId()`,
by-id writes via `updateMany/deleteMany` (another tenant's row = not found),
and a test using `createTestApp`. Caveats: the generated `requireAuth`
wrapper spreads `{ auth: true, ...r.meta }`, so a route's own `meta.auth`
overrides it (keep it that way only for deliberate `auth: false`); the
generated `create(input)` records no owner — add `ownerId` from `ctx().user`
when rows have owners. `basalt routes` lists a resource requirement as a
repeated permission (`contacts:write, contacts:write` = grant + policy). After generating with `--prisma`:
`pnpm db:migrate --name add_<name> && pnpm db:generate`. Wiring into
`src/app.ts` is all-or-nothing; if it reports it could not wire, add the
plugin and `...routes` by hand. Authorization (`meta.can`, policies) is
**not** generated — add it.

## AI tooling (dev-only) — `@basaltkit/ai`

Register `...aiCommands()` in `bin/basalt.ts` (devDependency).

- `basalt ai:doctor` — offline rules engine, exit 1 on error findings; run it
  after changes and in CI. Rules include `missing-tenant-membership`,
  `context-at-module-scope`, `tenant-fk-not-composite`, `schema-not-migrated`,
  `framework-schema-drift`, `plugin-default-memory-store`,
  `platform-route-accepts-tenant`, `detached-hook-bus`, `zod-v3-import`,
  `insecure-app-secret`, `in-memory-security-store`.
- `basalt ai:analyze` — detected stack/models; `ai:fix [id]` applies an auto-fix.
- `ai:plan` / `ai:make` need a model provider; treat their output like any
  other code — verify against the installed API.
- Known false positives (ai 1.8): `prisma-lazy-boot` fires on create-basalt
  `--prisma` apps although `prismaPlugin({ assertMigrated: true })` validates
  the DB at boot; its suggested `container.get(PRISMA)` token does not exist
  (the token is `DB`). `fastify-logger-off` says 500s stay silent, but the
  adapters' default reporter prints them to the console (≤ 3.1) or, from
  http/adapters 3.2 + logger 1.4, sends them to the app `LOGGER` with
  `requestId` — and its suggested fix (Fastify's own logger) is unnecessary. Do not add code just to silence a
  false positive; report it.
