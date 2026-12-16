import { randomBytes } from 'node:crypto'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  appTest,
  appTs,
  dbTs,
  devEnvFile,
  devTs,
  dockerfile,
  dockerignore,
  envExample,
  envTs,
  deployConfigTs,
  gitignore,
  mcpJson,
  basaltBin,
  packageJson,
  pnpmWorkspaceYaml,
  prismaConfigTs,
  prismaSchema,
  prismaSeedTs,
  readme,
  routesTs,
  serverTs,
  tsconfigBuildJson,
  tsconfigJson,
  schemaMode,
  type ProjectOptions,
} from './templates.js'
import {
  schemaAppTest,
  schemaAppTs,
  schemaCentralPrisma,
  schemaCentralPrismaConfigTs,
  schemaDbTs,
  schemaIsolationTest,
  schemaPlatformTs,
  schemaReservedTs,
  schemaRoutesTs,
  schemaTenantPrisma,
  schemaTenantPrismaConfigTs,
} from './templates-schema.js'
import { uiFiles } from './templates-ui.js'
import { INSECURE_SECRET } from './project/doctor.js'
import { createManifest, MANIFEST_PATH, serializeManifest } from './project/manifest.js'
import { resolveFileVersions, type ResolveLatestOptions, type VersionResolution } from './latest-versions.js'

export type { ProjectOptions } from './templates.js'

export interface CreateProjectInput {
  name: string
  /** Target directory. Default: ./<name> under cwd. */
  dir?: string
  tenancy?: boolean
  auth?: boolean
  billing?: boolean
  /** Scaffold a web/ frontend (React + shadcn + SDK). Default: false. */
  ui?: boolean
  /** Scaffold the `basalt` CLI entrypoint (code generators + commands). Default: false. */
  cli?: boolean
  /** Expose opted-in routes as MCP tools over HTTP at `/mcp`. Default: false. */
  mcp?: boolean
  /**
   * Back the app with PostgreSQL through Prisma: `prisma/schema.prisma`,
   * `src/db.ts`, `prismaPlugin({ assertMigrated: true })` and the Prisma-backed
   * stores instead of the in-memory ones. Default: false (no database at all).
   */
  prisma?: boolean
  /**
   * `'schema'`: the canonical two-plane app (one PostgreSQL schema per tenant,
   * two Prisma clients, the seven isolation tests). Turns tenancy, auth, prisma
   * and cli on; refused with billing, ui or mcp (not wired for it yet).
   * Default `'shared'`: one database, `tenantId` on every model.
   */
  tenancyMode?: 'shared' | 'schema'
  /**
   * Resolve every dependency to its latest published version (npm registry)
   * before writing files. Default: false — the embedded fallback ranges are
   * used and no network is touched. The `create-basalt` CLI turns it on
   * (unless `--offline`). Registry failures never fail the scaffold.
   */
  resolveLatest?: boolean
  /** Registry options for `resolveLatest` (injectable fetch, registry, timeouts). */
  registry?: ResolveLatestOptions
}

export interface CreateProjectResult {
  dir: string
  files: string[]
  options: ProjectOptions
  /** How dependency versions were resolved — present only with `resolveLatest`. */
  versions?: VersionResolution
}

export class TargetNotEmptyError extends Error {
  constructor(dir: string) {
    super(`Target directory "${dir}" already exists and is not empty.`)
    this.name = 'TargetNotEmptyError'
  }
}

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun'

/**
 * Detects the package manager that invoked `npm create` / `npx`, via the
 * `npm_config_user_agent` env var npm/pnpm/yarn/bun all set. Falls back to npm.
 */
export function detectPackageManager(
  userAgent: string | undefined = process.env['npm_config_user_agent'],
): PackageManager {
  const name = userAgent?.split(' ')[0]?.split('/')[0]
  if (name === 'pnpm' || name === 'yarn' || name === 'bun') return name
  return 'npm'
}

/**
 * Resolve whether to install dependencies / init git when the flag was not
 * given explicitly (D1, ecosystem review 2026-08): interactive terminals
 * default to YES — `npm create basalt my-app` should end in a runnable app —
 * while CI and non-TTY runs default to NO, so automation never gets a
 * surprise install. An explicit `--install`/`--no-install` (or git flag)
 * always wins over the environment.
 */
