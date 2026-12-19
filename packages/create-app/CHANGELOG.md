# create-basalt

## 1.19.1

### Patch Changes

- c70a5f9: **`doctor` reads framework versions from `pnpm-lock.yaml`.** It used to list `node_modules/.pnpm`, where an install can leave orphaned folders of versions nothing uses any more, so it reported a package "installed in 2 versions" until `pnpm prune`. With a lockfile it now counts what the lockfile resolves; without one it still reads the store.

## 1.19.0

### Minor Changes

- 38022ce: `--tenancy=schema` (BK-U07): scaffolds the canonical two-plane app of the multi-tenant pattern — one PostgreSQL schema per tenant, `prisma/schema.prisma` (central) and `prisma/tenants/schema.prisma` (tenant) with two generated clients (`#central/*`, `#tenant/*`), stores built over the plane in context, `tenantDb()` / `centralDb()`, `prismaPlugin({ schemaPerTenant, assertMigrated: { forbiddenTables } })`, host resolution with the reserved list (header resolver only under `NODE_ENV=test`), `tenantBoundTokens()`, permissions per plane, a platform route with `tenant: 'never'`, the `platform:admin`, `tenant:owner` and `tenant:migration:new` commands, a deploy config with `tenants: 'subdomain'` and tenant migrations, and the seven isolation tests in `tests/isolation.test.ts`. Implies `--prisma` and the CLI; refused with `--billing`, `--ui` or `--mcp`, and `add ui` / `add mcp` refuse on such an app. The CI scaffold job runs it end to end against PostgreSQL.

## 1.18.0

### Minor Changes

- a48ec52: `bin/basalt.ts` runs `basalt prisma:sync` without booting the app, like `make:*` and `db:status`: it only edits `prisma/schema.prisma`, but booting made it fail on a new database (`assertMigrated` refuses an unmigrated one), so a new app could not merge the framework models before its first migration. `update` patches an untouched 1.17 bin; a customised one gets the block to paste (with the same `prismaSyncCommand` options it passes). Without tenancy, the generated README no longer describes a "tenant-scoped client".

## 1.17.1

### Patch Changes

