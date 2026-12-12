# @basaltkit/cli

## 1.11.0

### Minor Changes

- 12e1a6b: Commands run in the central plane (BK-U01), and `prismaMigrator` takes an `envKey` (BK-U05).
  
  - `runCli` runs each command inside a context of its own, filled by the plugins' `'cli:enrichers'` (new `CliEnricher` type) — the CLI counterpart of `http:enrichers`. An enclosing context is kept.
  - `prismaPlugin` registers a CLI enricher that puts its central `client` in `ctx().db`, so `db()` and stores over `tenantClient()` (auth, permissions, audit) work in `basalt tenant:create` and friends; the audit entry of a created tenant is no longer lost to `DB_UNAVAILABLE`.
  - `prismaMigrator({ envKey })` also sets the tenant's URL in that variable, for a tenant config that reads a prefixed name instead of `DATABASE_URL`. `prismaMigrateEnv()` is exported for testing.

### Patch Changes

- Updated dependencies [12e1a6b]
  - @basaltkit/http@3.1.0

## 1.10.0

### Minor Changes

- cd77392: `basalt list` groups commands by the prefix before the first `:` (ungrouped ones like `dev` and `routes` on top, then `ai`, `db`, `queue`, `tenant`, … alphabetically, registration order inside). `basalt list <group>` — or just `basalt <group>`, e.g. `basalt tenant` — shows one group, and an unknown group names the ones there are. A mistyped command gets a suggestion: `Unknown command "tenant:migrat". Did you mean tenant:migrate?` (also for the bare action: `migrate` → `tenant:migrate`). No command was renamed. New exports: `renderCommandList`, `commandGroup`, `commandGroups`, `suggestCommands`.
- 08f1af8: `basalt help <command>` (or `basalt <command> --help`) prints a command's usage line, description and flags without running it. `CommandDefinition` gains optional `usage` (what follows the name: `'<id> [--force] [--yes]'`) and `flags` (`{ '--yes': 'Skip the confirmation' }`). The framework's commands — `routes`, `dev`, `upgrade`, `publish`, `tenant:*`, `queue:*`, `db:status`, `prisma:sync`, `ai:fix|plan|make`, `audit:verify`, `generate:docs`, `schedule:run`, `mail:preview` — move their usage out of the description into these fields, so `basalt list` shows one short line per command. New export: `renderCommandHelp`.

### Patch Changes

- Updated dependencies [08f1af8]
  - @basaltkit/http@3.0.1

## 1.9.0

### Minor Changes

- 00fb5a3: `runCli` warns when two commands share a name. The first registered still runs, but `basalt` now says on stderr which one ran and which were ignored (and `basalt list` shows the name once, with the same warning). Before, the duplicate vanished silently — e.g. `tenancyPlugin`'s own `tenant:migrate` hid a `tenantMigrateCommand` passed in `bin/basalt.ts`, which then looked broken.

## 1.8.0

### Minor Changes

- 0a1229b: `basalt dev` no longer prints the route table by default: it booted the app a second time (database connections included, up to 10s) before every dev session for output `basalt routes` gives on demand. Pass `--routes` to get it; `--no-routes` keeps working as a no-op. create-basalt's bin template comments follow, and `basalt update` refreshes them in an untouched bin.

## 1.7.1

### Patch Changes

- 97aa634: `basalt upgrade` with nothing to change now says "No codemods to apply. To update the dependencies: basalt update" instead of "everything is up to date", which read as if the dependencies had been checked. The command's description says the same.

## 1.7.0

### Minor Changes

- 1c1f608: `basalt new <name> [flags]`: the global launcher scaffolds an app. It runs `create-basalt@latest` with the same arguments (`pnpm dlx` when pnpm is installed, else `npx`; `--pm=` picks the manager), so it always gets the latest scaffolder whatever the launcher's version, and keeps the exit code. Outside an app, `basalt` now suggests `basalt new my-app`.

## 1.6.0

### Minor Changes

- db6ffcf: `basalt dev` is now a better `pnpm dev`:
  
  - **It starts while the app cannot boot.** A create-basalt `bin/basalt.ts` sends `dev` to the new `runDev()` before importing the app. It boots the app only for the route table; when that fails (a variable missing, the database down, code mid-edit) it prints the reason and starts the watcher anyway, which restarts the server on every save. A boot that hangs gives up after 10 s.
  - **One app per session.** The boot that reads the route table is shut down before the server starts (it kept a second database pool and every connection open for the whole session).
  - **It runs `src/dev.ts` first** when present, which is what `pnpm dev` runs (`.env` and `NODE_ENV=development` before the server). Before, it ran `src/server.ts`.
  
  `create-basalt update` patches an untouched `bin/basalt.ts` with the new `dev` block (or prints it to paste into a customised one).

