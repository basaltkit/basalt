# Verifying the installed API

The code and the tests are the authority. Docs, READMEs, RFCs and these
references describe *a* version; the app runs *its* version.

## 1. Which versions are installed

```bash
pnpm basalt info                 # every @basaltkit/* declared vs installed, node, pm, create-basalt
pnpm list @basaltkit/prisma --depth=0        # one package (npm ls … works too)
grep '"version"' node_modules/@basaltkit/prisma/package.json
pnpm why @basaltkit/http         # several copies? (see "duplicates" below)
npm view @basaltkit/<pkg> version          # latest published — for comparison only
npm view @basaltkit/<pkg> versions --json  # history
```

Do not use `require('@basaltkit/x/package.json')`: the packages' strict
`exports` maps refuse that subpath (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
`basalt info` is a create-basalt project command; it works even when the app
cannot boot. Packages version **independently** (`@basaltkit/storage` 5.x next
to `@basaltkit/core` 1.x is normal). "Basalt 1.13" is an umbrella label for
docs, not a package version.

## 2. What a package really exports

```bash
sed -n '1,200p' node_modules/@basaltkit/<pkg>/dist/index.d.ts
grep -n "export declare function <name>\|export declare const <NAME>" node_modules/@basaltkit/<pkg>/dist/*.d.ts
grep -n "interface <Name>Options" -A40 node_modules/@basaltkit/<pkg>/dist/*.d.ts
cat node_modules/@basaltkit/<pkg>/README.md        # docs for exactly this version
```

- Public API = what the package's `exports` map exposes (`.`, sometimes
  `./testing`, `./schema`, `./match`…). Never deep-import `dist/…` files.
- Anything marked `@internal`, `@deprecated` or `/** Advanced */` in the
  `.d.ts` is not a contract — prefer the documented path.
- Experimental/dev-only: `@basaltkit/ai`, `@basaltkit/ai-mcp`,
  `@basaltkit/generator`, `@basaltkit/deploy` (0.x — minors may break). Dev-only
  packages must stay out of `src/server.ts`'s import graph (they are loaded
  from `bin/basalt.ts` only).
- Under pnpm (strict), you may only import packages listed in the app's
  `package.json`. `@basaltkit/http` is often only transitive: import
  `route`, `HttpError`, `RouteGuard`, `RequestEnricher` from the adapter the
  app uses (`@basaltkit/fastify`/`express`/`hono` re-export them), or add
  `@basaltkit/http` as a dependency.

## 3. Behaviour: read the code and its tests

When behaviour matters (defaults, error codes, ordering), open the compiled
source in `node_modules/@basaltkit/<pkg>/dist/*.js`, or, inside the Basalt
monorepo, `packages/<pkg>/src` and `packages/<pkg>/tests`. Tests show the
intended contract, including failure cases.

## 4. Detecting API changes / upgrading

- `pnpm basalt update --dry` (create-basalt) previews dependency bumps;
  `pnpm basalt update` applies them.
- `pnpm basalt upgrade` applies framework codemods (works without booting).
- What changed between versions: the docs' **What's new** page
  (`/guide/whats-new` on the docs site) and, in the monorepo,
  `packages/<pkg>/CHANGELOG.md` (published tarballs do not ship changelogs).
  Diff two versions' types directly when in doubt:
  `npm pack @basaltkit/<pkg>@<old>` and `@<new>`, then diff `dist/index.d.ts`.
- After any bump: delete `tsconfig.tsbuildinfo` before trusting a typecheck
  (incremental builds can report a false clean), run tests, and check
  `pnpm why zod` — two Zod copies break schema typing (fix with a pnpm
  `overrides` entry).
- A major of a package shared through the container (auth, tenancy, http,
  permissions…) must move together with its dependents; mixing majors yields
  duplicate tokens/classes (`instanceof` and `container.get` stop matching).

## 5. Known divergences (docs say ≠ code does) — as of the validated versions

| You may read | Reality |
| --- | --- |
| `app.use(somePlugin(...))` (many guides) | No such method. Add the plugin to `createApp({ plugins: [...] })` |
| `container.resolve(TOKEN)` (authorization guide) | `container.get(TOKEN)` |
| `const { logger } = ctx()` (concepts guide, ARCHITECTURE.md) | `ctx()` carries no logger. `container.get(LOGGER)` from `@basaltkit/logger`; it auto-adds requestId/tenantId/userId from the context |
| `on(OrderCreated, handler)` as a free function (concepts guide) | `container.get(EVENTS).on(OrderCreated, handler)` — `EventBus` method |
| `route({ auth: true, can: '…', … })` (ARCHITECTURE.md) | Security keys live under `meta`: `route({ meta: { auth: true, can: '…' }, … })` |
| Routes auto-discovered from `src/routes/**` (ARCHITECTURE.md) | No discovery. Routes are passed explicitly: `fastifyPlugin({ routes: [...] })` |
| `onBoot` / `onShutdown` exports (ARCHITECTURE.md) | Not exported. Use the plugin's `boot`/`shutdown`, or `hooks.on('app:booted' | 'app:shutdown', …)` |
| `ctx().container.get(X)` compiles | `container` is optional on `RequestContext`: `(ctx().container as Container).get(X)` (what the generator emits) |
| `ai:doctor` `prisma-lazy-boot` fix: `app.container.get(PRISMA).$connect()` | No `PRISMA` token (it is `DB`). In create-basalt `--prisma` apps `prismaPlugin({ assertMigrated: true })` already validates the DB at boot — the warning is a false positive there |

ARCHITECTURE.md is the original design RFC (vision), not a current-state
reference. Prefer the guides, then READMEs, then `.d.ts`, then source/tests —
in increasing order of authority.

## 6. Keeping this skill current

When the framework evolves: re-run `scripts/validate.sh` (scaffolds a fresh
app with the latest create-basalt, applies `examples/`, runs typecheck + tests
against Postgres). Fix what breaks, then update the `validated-against`
metadata in `SKILL.md` and the affected reference.