export function resolveRunDefaults(input: {
  install?: boolean | undefined
  git?: boolean | undefined
  isTTY: boolean
  ci: boolean
}): { install: boolean; git: boolean; interactive: boolean } {
  const interactive = input.isTTY && !input.ci
  return {
    interactive,
    install: input.install ?? interactive,
    git: input.git ?? interactive,
  }
}

/** Every file a scaffold with `options` writes (dependency ranges = the bundled fallbacks). */
export function scaffoldFiles(options: ProjectOptions): Record<string, string> {
  if (schemaMode(options)) return schemaScaffoldFiles(options)
  return {
    'package.json': packageJson(options),
    'tsconfig.json': tsconfigJson(options),
    'tsconfig.build.json': tsconfigBuildJson(),
    '.env.example': envExample(options),
    '.gitignore': gitignore(options),
    Dockerfile: dockerfile(),
    '.dockerignore': dockerignore(),
    'README.md': readme(options),
    'pnpm-workspace.yaml': pnpmWorkspaceYaml(options),
    'src/env.ts': envTs(options),
    'deploy.config.ts': deployConfigTs(options),
    'src/app.ts': appTs(options),
    'src/routes.ts': routesTs(options),
    'src/server.ts': serverTs(),
    'src/dev.ts': devTs(),
    'tests/app.test.ts': appTest(options),
    ...(options.prisma
      ? {
          'prisma/schema.prisma': prismaSchema(options),
          'prisma.config.ts': prismaConfigTs(options),
          'src/db.ts': dbTs(options),
          // The demo tenant only exists where tenancy does.
          ...(options.tenancy ? { 'prisma/seed.ts': prismaSeedTs(options) } : {}),
        }
      : {}),
    ...(options.cli ? { 'bin/basalt.ts': basaltBin() } : {}),
    ...(options.mcp ? { '.mcp.json': mcpJson(options) } : {}),
    ...(options.ui ? uiFiles(options) : {}),
  }
}

/** A schema-per-tenant scaffold: the shared files plus the two planes (templates-schema.ts). */
function schemaScaffoldFiles(options: ProjectOptions): Record<string, string> {
  return {
    'package.json': packageJson(options),
    'tsconfig.json': tsconfigJson(options),
    'tsconfig.build.json': tsconfigBuildJson(),
    '.env.example': envExample(options),
    '.gitignore': gitignore(options),
    Dockerfile: dockerfile(),
    '.dockerignore': dockerignore(),
    'README.md': readme(options),
    'pnpm-workspace.yaml': pnpmWorkspaceYaml(options),
    'src/env.ts': envTs(options),
    'deploy.config.ts': deployConfigTs(options),
    'src/app.ts': schemaAppTs(options),
    'src/routes.ts': schemaRoutesTs(options),
    'src/db.ts': schemaDbTs(options),
    'src/platform.ts': schemaPlatformTs(options),
    'src/tenancy/reserved.ts': schemaReservedTs(options),
    'src/server.ts': serverTs(),
    'src/dev.ts': devTs(),
    'tests/app.test.ts': schemaAppTest(options),
    'tests/isolation.test.ts': schemaIsolationTest(options),
    'prisma/schema.prisma': schemaCentralPrisma(options),
    'prisma.config.ts': schemaCentralPrismaConfigTs(options),
    'prisma/tenants/schema.prisma': schemaTenantPrisma(options),
    'prisma/tenants/prisma.config.ts': schemaTenantPrismaConfigTs(options),
    'bin/basalt.ts': basaltBin(),
  }
}

/** Thrown when `tenancyMode: 'schema'` is combined with a feature it does not wire. */
export class SchemaModeConflictError extends Error {
  constructor(features: string[]) {
    super(
      `--tenancy=schema does not support ${features.join(', ')} yet: the two-plane scaffold wires tenancy, auth, ` +
        `permissions and Prisma only. Scaffold without ${features.length > 1 ? 'them' : 'it'}, then add it by hand.`,
    )
    this.name = 'SchemaModeConflictError'
  }
}