## 1.5.0

### Minor Changes

- 287da76: A global `basalt` launcher: `npm i -g @basaltkit/cli`, then `basalt <command>` anywhere inside an app runs that app's `basalt` script through its own package manager (`pnpm basalt …`, `npm run basalt -- …`, yarn, bun), with the arguments and the exit code unchanged. The app's code and pinned versions always run, never the launcher's. Outside an app it says so and exits 1.

## 1.4.2

### Patch Changes

- 5ef14ee: New apps ignore `@basaltkit/deploy`'s state and pre-migration dumps: `.gitignore` gains `/.basalt/` and `/backups/`, and the shipped `.dockerignore` (also written by `basalt publish dockerfile`) gains `.basalt` and `backups` — anchored at the root, so an app's own `backups` module is still copied into the image.

## 1.4.1

### Patch Changes

- 8af28a1: Dependency moves only. The `@basaltkit/http` dependency moves to `^3.0.0` (`api-keys-ui`, `cli`, `comments`, `drives`, `files`, `inbound-mail`, `teams`, `teams-ui`); `activity` moves `@basaltkit/tenancy` to `^4.0.0`, `backup` moves `@basaltkit/prisma` to `^4.0.0` and `dashboard` moves `@basaltkit/subscriptions` to `^6.0.0` (types only). Each is an ordinary dependency used as a private copy: these packages build routes, escape HTML or read the request context through it, and share no container token, error class or `RouteMeta` augmentation with the app, so their routes run on either line at runtime. No API change.
  
  On an app still on `@basaltkit/fastify` 2.6 / `http` 2.8, a caret update of one of these installs a second, private copy of the new line next to the app's. Mixed lines are tested at runtime only: upgrade with the whole set (`pnpm basalt update`), see https://basaltkit-docs.pages.dev/guide/whats-new#upgrading-since-1-13.
- Updated dependencies [0d6e137]
- Updated dependencies [14181b0]
- Updated dependencies [24c317b]
  - @basaltkit/http@3.0.0

## 1.4.0

### Minor Changes

- 0353877: Route security review (BK-025). `@basaltkit/http` adds `describeRoutes()` — a pure normaliser of the `http:routes` bucket into rows with each route's declared `auth`, `can`, `rateLimit`, `tenant` (read from `meta.tenant` only: `'required'`, `'exempt'`, `'central-only'` for `meta.tenant: 'never'`, or `null` when undeclared — new values may be added in a minor, so switch with a `default` branch), `public` and other guarded keys (`meta.central: true`, the `@basaltkit/teams` membership bypass, is listed there as `central`) — and `findUnguardedRoutes()`, which lists the routes missing required guards (explicit opt-outs such as `auth: false` pass; only `auth: true`, the value `authPlugin` enforces, counts as `auth`). Both are also exported from the zod-free subpath `@basaltkit/http/route-table`, so a test can assert on the route table after `app.boot()` without listening. `basalt routes` now prints a column per guard, `--json` prints the rows as one JSON array, and `--unguarded --require=auth,can [--allow=<glob,…>]` lists offenders and exits 1. It checks route meta only: app-wide rate limits, URL-based tenancy, app hooks and edge routes (health, metrics, openapi) are not visible to it. `@basaltkit/cli` now depends on `@basaltkit/http` (it imports only the zod-free subpath).

### Patch Changes

- f9c5886: A tested production path for scaffolded apps (BK-026). New apps get `tsconfig.build.json`, a `build` script (`tsc -p tsconfig.build.json`), `start` running `node --enable-source-maps dist/src/server.js` (the old tsx start stays as `start:dev`) and a multi-stage `Dockerfile` (build with the dev toolchain, prune devDependencies, run on `node:22-slim` as `USER node` with a `HEALTHCHECK`). With `--prisma` the client is generated into `./generated/prisma` (outside `src/`) and imported through a package.json `imports` alias (`#db/client.js`), `@prisma/client-runtime-utils` is a direct dependency (the generated runtime requires it by name; pnpm otherwise hides it from plain `node`), and `pnpm-workspace.yaml` approves the `prisma` / `@prisma/engines` build scripts so a pnpm 11 install no longer fails with `ERR_PNPM_IGNORED_BUILDS`. `create-basalt update` offers the missing pieces to older apps (never rewriting an existing `start` script — the change is printed), and `create-basalt doctor` statically flags a tsx `start`, a missing `build`, a stale `dist/`, a client generated under `src/` and a missing `@prisma/client-runtime-utils`.
  
  `@basaltkit/cli`: `basalt publish dockerfile` / `ci` now work for a scaffolded app. The Dockerfile used to install `--prod` with no build stage and run `dist/main.js`, which no Basalt app produces; it is now the same multi-stage file create-basalt ships (one source, exported as `DOCKERFILE` with `DOCKERIGNORE`, `CI_WORKFLOW`, `EDITORCONFIG` and `PRODUCTION_ENTRY`). The CI stub also typechecks and pins pnpm 11 for `pnpm/action-setup`.