- 54da745: Composite foreign keys for tenant-scoped models (#582).
  
  - **`@basaltkit/ai`:** new `ai:doctor` rule `tenant-fk-not-composite` (warning). It reports a relation between two tenant-scoped models whose foreign key leaves `tenantId` out. With such a key, the database accepts a link to another tenant's row, and an `include` then reads that row back, because the tenancy extension does not check a foreign-key scalar written in `data`. The fix is a composite key, `(tenantId, <fk>) → (tenantId, id)`. The schema parser now reads `@relation(fields, references)`, and each column exposes it as `PrismaColumn.relation` (new exported type `PrismaRelation`). `ai:make` adds `@@unique([tenantId, id])` to a tenant-scoped model it injects fields into.
  - **`@basaltkit/generator`:** `make:resource --prisma` in `column` tenant mode adds `@@unique([tenantId, id])` to the model, which is the target a composite foreign key references.
  - **`create-basalt`:** the scaffold's `Project` model gets the same unique pair when tenancy is on.
  
  Security guide (EN+PT): new "Composite foreign keys" section.

## 1.17.0

### Minor Changes

- 6dcc3c8: `bin/basalt.ts` gains `basalt db:status`: it runs `dbStatusCommand()` without booting the app (like `make:*`), so it reports where the migrations stand even while the app refuses to start on an unmigrated database. `basalt update` patches an untouched bin (now including the 1.16 template) and prints just this block for a customised one; `doctor` lists it among the pre-boot commands. `db:status` now prints "up to date" (it printed "up to-date").

## 1.16.3

### Patch Changes

- 551b85d: `update` and the scaffold no longer blame the registry when a package's `latest` tag points at a pre-release (e.g. prisma `8.0.0-rc.29`): they say so and keep the current range, instead of "The registry did not answer for prisma".

## 1.16.2

### Patch Changes

- 4e4a33c: `basalt update` / `basalt doctor` recognise the bin/basalt.ts blocks in a file Prettier reformatted (double quotes, lines broken with trailing commas). Such a bin was reported as missing blocks it already had, and `update` asked to paste them again; it now asks only for what is really missing, and a fully up-to-date reformatted bin counts as current.

## 1.16.1

### Patch Changes

- 0a1229b: `basalt dev` no longer prints the route table by default: it booted the app a second time (database connections included, up to 10s) before every dev session for output `basalt routes` gives on demand. Pass `--routes` to get it; `--no-routes` keeps working as a no-op. create-basalt's bin template comments follow, and `basalt update` refreshes them in an untouched bin.

## 1.16.0

### Minor Changes

- db6ffcf: `basalt dev` is now a better `pnpm dev`:
  
  - **It starts while the app cannot boot.** A create-basalt `bin/basalt.ts` sends `dev` to the new `runDev()` before importing the app. It boots the app only for the route table; when that fails (a variable missing, the database down, code mid-edit) it prints the reason and starts the watcher anyway, which restarts the server on every save. A boot that hangs gives up after 10 s.
  - **One app per session.** The boot that reads the route table is shut down before the server starts (it kept a second database pool and every connection open for the whole session).
  - **It runs `src/dev.ts` first** when present, which is what `pnpm dev` runs (`.env` and `NODE_ENV=development` before the server). Before, it ran `src/server.ts`.
  
  `create-basalt update` patches an untouched `bin/basalt.ts` with the new `dev` block (or prints it to paste into a customised one).

## 1.15.0

### Minor Changes

- 22daaca: **deploy:** the `pm2()` runtime gives the app its `env.file`. Before, the process got only `NODE_ENV`, `PORT` and `HOST`: `validate` read the file and passed, then a scaffolded app (`start: node dist/src/server.js`) booted without its secrets — `EnvValidationError`, failed health check. The process now gets the file's path (`BASALT_ENV_FILE`) and a preload in `NODE_OPTIONS` that loads it only in the processes pm2 manages (`pm_id`), so neither the pm2 daemon nor `pm2 save`'s dump ever holds a value. Exported variables still win, a custom or absolute `env.file` is honoured, `NODE_OPTIONS` set in the file is passed on, an unreadable file stops the app with one line. `pm2({ loadEnv: false })` keeps the old minimal environment (preflight warns when the start script then shows no loader). A CI job checks it against real pm2 (start, restart --update-env, kill + resurrect).
  
  **create-basalt:** `start` is now `node --env-file-if-exists=.env --enable-source-maps dist/src/server.js` (with `engines.node >=22.9.0`), and the generated `.env`/`.env.example` no longer set `NODE_ENV=development` — `pnpm dev` and `pnpm basalt` set it themselves, so `pnpm start` loads `.env` and still runs as production (fail-closed secrets). `update` offers the new `start` to an app whose `start` is the exact previous one, swaps the 1.11–1.14 `.env.example` header, and prints a manual step when `.env` still sets `NODE_ENV=development`; `doctor` notes both.

## 1.14.2

### Patch Changes

- c5f669b: `pnpm basalt make:*` no longer boots the app: like `upgrade`, the generators run before `src/app.ts` is imported, so they work while the database is down or not yet migrated (a `--prisma` app refused to generate code until `pnpm db:migrate` had run). `create-basalt update` patches an untouched `bin/basalt.ts` from an earlier release; a customised one gets the snippet. Also: with `--prisma --no-tenancy`, the comment on `prismaPlugin` in `src/app.ts` no longer claims the client is tenant-scoped.

## 1.14.1

### Patch Changes

- 5ef14ee: New apps ignore `@basaltkit/deploy`'s state and pre-migration dumps: `.gitignore` gains `/.basalt/` and `/backups/`, and the shipped `.dockerignore` (also written by `basalt publish dockerfile`) gains `.basalt` and `backups` — anchored at the root, so an app's own `backups` module is still copied into the image.

## 1.14.0

### Minor Changes

- 823c114: A new app ships `deploy.config.ts` (RFC 0007 §3): `@basaltkit/deploy` as a devDependency, PM2 behind Apache, a dedicated Postgres when the app has one, the compiled build, its own `APP_SECRET` generated on the server, typed by `src/env.ts`. `add ui` adds the frontend build to it. The domain is the one value to change.

## 1.13.0

### Minor Changes

- 2400720: BK-083: `--prisma` scaffolds now emit the `@basaltkit/auth-prisma` 3.0 `AuthApiKey` model: `serviceId`, `previousHash`, `previousHashExpiresAt`, `rotatedAt`, `allowedIps`, `meta` and an index on `serviceId`. That is what API key rotation with grace, service keys and per-key IP allowlists need. A new app depends on `@basaltkit/auth-prisma ^3`; the range comes from the workspace version at build time. The existing parity test keeps the template model identical to the package's reference schema.
- 31b82c3: `update` adds a required `@basaltkit/*` peer the app's `package.json` does not list. On an app scaffolded by create-basalt 1.12 or earlier, moving `@basaltkit/testing` to 3 left `@basaltkit/mailer` out of the manifest: the app only worked because pnpm and npm install peers on their own, and failed under yarn PnP, `auto-install-peers=false` or `--legacy-peer-deps`. The plan now adds such a peer at its latest version (in `dependencies` when a runtime dependency needs it, else `devDependencies`) and lists it under "Required peers the app did not list (added)"; when the registry, the release-age window or the peer's range rules that out, it warns with the `add` command instead. Optional peers (`peerDependenciesMeta`) are never added. `UpdatePlan` gains `addedPeers`, and `LatestInfo` gains `optionalPeers`.

### Patch Changes

- 9df6cd7: A new app's `@basaltkit/*` ranges are floored at the exact published version (`^3.0.2`), not at the start of its minor line (`^3.0.0`). A patch can carry the dependency ranges that make a package work with the rest of the scaffold — a dependent patch after a sibling's major — and a `.0` floor let a fresh install resolve the older patch of the same line.
- 0cc9549: A new app lists `@basaltkit/mailer` in `devDependencies` next to `@basaltkit/testing`, whose 3.0 takes it as a peer (`fakeMailer()` binds the app's own `MAILER` token). A new test checks every flag combination: each required `@basaltkit/*` peer of a scaffolded package is in the app's manifest, so a package manager that does not install peers on its own still gets a loadable app.

## 1.12.0

### Minor Changes

- f9c5886: A tested production path for scaffolded apps (BK-026). New apps get `tsconfig.build.json`, a `build` script (`tsc -p tsconfig.build.json`), `start` running `node --enable-source-maps dist/src/server.js` (the old tsx start stays as `start:dev`) and a multi-stage `Dockerfile` (build with the dev toolchain, prune devDependencies, run on `node:22-slim` as `USER node` with a `HEALTHCHECK`). With `--prisma` the client is generated into `./generated/prisma` (outside `src/`) and imported through a package.json `imports` alias (`#db/client.js`), `@prisma/client-runtime-utils` is a direct dependency (the generated runtime requires it by name; pnpm otherwise hides it from plain `node`), and `pnpm-workspace.yaml` approves the `prisma` / `@prisma/engines` build scripts so a pnpm 11 install no longer fails with `ERR_PNPM_IGNORED_BUILDS`. `create-basalt update` offers the missing pieces to older apps (never rewriting an existing `start` script — the change is printed), and `create-basalt doctor` statically flags a tsx `start`, a missing `build`, a stale `dist/`, a client generated under `src/` and a missing `@prisma/client-runtime-utils`.
  
  `@basaltkit/cli`: `basalt publish dockerfile` / `ci` now work for a scaffolded app. The Dockerfile used to install `--prod` with no build stage and run `dist/main.js`, which no Basalt app produces; it is now the same multi-stage file create-basalt ships (one source, exported as `DOCKERFILE` with `DOCKERIGNORE`, `CI_WORKFLOW`, `EDITORCONFIG` and `PRODUCTION_ENTRY`). The CI stub also typechecks and pins pnpm 11 for `pnpm/action-setup`.

### Patch Changes

- 5855174: Scaffolded `bin/basalt.ts` explains a database that refuses the app's role (permission denied) or needs a baseline (P3005) with the fix from `@basaltkit/prisma`'s diagnosis, instead of reporting it as unreachable or unmigrated; `src/server.ts` prints that fix above the stack trace when the boot fails (BK-041).
- 19fb4c6: BK-076: the scaffolded Prisma schema's `AuthSession` model carries the new nullable `lastSeenAt` column, matching `@basaltkit/auth-prisma`'s reference schema.
- 20f0dea: Durable custom-domain stores, and tenant saves that no longer erase them (BK-042).
  
  - `@basaltkit/tenancy-prisma`: new `PrismaDomainStore` / `prismaDomainStore(client)`, and `@basaltkit/tenancy-sqlite`: new `SqliteDomainStore` / `sqliteDomainStore(db)` — durable `DomainStore`s for `CustomDomains` on the existing `tenant_domains` table. `add()` translates the driver's unique violation into `DomainTakenError` (409); `replace()` is one conditional update, so of two concurrent take-overs exactly one wins.
  - `save()`/`create()` of both tenant sources now diff the domain set instead of deleting and re-inserting it, and never delete a row that carries a verification token. `tenancy.provision()` (re-runnable by design) and every status change used to wipe a verified custom domain and its proof.
  - `findByDomain()` of both sources is fail-closed for claims: a claimed but unverified domain (`victim.com` registered by another tenant) never resolves a request.
  - `@basaltkit/tenancy`: new test-only subpath `@basaltkit/tenancy/testing` with `domainStoreContract(makeStore)`, framework-neutral cases (`node:assert`) every `DomainStore` should pass.
  - `create-basalt`: the scaffolded `TenantDomain` model carries the new columns.
  
  **Migration (additive).** The bundled `TenantDomain` model gains `verificationToken String?`, `verified Boolean @default(true)`, `createdAt DateTime @default(now())` and `verifiedAt DateTime?`. `basalt prisma:sync` only adds missing models — it does not add columns to a `TenantDomain` model your schema already has — so add the four fields to that model by hand (copy them from `@basaltkit/tenancy-prisma/prisma/schema.prisma`), then run `prisma migrate dev`; existing rows become mirror rows and keep resolving. A new app (or one without the model yet) gets them from `prisma:sync`. Until then, an app whose Prisma client is still generated from the old model keeps working — `PrismaTenantSource` never names the new columns in a query; once the client is regenerated from the new model, migrate before deploying it. The SQLite source adds them on open.
  
  `PrismaTenancyDelegates.tenantDomain` now also requires `findMany` (a generated `PrismaClient` has it; a hand-written client must add it).
- 525f6e5: `--prisma` scaffolds: `pnpm db:seed` now runs `prisma db seed` instead of `tsx prisma/seed.ts`. The old script did not load `.env`, so on a fresh app it died in `src/env.ts` (`<PREFIX>_DATABASE_URL` / `<PREFIX>_APP_SECRET` missing); through Prisma, `prisma.config.ts` loads `.env` and runs the `migrations.seed` command it already declares. The generated README and the docs no longer claim that `pnpm db:migrate` seeds the `demo` tenant — Prisma 7's `migrate dev` does not run the seed — and list `pnpm db:seed` as its own step. The "Next steps" printed after scaffolding no longer claim `db:migrate` seeds the demo tenant either; they list `db:seed`. Found by the new real-PostgreSQL e2e of the scaffold (CI job `scaffold-postgres`).
  
  **Upgrade — apps scaffolded with `--prisma` by create-basalt 1.8.0–1.11.0** have `"db:seed": "tsx prisma/seed.ts"`: `pnpm db:seed` fails with `ENV_INVALID` unless the variables are exported, and `pnpm db:migrate` never created the `demo` tenant. Change the script to `"db:seed": "prisma db seed"` and run it after `db:migrate`. Nothing rewrites it automatically: `create-basalt doctor` now reports the old script (a static warning with the exact replacement line, plus the `migrations.seed` line when `prisma.config.ts` lacks it), and `create-basalt update` prints the same replacement as a manual step without touching `package.json`.
  
  The real-PostgreSQL e2e now drives the database through the app's own `db:*` scripts and also covers the development flow: `db:migrate --name init` on a database that does not exist yet (Prisma creates it, writes the first migration and applies it), `db:migrate` with nothing to do, a schema change applied with `db:migrate --name <change>`, then `db:generate` and `db:seed` (Prisma 7's `migrate dev` does neither). The generated README and the installation guide say so. **Not verified automatically:** `db:migrate` without `--name` on a schema change (Prisma prompts for the name and blocks even with stdin closed) and `migrate dev`'s reset prompts for destructive changes or a drifted database — both need a terminal.

## 1.11.0

### Minor Changes

- e5510b3: The `basalt` CLI is now scaffolded by default.
  
  Every new app gets `bin/basalt.ts`, the `pnpm basalt` script and the `make:*` generators (`@basaltkit/generator` as a devDependency) — on the command line and in every wizard preset (SaaS, API, Full stack and Minimal; pre-selected in Custom). Pass `--no-cli` to skip it; `--cli` is still accepted. Apps created with `--no-cli` still get `pnpm basalt update|add|doctor|info` through `create-basalt --project`, and `create-basalt add cli` adds the full CLI later.
- 518976d: Development entrypoints load `.env`; `upgrade` and env errors no longer need a booting app.
  
  - `src/dev.ts` (`pnpm dev`) and `bin/basalt.ts` (`pnpm basalt`) load the project's `.env` when it exists, with `node --env-file` semantics (`process.loadEnvFile`: a variable already exported in the shell wins). `pnpm start` / `src/server.ts` still loads nothing — production configuration comes from the real environment. Until now nothing loaded `.env`, so a fresh `--prisma` app failed `pnpm basalt …` / `pnpm dev` with `EnvValidationError` although `.env` held the URL.
  - New apps get a ready-to-use, git-ignored `.env` (mode 0600, not in the manifest): the values of `.env.example` plus, with auth, a generated `APP_SECRET`. The `.env.example` header now says dev/CLI load it and `start` does not.
  - `bin/basalt.ts` runs `upgrade` (the `@basaltkit/cli` codemods) before importing the app, and turns a boot-time `EnvValidationError` into the list of variables, where they were read from and the fix (exit 1, no stack trace; `BASALT_DEBUG=1` / `--debug` keeps it).
  - `create-basalt update` patches an unmodified `bin/basalt.ts` (1.9 and 1.10 templates included), `src/dev.ts` (1.9/1.10) and the old `.env.example` header; customised files get the exact snippet.
  - `doctor` reports every variable `src/env.ts` requires (no default) that is set neither in the environment nor in `.env` as an error with the fix (previously `DATABASE_URL` was only a warning), warns when `.env` is missing next to `.env.example`, and flags an outdated `src/dev.ts`.
  - `bin/basalt.ts` also explains database boot failures: PostgreSQL not answering (`ECONNREFUSED`, Prisma `P1001`, an `assertMigrated` that could not query) and an unmigrated database (`PRISMA_NOT_MIGRATED`) — what failed, the database in use as `protocol://host:port/name` plus the variable it came from (credentials never printed) and the fix (start PostgreSQL, check the URL, `pnpm db:migrate`). Unknown errors are rethrown unchanged.

## 1.10.0

### Minor Changes

- 71d5c7e: Project commands for existing apps: `create-basalt update | add | doctor | info` (in a scaffolded app: `pnpm basalt <command>`).
  
  - **`update`** moves an app (root and `web/package.json`) to the latest published versions with the scaffold's own registry policy: `@basaltkit/*` and `create-basalt` to `latest` across majors (each framework major links its CHANGELOG and the upgrade notes), third-party packages within the app's current major unless `--major`, versions inside the release-age window left for later (the project's `minimumReleaseAge` is honored). Prints a current → target table with patch/minor/MAJOR markers, warns about peer ranges the result would not meet, edits package.json in place (order, indentation and `^`/`~`/exact style kept), installs with the detected package manager, runs the installed `@basaltkit/cli` codemods and suggests typecheck + test. Flags: `--dry`, `-y/--yes`, `--major`, `--only=@basaltkit`, `--no-install`, `--no-tooling`, `--pm=`, `--cwd=`. `--offline` is refused with a clear message.
  - **`add ui | cli | mcp`** adds a feature to an existing app — `add ui` produces the same `web/` as `--ui`. Existing files are never overwritten (`--force` to do so), package.json / pnpm-workspace.yaml / .gitignore / README are merged, and `src/app.ts` / `src/routes.ts` are regenerated only when untouched, patched at unambiguous template anchors (Fastify, Express or Hono adapter), or left alone with exact manual steps. `--dry` shows the plan.
  - **`doctor`** (read-only; exit 1 on errors only): Node vs engines, package manager and lockfiles, installed vs declared versions, duplicated `@basaltkit` versions and unmet peers, packages behind latest, auth secret length / placeholder and `DATABASE_URL` (env or `.env`), Prisma client and migrations, `.mcp.json`, dev tooling declared as a runtime dependency. **`info`** prints a versions summary for bug reports.
  - New scaffolds write **`.basalt/project.json`** (create-basalt version, options, a hash per generated file) so `add`/`update` can tell untouched template files from edited ones; list `create-basalt` as a devDependency (excluded from `minimumReleaseAge`); always get a `basalt` script (`create-basalt --project` without `--cli`); and with `--ui` a `dev:web` script. `bin/basalt.ts` now forwards the project commands to create-basalt before importing the app (dev tools are imported dynamically), and `update` patches an unmodified `bin/basalt.ts` from an earlier release (a customised one gets the snippet instead).
  - `update`, `add`, `doctor` and `info` are reserved as the first argument; create a project with one of those names with `--name=<name>`. Colored output honors `NO_COLOR` / `--no-color`, and every command has `--help`.

## 1.9.0

### Minor Changes

- b69ea05: Framework audit — the open auth items (FA-058 account linking, FA-059 clone detection, FA-070/D9 legacy emails, FA-H16/BK-027 secret box).
  
  - **OAuth/OIDC logins are bound to the provider subject (FA-058).** A login used to be matched by email alone and the provider's `sub` was ignored. `Auth` now keeps account links (provider + subject → user) in a new `AccountLinkStore` (`authPlugin({ accountLinks })`; `MemoryAccountLinkStore` by default, `PrismaAccountLinkStore` / `SqliteAccountLinkStore` for production, both in `prismaAuthStores()` / `sqliteAuthStores()` as `accountLinks`). `socialLogin(email, { identity: { provider, subject } })` — which `OAuth.callback` now always passes — looks the link up first: a linked provider account reaches its account even after the email changes at the IdP. Without a link the first login matches by email under the existing rules (an existing account only through a provider-verified email, after `allowedEmailDomains`) and records the link (`auth:account_linked`). A **different** subject of the same provider asserting the email of an account already linked to that provider is refused with the new `AccountLinkConflictError` (`409 AUTH_ACCOUNT_LINK_CONFLICT`) unless `oauthPlugin({ subjectConflict: 'link' })`. Adopting a never-verified account also drops the account links its first registrant made.
  - **WebAuthn clone detection is atomic (FA-059).** `PasskeyStore` gains `compareAndSetCounter(id, expected, next, lastUsedAt): Promise<boolean>`, and `finishAuthentication` writes the counter only through it: two concurrent assertions presenting the same counter (a cloned authenticator racing the genuine one) can no longer both pass — the loser gets `PASSKEY_CLONED`. `MemoryPasskeyStore`, the new `PrismaPasskeyStore` and `SqlitePasskeyStore` implement it as a conditional update. `updateCounter` is deprecated and optional; a store without `compareAndSetCounter` is refused when `WebAuthnService` is built (`PasskeyStoreOutdatedError`, `PASSKEY_STORE_OUTDATED`).
  - **Legacy mixed-case emails (FA-070/D9).** `PrismaUserSource.findByEmail` matches case-insensitively on PostgreSQL and **refuses ambiguity**: two rows differing only in letter case throw the new `AccountEmailAmbiguousError` (`AUTH_EMAIL_AMBIGUOUS`, not exposed) instead of the canonical row winning; `create` refuses a case variant of an existing row (`EmailTakenError`, also for a `P2002` from a concurrent insert). `SqliteUserSource.findByEmail` refuses the same ambiguity instead of returning the oldest row. Both packages export `normalizeAuthUserEmails()` — lowercases lone mixed-case rows and reports the twins (`{ normalized, conflicts }`, `dryRun`); the SQLite one then builds the `NOCASE` unique index. On MySQL the insensitive probe is attempted once, then the exact (collation-insensitive) lookup is used.
  - **TOTP secret box (FA-H16 / BK-027).** Secrets are sealed as `bka2.<keyId>.<iv>.<tag>.<ct>`: AES-256-GCM with HKDF-SHA256 keys (was a bare SHA-256 of the key), a key id, and the user id bound as associated data (a ciphertext copied into another user's row does not open). `authPlugin({ mfaEncryption: { keys: [{ id, key }, …] } })` is a key ring — the first key seals, the others stay readable — and `auth.reencryptMfaSecret(userId)` re-seals a row under the active key. A stored value that is not an envelope is **refused** (`SecretUnreadableError`, `AUTH_SECRET_UNREADABLE`): a database write can no longer downgrade an encrypted TOTP secret to a plaintext one the writer knows. `SecretBox` is exported.
  - **auth-prisma schema:** new models `AuthAccountLink` (`auth_account_links`) and `AuthPasskey` (`auth_passkeys`), MySQL-safe (hashed primary keys, `BigInt` counter, JSON-text transports). The delegates are optional in `PrismaAuthClient`; a client without them throws `AuthModelMissingError` (`AUTH_PRISMA_MODEL_MISSING`) at first use of those stores. `authUser.findFirst` is no longer used. auth-sqlite's `migrate()` creates `auth_account_links` and `auth_passkeys` on existing databases.
  - **create-basalt:** the `--prisma` scaffold's schema includes the two new auth models.
  
  **Why major, and how to migrate:**
  
  - **MFA encryption.** Keys must be at least 32 bytes (`AUTH_SECRET_BOX_KEY_INVALID` otherwise), and rows written before (`v1:` envelopes, or plaintext) are refused. Upgrade with a temporary opt-in, re-encrypt, then remove it:
    ```ts
    authPlugin({ …, mfaEncryption: { keys: [{ id: '2026-09', key: NEW_KEY_32_BYTES }], legacy: { v1Keys: [OLD_MFA_ENCRYPTION_KEY], plaintext: true } } })
    for (const userId of usersWithMfa) await auth.reencryptMfaSecret(userId)
    // then drop `legacy`
    ```
    Setting both `mfaEncryption` and `mfaEncryptionKey` throws. Apps without MFA encryption are unaffected.
  - **Custom `PasskeyStore`s** must implement `compareAndSetCounter` (one `UPDATE … WHERE id = ? AND counter = ?` returning whether a row changed).
  - **OAuth:** configure a durable `accountLinks` store (`s.accountLinks`). Existing users are linked on their next login by verified email, as before; from then on a second IdP account claiming the same email gets `409 AUTH_ACCOUNT_LINK_CONFLICT`. Custom `Auth.socialLogin` callers should pass `identity: { provider, subject }`.
  - **auth-prisma:** add the `AuthAccountLink` and `AuthPasskey` models (copy from `@basaltkit/auth-prisma/schema.prisma` or `basalt prisma:sync`), then `prisma migrate dev --name auth_account_links_passkeys` — in every tenant schema with schema-per-tenant; on MySQL copy them from `@basaltkit/auth-prisma/schema.mysql.prisma` instead (`subject`, `credentialId` and `publicKey` are `@db.Text` there). Run `normalizeAuthUserEmails(prisma, { dryRun: true })`, then without `dryRun`, and merge any reported `conflicts` — until then those emails throw `AUTH_EMAIL_AMBIGUOUS`. Hand-written `PrismaAuthClient` stubs: `authUser.findMany` must honour `where.email` (`equals`/`mode`), `orderBy` and `take`.
  - **auth-sqlite:** run `normalizeAuthUserEmails(db)` on a legacy database with case-variant duplicates and merge the reported `conflicts`.

## 1.8.0

### Minor Changes

- 6d446ef: Add `--prisma` (alias `--db`): scaffold a PostgreSQL-backed app instead of a memory-only one.
  
  Until now every generated app booted on in-memory sources, so `prismaPlugin({ assertMigrated: true })` — the boot-time check that catches an app pointed at an unmigrated or simply *wrong* database — had nothing to guard. `--prisma` generates the database-backed shape:
  
  - `prisma/schema.prisma` composed from the reference models of every `@basaltkit/*-prisma` package the project uses (the same blocks `basalt prisma:sync` merges) plus an app-owned `Project` model, and `prisma.config.ts` carrying the connection URL (Prisma 7).
  - `src/db.ts` with the unscoped `prisma` client for the framework stores and, with tenancy, `db = prisma.$extends(tenancyExtension())`.
  - `src/app.ts` wiring `prismaPlugin({ client: db, assertMigrated: true })`, `prismaTenantSource`, `prismaAuthStores`, `prismaTeamsStores` and `prismaSubscriptionsStores` in place of the memory ones, plus a `prisma/seed.ts` for the `demo` tenant.
  - `<APP>_DATABASE_URL` as a required variable (same prefixed-first precedence in `src/env.ts` and `prisma.config.ts`), `.env.example` updated, and `db:generate` / `db:migrate` / `db:deploy` / `db:seed` scripts — migrations only, because `prisma db push` writes no `_prisma_migrations` table for `assertMigrated` to find.
  
  Without the flag the scaffold is unchanged: no database, no Prisma dependency, the same memory sources as before.

## 1.7.0

### Minor Changes

- 7363b76: App-specific env prefixes (BK-018, the half PR #368 left open).
  
  `node --env-file=.env` never overrides a variable already exported in the shell, so an app reading generic names (`DATABASE_URL`, `PORT`) silently boots against another project's database and only fails on the first request. #368 documented the trap; this closes it.
  
  - `@basaltkit/env`: `defineEnv(shape, { prefix })` reads every variable as `<PREFIX>_<NAME>` first — `prefix: 'MY_SAAS'` makes `DATABASE_URL` come from `MY_SAAS_DATABASE_URL`, falling back to the bare `DATABASE_URL`. The fallback is explicit and configurable: `prefix: { value: 'MY_SAAS', fallback: false }` requires the prefixed names and ignores the bare ones. The shape's keys never change (`env.PORT`), the prefixed name wins whenever it is *set* (an empty value counts as set, as in `process.env`), and `NODE_ENV` is never prefixed — it is a Node-wide convention read by the whole toolchain and by `secret()`.
  - Error reports name the key the app actually looked for: `MY_SAAS_DATABASE_URL (or DATABASE_URL): Required` when neither name is set, `MY_SAAS_PORT: …` (or `PORT: …`) for an invalid value, depending on where it came from. With `fallback: false` only the prefixed name is named.
  - New `EnvPrefixError` (`ENV_PREFIX_INVALID`): a prefix must itself be a valid variable name — uppercase letters, digits and single inner underscores, starting with a letter and not ending in `_`. `my-saas` or `1APP` fails at boot instead of looking up a variable nobody can set.
  - Without `prefix`, `defineEnv` is byte-for-byte the old behaviour: the source object is parsed as-is, reports use the shape keys, and an unset `NODE_ENV` still counts as production for `secret()`.
  - `create-basalt`: a scaffolded app now wires this. `src/env.ts` passes `prefix: '<PROJECT_NAME>'` (`my-saas` → `MY_SAAS`), and `.env.example` plus the generated README use the prefixed names (`MY_SAAS_PORT`, `MY_SAAS_HOST`, `MY_SAAS_LOG_LEVEL`, `MY_SAAS_APP_SECRET`, and `MY_SAAS_DATABASE_URL` for when a database is added). `NODE_ENV` stays unprefixed. The documented bare-name fallback means an existing deployment exporting the generic names keeps booting.

## 1.6.0

### Minor Changes

- b0cc59f: pnpm 11 robustness and env-precedence guidance for scaffolded apps (BK-002, BK-018).
  
  - Release-age aware version resolution: a third-party `latest` that is not provably older than pnpm's `minimumReleaseAge` window (default 1440 min, pnpm 11's default; follows `pnpm_config_minimum_release_age` / `npm_config_minimum_release_age`) keeps the bundled range instead of `^<latest>`, so the first `pnpm install` is never blocked by a just-published version. The age comes from one cheap `HEAD <registry>/<name>` per third-party package (`last-modified`, measured against the registry's `Date`); `@basaltkit/*` is never probed. New `ResolveLatestOptions.minimumReleaseAge` (`0` disables) and `now`, new `VersionResolution.tooFresh`, and exported `minimumReleaseAgeMinutes()` / `DEFAULT_MINIMUM_RELEASE_AGE_MINUTES` / `FreshVersion`.
  - The generated `pnpm-workspace.yaml` documents that `minimumReleaseAgeExclude` is first-match-wins by package name (per-version exclusions of one package must be a single `'name@a || b'` union entry) and offers `verifyDepsBeforeRun: warn` as a commented, conscious opt-in.
  - The generated README explains that with pnpm 11 `pnpm basalt …` may run `pnpm install` first and how to call the CLI directly (`node_modules/.bin/tsx bin/basalt.ts`).
  - The generated `.env.example` and README warn that `--env-file` never overrides variables already exported in the shell and suggest an app-specific prefix derived from the project name (e.g. `MY_SAAS_DATABASE_URL`).

## 1.5.0

### Minor Changes

- 34c3641: New projects now get the latest published version of every dependency. Before writing files, the CLI asks the npm registry (`npm_config_registry`, else `registry.npmjs.org`) for each package's `latest` and writes `^<latest>` into the root and `web/` package.json. `@basaltkit/*` packages always take the latest release; third-party packages take it only on the major the templates are written for (a newer major keeps the bundled range and prints a notice). If the registry is unreachable or slow, the ranges bundled at build time are used with a single warning, and the scaffold never fails because of the registry. `--offline` skips the lookup. Programmatically, `createProject({ resolveLatest: true, registry: { fetch, registry } })` opts in; the default still touches no network.
  
  The templates move to current majors: TypeScript 7, Vitest 5, `@types/node` 26, React 19, Vite 8 with `@vitejs/plugin-react` 6, and Tailwind CSS 4. The UI now loads Tailwind through `@tailwindcss/vite`, keeps its config in `web/src/index.css` (`@import 'tailwindcss'`, `@source` for `@basaltkit/admin-shadcn`, `@theme inline` for the shadcn tokens, a class-based `dark` variant), and no longer emits `tailwind.config.js`, `postcss.config.js`, `postcss` or `autoprefixer`. `web/tsconfig.json` adds `vite/client` types, so `import './index.css'` typechecks under TypeScript 6+, and `web/` gets a `typecheck` script.
- fb85c40: Security (scaffold & dev tooling hardening):
  
  - `create-basalt`: with tenancy + auth (the default), new apps now depend on `@basaltkit/teams` and register `teamsPlugin()` + `tenantMembershipPlugin()`, so an authenticated user can no longer act on a tenant they do not belong to by changing `x-tenant-id`/`Host` (a dev-only seed adds registrants to the `demo` tenant). The `securityPlugin` global per-IP rate limit is now enabled, not commented out. `pnpm dev` runs a new `src/dev.ts` that opts into `NODE_ENV=development`; `pnpm start` does not, and the app's `NODE_ENV` now defaults to `production`. `@basaltkit/*` dependency ranges are generated from each package's current release line instead of a frozen `^1.0.0`. A `.dockerignore` is scaffolded.
  - `@basaltkit/env`: `secret()` applies `devDefault`, and accepts placeholder-looking values, only when `NODE_ENV` is explicitly `development` or `test`. An unset `NODE_ENV` (or any other value) now counts as production, so a deploy that forgets `NODE_ENV` can no longer boot on the public dev default. Set `NODE_ENV=development` locally (the scaffold's `pnpm dev` does this).
  - `@basaltkit/ai`: the `missing-tenant-membership` doctor rule now fires for tenancy + auth even when `@basaltkit/teams` is not installed (recommending installing it). Plans are validated before code generation: field and relation names must be plain identifiers, entity and audit-event names are restricted, and enum values are emitted as escaped string literals, so a crafted plan cannot inject code into generated sources (`assertSafePlan` / `UnsafePlanError`).
  - `@basaltkit/ai-mcp`: `basalt_make` validates the client-supplied plan against `ArchitecturePlanSchema` instead of casting it, and rejects invalid plans.
  - `@basaltkit/cli`: `basalt publish dockerfile` also writes a `.dockerignore`, so `COPY . .` can no longer bake `.env` or private keys into image layers.

## 1.4.2

### Patch Changes

- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.

## 1.4.1

### Patch Changes

- 8a3e92a: Scaffolded apps now pass `pnpm typecheck` out of the box.
  
  The templates emitted `LOG_LEVEL: z.string()` in `env.ts` and `logLevel?: string` in `BuildAppOptions` — both feeding `loggerPlugin({ level })`, which takes the `LogLevel` union — so a pristine scaffold's own `typecheck` script failed with TS2322. The templates now emit `z.enum(LOG_LEVELS)` and `logLevel?: LogLevel`. A new CI net scaffolds two app variants (default, and billing+cli+mcp) and compiles them with the real workspace packages, so template ↔ package type drift fails in this repo's CI instead of in a user's first typecheck.

## 1.4.0

### Minor Changes

- edb7eef: Interactive scaffolds now install dependencies and initialize git by default.
  
  `npm create basalt my-app` in a terminal ends in a runnable app: dependencies are installed (with the detected package manager) and a git repository is initialized, so the "Next steps" shrink to `cd` + `run dev`. The wizard's install/git prompts default to yes.
  
  CI and non-TTY runs are never surprised: with no explicit flag, install/git are skipped there with a clear message (`--install` / `--git` force them). New `--no-install` / `--no-git` flags opt out anywhere; explicit flags always win over the environment. New export: `resolveRunDefaults` (the pure policy, unit-tested).

## 1.3.0

### Minor Changes

- 552cbe8: AI MCP bridge — M4 (prompts + polish), RFC 0001 §E. The dev-only bridge is now feature-complete per the RFC.
  
  - **`@basaltkit/ai-mcp`** (debuts at 0.1.0) gains:
    - **Workflow prompts** (`prompts/list` + `prompts/get`): `plan-feature`, `scaffold-resource`, `harden-tenancy`, `add-rbac`. Each encodes the safe loop (analyze → plan → make **preview** → review → make apply), references the real tools/resources by name, and substitutes its arguments. The `prompts` capability is advertised.
    - **Optional HTTP transport** — an opt-in `--http[=port]` flag on the `basalt-ai-mcp` bin (and `createAiMcpHttpServer`), for remote/CI. stdio stays the default local-dev transport.
    - A **dev-only CI guard** test (RFC §D.4) asserting no workspace package lists `@basaltkit/ai` or `@basaltkit/ai-mcp` as a runtime/peer dependency.
  - **`@basaltkit/mcp-core`** adds a minimal, dependency-free **`serveHttp`** transport (pure `node:http`, no `@basaltkit/http`) — request/response JSON-RPC over `POST /mcp`. Shared by the runtime and dev servers without dragging the framework runtime into either graph.
  - **`create-basalt`** makes a `--mcp` app MCP-dev-ready: `@basaltkit/ai-mcp` is added as a **devDependency** (never a runtime dependency), a project-root `.mcp.json` registers the `basalt-ai-mcp` bridge for Claude Code/Desktop (`--cwd=.`), and the README documents the AI dev tools.

## 1.2.1

### Patch Changes

- 99b0e47: Make `basalt dev` worth using over a bare `tsx watch`.

  - **Route table on boot** — `basalt dev` now prints the app's registered HTTP routes (method, url, and an auth/rate-limit/tags flags column) before starting the server. The app is already booted by the CLI runner, so this is adapter-agnostic (reads the `http:routes` metadata). New pure `devRouteRows(routes)` (exported, tested).
  - **`--worker`** — also starts a watched `queue:work` process alongside the server, so jobs process in dev without a second terminal (the real producer/worker topology; each restarts independently). `--queue=<name>` scopes it.
  - **`--no-routes`** skips the table. Server watching still delegates to `tsx watch` / `node --watch`.

  create-basalt: the generated `bin/basalt.ts` help now mentions `basalt dev`.

## 1.2.0

### Minor Changes

- de28084: Add a rich interactive wizard.

  Running `create-basalt` with no name in a terminal now launches a guided, dependency-free wizard: an intro banner, a **starting-point preset** (SaaS starter / API only / Full stack / Minimal / Custom), an arrow-key **feature multiselect** on the custom path, a package-manager select (with the Web-UI-forces-pnpm rule), and a **summary + confirm** step before scaffolding. Passing a name, `--yes`, or piping input (CI) keeps the flag-driven path unchanged.

  Exposes the testable core: `runWizard(prompter, options)`, `validateProjectName`, `PRESETS`/`FEATURES`, and the `Prompter` abstraction with `ttyPrompter()` (raw-mode arrow keys) and `scriptedPrompter()` (tests).

## 1.1.1

### Minor Changes

- Scaffold ships `securityPlugin()` by default (secure headers) and a fail-closed `APP_SECRET` via `secret({ minLength: 32 })` (no committed default).

## 1.1.0

### Minor Changes

- Scaffolded apps now keep the code-generation layer **dev-only**. `--cli` projects register `make:*`/`prisma:sync` from `bin/basalt.ts` (which passes them via a new `buildApp({ commands })` option) instead of from `app.ts`, so the runtime server never imports `@basaltkit/generator` — it moves to devDependencies. A generated SaaS runs completely without the codegen/AI layer, while the `basalt` CLI keeps every command. (Add `@basaltkit/ai` in bin/basalt.ts for `ai:*`.)

## 1.0.1

### Patch Changes

- Register `basalt prisma:sync` in `--cli` apps out of the box. The generated CLI now
  adds `@basaltkit/prisma` and wires `prismaSyncCommand()` into `commandsPlugin`, so a
  fresh project can run `pnpm basalt prisma:sync --push` to merge every installed
  `@basaltkit/*-prisma` model into its `prisma/schema.prisma` — no hand-copying.
- Generated `pnpm-workspace.yaml` now excludes the `@basaltkit/*` scope from pnpm's
  `minimumReleaseAge` policy, so `pnpm up` is never blocked on a fresh Basalt release.

## 1.0.0

### Major Changes

- Generate 1.0 apps and ship ready-made auth flows. The @basaltkit/\* dependency
  range is now `^1.0.0` (was `^0.4.0`/`^0.1.0`, which pinned very old packages).
  With `--auth`, the backend wires `mfaRoutes()` alongside `authRoutes()`, and the
  `--ui` frontend now ships the full standard flows out of the box: sign in with a
  TOTP challenge, register, forgot-password, reset-password (via the emailed
  `?token` link), and a dashboard that manages two-factor (enroll → secret/otpauth
  → activate → recovery codes → disable).

## 0.5.2

### Patch Changes

- 4926a63: Exit cleanly on Ctrl+C during the interactive prompts. Previously aborting a
  prompt dumped a raw Node `AbortError` stack trace; now it prints "Cancelled."
  and exits with code 130.

## 0.5.0

### Minor Changes

- Generated apps now pin `@basaltkit/generator` at `^0.2.0` so they pick up the `make:resource` auto-wiring (in semver 0.x, `^0.1.0` locks the minor). Added a per-package version override map (`versionOf`) for @basalt deps that cross a minor.

## 0.4.0

### Minor Changes

- New `--cli` flag scaffolds the `basalt` CLI entrypoint (`bin/basalt.ts`) and wires `@basaltkit/cli` + `@basaltkit/generator`, so a freshly-created app can run code generators and built-in commands out of the box: `pnpm basalt make:resource Project` (full schema→repository→service→plugin→routes→test vertical), individual `make:*` generators, plus `basalt routes` and `basalt schedule:list`. The generated `app.ts` registers `commandsPlugin(generatorCommands())` and a `basalt` npm script is added.

## 0.3.0

### Minor Changes

- New `--ui` flag scaffolds a `web/` frontend: React + authentic shadcn/ui components (`@basaltkit/admin-shadcn`) talking to the API through the type-safe `@basaltkit/sdk`, with a Vite dev server that proxies `/api` to the backend (no CORS). With auth on it ships a login/register gate and a small dashboard; otherwise a live status page. `web` is wired as a pnpm workspace member so its dependencies resolve.

## 0.2.0

### Minor Changes

- Generated apps now include a friendly `GET /` index route that lists the API's endpoints, so a fresh app no longer answers the root path with a bare 404. The generated smoke test covers it.
- The CLI became a real create-tool: interactive prompts when run without a name in a terminal, `--install` to install dependencies, `--git` to initialize a repository with a first commit, `--pm=<pnpm|npm|yarn|bun>` plus auto-detection via `npm_config_user_agent`, and `-y/--yes` to accept defaults. Next-steps output is tailored to the detected package manager.
- New exported helper `detectPackageManager()`.

## 0.1.1

### Patch Changes

- Fix generated apps depending on @basaltkit/\* at the ^0.0.0 placeholder; now ^0.1.0 (the published range).

## 0.1.0

- Initial release.