/** The options a scaffold runs with: defaults, and what `tenancyMode: 'schema'` implies. */
export function resolveProjectOptions(input: CreateProjectInput): ProjectOptions {
  if (input.tenancyMode === 'schema') {
    const conflicts = [
      ...(input.billing ? ['--billing'] : []),
      ...(input.ui ? ['--ui'] : []),
      ...(input.mcp ? ['--mcp'] : []),
      ...(input.tenancy === false ? ['--no-tenancy'] : []),
      ...(input.auth === false ? ['--no-auth'] : []),
    ]
    if (conflicts.length > 0) throw new SchemaModeConflictError(conflicts)
    return { name: input.name, tenancy: true, auth: true, billing: false, ui: false, cli: true, mcp: false, prisma: true, tenancyMode: 'schema' }
  }
  return {
    name: input.name,
    tenancy: input.tenancy ?? true,
    auth: input.auth ?? true,
    billing: input.billing ?? false,
    ui: input.ui ?? false,
    cli: input.cli ?? false,
    mcp: input.mcp ?? false,
    prisma: input.prisma ?? false,
  }
}

/** Generates a ready-to-run Basalt app. Does not install dependencies. */
export async function createProject(input: CreateProjectInput): Promise<CreateProjectResult> {
  const options = resolveProjectOptions(input)
  const dir = resolve(input.dir ?? input.name)

  const existing = await readdir(dir).catch(() => null)
  if (existing && existing.length > 0) throw new TargetNotEmptyError(dir)

  const files = scaffoldFiles(options)
  const versions = input.resolveLatest ? await resolveFileVersions(files, input.registry) : undefined
  files[MANIFEST_PATH] = serializeManifest(createManifest(options, files))

  // A ready-to-use .env for development, so `pnpm dev` / `pnpm basalt` boot
  // without a copy step. Written after the manifest on purpose: it is
  // git-ignored local state (with a generated secret), not a template file.
  files['.env'] = devEnvFile(options, generateAppSecret())

  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path)
    await mkdir(dirname(target), { recursive: true })
    // .env holds a secret: owner-only, like `umask 077` would make it.
    await writeFile(target, content, path === '.env' ? { mode: 0o600 } : undefined)
  }

  return { dir, files: Object.keys(files).sort(), options, ...(versions ? { versions } : {}) }
}

/**
 * A random APP_SECRET for the development .env: 48 random bytes, base64url —
 * redrawn in the (rare) case it happens to contain a word `secret()` rejects
 * as a placeholder (`test`, `0000`, …).
 */
export function generateAppSecret(random: (size: number) => Buffer = randomBytes): string {
  for (;;) {
    const value = random(48).toString('base64url')
    if (!INSECURE_SECRET.test(value)) return value
  }
}

export {
  THIRD_PARTY_VERSIONS,
  DEFAULT_REGISTRY,
  DEFAULT_MINIMUM_RELEASE_AGE_MINUTES,
  describeResolution,
  resolveFileVersions,
  minimumReleaseAgeMinutes,
  resolveLatestVersions,
  registryUrl,
  type FreshVersion,
  type HeldBackVersion,
  type ResolveLatestOptions,
  type VersionResolution,
} from './latest-versions.js'
export { runProjectCommand, PROJECT_COMMANDS, isProjectCommand, type ProjectCommandDeps } from './project/run.js'
export { planUpdate, type UpdatePlan, type UpdateEntry } from './project/update.js'
export { planAdd, ADDABLE_FEATURES, type AddPlan, type AddableFeature } from './project/add.js'
export { runDoctor, type DoctorFinding } from './project/doctor.js'
export { loadProject, NotABasaltAppError, type ProjectContext } from './project/context.js'
export { MANIFEST_PATH, readManifest, hashContent, type ProjectManifest } from './project/manifest.js'
export { runWizard, validateProjectName, PRESETS, FEATURES, type WizardResult, type WizardOptions, type FeatureKey } from './wizard.js'
export { ttyPrompter, scriptedPrompter, WizardCancelledError, type Prompter, type Choice } from './prompt.js'