- Updated dependencies [0353877]
- Updated dependencies [7a3fd88]
- Updated dependencies [eeb90bb]
- Updated dependencies [e600b0a]
- Updated dependencies [e74b21b]
- Updated dependencies [3ce3446]
- Updated dependencies [f029638]
- Updated dependencies [3740447]
- Updated dependencies [8b76628]
- Updated dependencies [36b800c]
- Updated dependencies [500edef]
  - @basaltkit/http@2.8.0
  - @basaltkit/core@1.6.0

## 1.3.0

### Minor Changes

- 70332b7: `nodeUpgradeFs(baseDir?)` resolves relative paths against the directory being upgraded (default: the current working directory), and `basalt upgrade --dir=<path>` passes it — before, `--dir` listed one tree and read/wrote paths relative to `process.cwd()`. `runCli` now follows `Unknown command "update" | "add" | "doctor" | "info"` with a hint to run `npx create-basalt@latest <command>`: those project commands live in create-basalt, and its `update` teaches an older `bin/basalt.ts` to forward them.

## 1.2.5

### Patch Changes

- fb85c40: Security (scaffold & dev tooling hardening):
  
  - `create-basalt`: with tenancy + auth (the default), new apps now depend on `@basaltkit/teams` and register `teamsPlugin()` + `tenantMembershipPlugin()`, so an authenticated user can no longer act on a tenant they do not belong to by changing `x-tenant-id`/`Host` (a dev-only seed adds registrants to the `demo` tenant). The `securityPlugin` global per-IP rate limit is now enabled, not commented out. `pnpm dev` runs a new `src/dev.ts` that opts into `NODE_ENV=development`; `pnpm start` does not, and the app's `NODE_ENV` now defaults to `production`. `@basaltkit/*` dependency ranges are generated from each package's current release line instead of a frozen `^1.0.0`. A `.dockerignore` is scaffolded.
  - `@basaltkit/env`: `secret()` applies `devDefault`, and accepts placeholder-looking values, only when `NODE_ENV` is explicitly `development` or `test`. An unset `NODE_ENV` (or any other value) now counts as production, so a deploy that forgets `NODE_ENV` can no longer boot on the public dev default. Set `NODE_ENV=development` locally (the scaffold's `pnpm dev` does this).
  - `@basaltkit/ai`: the `missing-tenant-membership` doctor rule now fires for tenancy + auth even when `@basaltkit/teams` is not installed (recommending installing it). Plans are validated before code generation: field and relation names must be plain identifiers, entity and audit-event names are restricted, and enum values are emitted as escaped string literals, so a crafted plan cannot inject code into generated sources (`assertSafePlan` / `UnsafePlanError`).
  - `@basaltkit/ai-mcp`: `basalt_make` validates the client-supplied plan against `ArchitecturePlanSchema` instead of casting it, and rejects invalid plans.
  - `@basaltkit/cli`: `basalt publish dockerfile` also writes a `.dockerignore`, so `COPY . .` can no longer bake `.env` or private keys into image layers.

## 1.2.4

### Patch Changes

- 8d25857: Document why these drivers deliberately omit the queue's new optional `list()`
  capability (so `basalt queue:jobs` reports it as unsupported rather than faking
  it): AMQP has no non-destructive read (`basic.get`/consume hide the message from
  real workers and mark it redelivered); SQS's `ReceiveMessage` starts the
  visibility timeout and bumps `ApproximateReceiveCount`, so peeking could redrive
  jobs into the DLQ; and Kafka, while non-destructive to read, is a log with no
  per-message state, so any job states would be invented. Looking at a queue must
  never change it. The CLI README now lists `queue:jobs` among the plugin-registered
  commands.

## 1.2.3

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/core@1.3.1

## 1.2.2

### Patch Changes

- 59cf29c: `parseArgv` understands negated flags, making `basalt dev --no-routes` actually work.
  
  A bare `--no-<name>` now yields `flags['<name>'] === false` instead of `flags['no-<name>'] === true`. `basalt dev` has always tested `flags['routes'] !== false`, so the documented `--no-routes` opt-out was a silent no-op — the route table printed regardless. Only the bare form negates; `--no-cache=x` still parses as the literal key `no-cache`.

## 1.2.0

### Minor Changes

- 99b0e47: Make `basalt dev` worth using over a bare `tsx watch`.

  - **Route table on boot** — `basalt dev` now prints the app's registered HTTP routes (method, url, and an auth/rate-limit/tags flags column) before starting the server. The app is already booted by the CLI runner, so this is adapter-agnostic (reads the `http:routes` metadata). New pure `devRouteRows(routes)` (exported, tested).
  - **`--worker`** — also starts a watched `queue:work` process alongside the server, so jobs process in dev without a second terminal (the real producer/worker topology; each restarts independently). `--queue=<name>` scopes it.
  - **`--no-routes`** skips the table. Server watching still delegates to `tsx watch` / `node --watch`.

  create-basalt: the generated `bin/basalt.ts` help now mentions `basalt dev`.

## 1.1.0

### Minor Changes

- b429744: Add the `dev`, `upgrade` and `publish` built-in commands.

  - **`dev [--entry=<file>]`** — runs the app with watch + auto-restart, delegating to `tsx watch` when resolvable, else `node --watch` (with `--experimental-strip-types` for `.ts`). Entry is probed (`src/main.ts` → `src/index.ts` → …) or given via `--entry`. Exposes the pure `resolveDevEntry` / `resolveDevRunner`.
  - **`upgrade [--dir] [--dry] [--only=<id>]`** — a versioned codemod engine (`Migration` / `runUpgrade` / `UpgradeFs`) with the `rename-machize-scope` migration (`@machize/*` → `@basaltkit/*`) shipped. `--dry` previews without writing.
  - **`publish [<id>] [--dir] [--force]`** — copies bundled stub groups (`dockerfile`, `ci`, `editorconfig`) into the app à la `vendor:publish`; skips existing files unless `--force`. Exposes `Publishable` / `runPublish` / `PublishFs`.

  All three are added to `builtinCommands()`, so every `runCli` app gets them.

## 1.0.5

### Patch Changes

- Lockstep 1.0.5 release. No code changes in this package; it moves with the
  ecosystem-wide durable/Redis backend expansion (tenancy, events outbox,
  webhooks, rate-limiting, idempotency). Internal `@basaltkit/*` dependencies now
  use caret ranges (`workspace:^`).

## 1.0.4

### Patch Changes

- Add io.confirm(question) to CommandIo for interactive yes/no prompts (readline-backed; memoryIo({ answers }) drives it in tests).

## 1.0.0

### Major Changes

- **First stable release.** The public API is now covered by semantic versioning: breaking changes only in a new major, features in a minor, fixes in a patch. No functional change from 0.32.0 — this release marks the stability commitment across the `@basaltkit/*` ecosystem.

## 0.24.0

### Patch Changes

- @basaltkit/core@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/core@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/core@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/core@0.21.0

## 0.20.0

### Patch Changes

- @basaltkit/core@0.20.0

## 0.19.0

### Patch Changes

- @basaltkit/core@0.19.0

## 0.18.0

### Patch Changes

- @basaltkit/core@0.18.0

## 0.17.0

### Patch Changes

- @basaltkit/core@0.17.0

## 0.16.0

### Patch Changes

- @basaltkit/core@0.16.0

## 0.15.0

### Patch Changes

- @basaltkit/core@0.15.0

## 0.14.0

### Patch Changes

- @basaltkit/core@0.14.0

## 0.13.0

### Patch Changes

- @basaltkit/core@0.13.0

## 0.12.0

### Patch Changes

- @basaltkit/core@0.12.0

## 0.11.0

### Patch Changes

- @basaltkit/core@0.11.0

## 0.10.0

### Patch Changes

- @basaltkit/core@0.10.0

## 0.9.0

### Patch Changes

- @basaltkit/core@0.9.0

## 0.8.1

### Patch Changes

- @basaltkit/core@0.8.1

## 0.8.0

### Patch Changes

- @basaltkit/core@0.8.0

## 0.7.0

### Patch Changes

- @basaltkit/core@0.7.0

## 0.6.0

### Patch Changes

- @basaltkit/core@0.6.0

## 0.5.1

### Patch Changes

- @basaltkit/core@0.5.1

## 0.5.0

### Patch Changes

- @basaltkit/core@0.5.0

## 0.4.0

### Patch Changes

- @basaltkit/core@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [8a0ccbc]
- Updated dependencies [7b92e25]
  - @basaltkit/core@0.3.0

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

### Patch Changes

- Updated dependencies
  - @basaltkit/core@0.1.0
