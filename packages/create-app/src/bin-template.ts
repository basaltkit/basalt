import { hashContent } from './project/manifest.js'

/**
 * `bin/basalt.ts` — the app's `basalt` CLI (scaffolded with `--cli`, or added
 * later with `create-basalt add cli`).
 *
 * The file opens with the PROJECT-COMMANDS PRELUDE: `update`, `add`, `doctor`
 * and `info` are handed to create-basalt BEFORE anything of the app is
 * imported — those commands exist precisely for the moments the app does not
 * boot (mid-upgrade, a missing dependency). That is also why the dev tools
 * below are imported dynamically: a static import is evaluated before the
 * first statement, so a broken `@basaltkit/generator` would take `pnpm basalt
 * update` down with it.
 */
const PRELUDE = `import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Project commands run BEFORE anything of the app is imported, so they keep
// working while the app is broken mid-upgrade. create-basalt provides them —
// the project's devDependency when installed, else its latest release:
//   pnpm basalt update                  — update dependencies to the latest versions (--dry to preview)
//   pnpm basalt add ui                  — add a feature later (ui, cli, mcp)
//   pnpm basalt doctor                  — check the project's health
//   pnpm basalt info                    — versions summary for bug reports
const root = fileURLToPath(new URL('..', import.meta.url))
if (['update', 'add', 'doctor', 'info'].includes(process.argv[2] ?? '')) {
  process.exit(createBasalt(process.argv.slice(2)))
}

/** Runs create-basalt: the installed devDependency, else \`<pm> dlx create-basalt@latest\`. */
function createBasalt(args: string[]): number {
  const local = join(root, 'node_modules', 'create-basalt', 'dist', 'cli.js')
  if (existsSync(local)) {
    return spawnSync(process.execPath, [local, ...args], { cwd: root, stdio: 'inherit' }).status ?? 1
  }
  let declared = ''
  try {
    declared = String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager ?? '')
  } catch {
    // No readable package.json: the lockfiles decide.
  }
  const uses = (pm: string, ...lockfiles: string[]): boolean =>
    declared.startsWith(\`\${pm}@\`) || lockfiles.some((file) => existsSync(join(root, file)))
  const [command, prefix]: [string, string[]] = uses('pnpm', 'pnpm-lock.yaml')
    ? ['pnpm', ['dlx']]
    : uses('bun', 'bun.lock', 'bun.lockb')
      ? ['bunx', []]
      : ['npx', ['--yes']]
  const result = spawnSync(command, [...prefix, 'create-basalt@latest', ...args], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  return result.status ?? 1
}
`

/**
 * The DEV PRELUDE, right after the project commands and still before anything
 * of the app is imported:
 *
 * - `upgrade` (the @basaltkit/cli codemods) only rewrites source files, so it
 *   runs without booting the app — it must keep working while the app cannot
 *   start (that is usually why you are upgrading);
 * - `.env` is loaded for development with `node --env-file` semantics: a
 *   variable already exported in the shell wins, the file only fills in what
 *   is missing (the app-prefixed names in src/env.ts exist because of exactly
 *   that rule). `pnpm start` / src/server.ts never loads it;
 * - a boot-time `EnvValidationError` becomes a fix (which variables, where they
 *   are read from, what to do) instead of a stack trace.
 */
const DEV_PRELUDE = `// \`upgrade\` (framework codemods) only rewrites source files: it runs without
// booting the app, so it works even while the app cannot start.
if (process.argv[2] === 'upgrade') {
  const { consoleIo, parseArgv, upgradeCommand } = await import('@basaltkit/cli')
  const { args, flags } = parseArgv(process.argv.slice(2))
  // upgradeCommand reads only io/args/flags — there is no app to hand it.
  const context = { io: consoleIo(), args, flags } as unknown as Parameters<typeof upgradeCommand.handle>[0]
  process.exit((await upgradeCommand.handle(context)) ?? 0)
}

// Development loads .env (when present) like \`node --env-file=.env\`: a variable
// already exported in your shell still wins, the file only fills in what is
// missing. \`pnpm start\` (production) never loads it — there the configuration
// comes from the real environment.
const envFile = join(root, '.env')
if (existsSync(envFile)) process.loadEnvFile(envFile)

/**
 * A boot failure as a fix instead of a stack trace (stack: BASALT_DEBUG=1 or --debug):
 * invalid environment variables, a database that does not answer, one that is not
 * migrated. Anything else is rethrown untouched.
 */
async function explainBootFailure(error: unknown): Promise<never> {
  const failure = (error ?? {}) as {
    code?: unknown; report?: unknown; message?: unknown; cause?: unknown; errors?: unknown; details?: unknown
  }
  // @basaltkit/prisma's describeDbError diagnosis (assertMigrated attaches it): the cause and its one-line fix.
  const diagnosis = (failure.details as { diagnosis?: { code?: unknown; cause?: unknown; fix?: unknown } } | undefined)?.diagnosis
  const message = String(failure.message ?? '')
  const codes = [failure, failure.cause, ...(Array.isArray(failure.errors) ? failure.errors : [])].map((item) =>
    String((item as { code?: unknown } | null | undefined)?.code ?? ''),
  )
  const unreachable =
    codes.some((code) => /^(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|P1001|P1002)$/.test(code)) ||
    /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|Can't reach database server/.test(message) ||
    // assertMigrated could not even query the database (down, wrong host/port or credentials).
    (failure.code === 'PRISMA_NOT_MIGRATED' && message.startsWith('Could not verify'))
  const debugHint = 'BASALT_DEBUG=1 shows the stack trace.'
  let explanation: string | undefined
  if (failure.code === 'ENV_INVALID' && Array.isArray(failure.report)) {
    const hasEnvFile = existsSync(envFile)
    explanation = [
      'The app cannot start — invalid environment variables:',
      ...failure.report.map((line) => '  - ' + String(line)),
      '',
      "Read from: your shell's environment" +
        (hasEnvFile ? ' and ' + envFile + ' (exported variables win).' : ' only — there is no ' + envFile + '.'),
      'Fix: ' + (hasEnvFile ? 'set them in .env' : 'cp .env.example .env, then fill them in') + ' (or export them)' +
        (existsSync(join(root, 'prisma')) ? ' — for DATABASE_URL, start PostgreSQL and point the URL at it' : '') +
        '. \`pnpm basalt doctor\` checks the environment; ' + debugHint,
    ].join('\\n')
  } else if (diagnosis && (diagnosis.code === 'DB_PERMISSION_DENIED' || diagnosis.code === 'DB_NOT_EMPTY_BASELINE')) {
    const database = await databaseInUse()
    explanation = [
      diagnosis.code === 'DB_PERMISSION_DENIED'
        ? 'The app cannot start — the database refused the app database role (permission denied):'
        : 'The app cannot start — the database has tables but no migration history:',
      '  ' + String(diagnosis.cause),
      'Database: ' + database.target + ' (from ' + database.name + '; credentials never shown).',
      'Fix: ' + String(diagnosis.fix) + ' ' + debugHint,
    ].join('\\n')
  } else if (unreachable || failure.code === 'PRISMA_NOT_MIGRATED') {
    const database = await databaseInUse()
    const where = 'Database: ' + database.target + ' (from ' + database.name + '; credentials never shown).'
    explanation = unreachable
      ? [
          'The app cannot start — the database did not answer.',
          where,
          'Fix: start PostgreSQL (e.g. \`docker compose up -d\`, or your local service) and check that ' +
            database.name + ' in .env points at it (host, port, user, password); on a new database, then run \`pnpm db:migrate\`. ' + debugHint,
        ].join('\\n')
      : [
          'The app cannot start — the database is not migrated:',
          '  ' + message,
          where,
          'Fix: run \`pnpm db:migrate\` (development; \`pnpm db:deploy\` in production) — or, if this is not the database you meant, check ' +
            database.name + ' (a shell may have exported another project\\'s). ' + debugHint,
        ].join('\\n')
  }
  if (explanation === undefined || process.env['BASALT_DEBUG'] === '1' || process.argv.includes('--debug')) throw error
  console.error(explanation)
  process.exit(1)
}

/** The database URL the app booted with — protocol, host, port and database only, never the credentials. */
async function databaseInUse(): Promise<{ name: string; target: string }> {
  let url: unknown
  try {
    url = ((await import('../src/env.js')).env as unknown as Record<string, unknown>)['DATABASE_URL']
  } catch {
    // env.ts itself failed: there is no URL to show.
  }
  // The variable it came from: the app-prefixed name first (it wins in src/env.ts).
  const name =
    Object.keys(process.env)
      .filter((key) => key.endsWith('DATABASE_URL') && process.env[key] === url)
      .sort((a, b) => b.length - a.length)[0] ?? 'DATABASE_URL'
  try {
    const parsed = new URL(String(url))
    return { name, target: parsed.protocol + '//' + parsed.hostname + ':' + (parsed.port || '5432') + parsed.pathname }
  } catch {
    return { name, target: '(no valid URL)' }
  }
}
`

/**
 * The GENERATORS PRELUDE, after the dev prelude and still before anything of
 * the app is imported: `make:*` only writes source files, so — like `upgrade` —
 * it runs without booting the app. Booting it would run every boot check, and
 * a generator would refuse to work until the database is up and migrated (or
 * every environment variable is set), which is often exactly when the
 * resource is being written. Any other command, and a `make:*` the generator
 * does not know, falls through to the booted CLI below.
 */
const GENERATORS_PRELUDE = `// The generators (make:*) only write source files: like \`upgrade\`, they run
// without booting the app, so they work before the database is up or migrated.
if (process.argv[2]?.startsWith('make:')) {
  const { consoleIo, parseArgv } = await import('@basaltkit/cli')
  const { generatorCommands } = await import('@basaltkit/generator')
  const { command, args, flags } = parseArgv(process.argv.slice(2))
  const make = generatorCommands().find((candidate) => candidate.name === command)
  if (make) {
    // The generators read only io/args/flags — there is no app to hand them.
    const context = { io: consoleIo(), args, flags } as unknown as Parameters<typeof make.handle>[0]
    process.exit((await make.handle(context)) ?? 0)
  }
}
`

/**
 * The DEV SERVER PRELUDE, after the generators prelude and still before
 * anything of the app is imported: `basalt dev` must start while the app
 * cannot boot (a variable missing, the database down, code mid-edit) — that
 * is when a watcher is needed. `runDev` starts the watcher without booting
 * the app; only `--routes` boots it first, for the route table.
 */
const DEV_SERVER_PRELUDE = `// \`dev\` starts the watcher even while the app cannot boot (database down, a
// variable missing, code mid-edit); \`basalt routes\` lists the routes.
if (process.argv[2] === 'dev') {
  const { runDev } = await import('@basaltkit/cli')
  process.env['NODE_ENV'] ??= 'development'
  process.exit(await runDev({
    loadApp: async () => (await import('../src/app.js')).buildApp({ logLevel: 'silent' }),
  }))
}
`

const DB_STATUS_PRELUDE = `// \`db:status\` reads where the migrations stand (read-only; exits 1 when one is
// pending): like make:*, it runs without booting the app, which refuses to start
// on an unmigrated database. Shards or per-tenant databases? Pass them:
// dbStatusCommand({ shards: { urls }, tenants: { list, target } }).
if (process.argv[2] === 'db:status') {
  const { consoleIo, parseArgv } = await import('@basaltkit/cli')
  const { dbStatusCommand } = await import('@basaltkit/prisma')
  const { args, flags } = parseArgv(process.argv.slice(2))
  const status = dbStatusCommand()
  // It reads only io/args/flags — there is no app to hand it.
  const context = { io: consoleIo(), args, flags } as unknown as Parameters<typeof status.handle>[0]
  process.exit((await status.handle(context)) ?? 0)
}
`

const PRISMA_SYNC_PRELUDE = `// \`prisma:sync\` merges the framework's models into prisma/schema.prisma — a file
// edit, no database: like make:*, it runs without booting the app, which refuses
// to start on an unmigrated database (a new app runs it before its first
// migration). Several schemas (planes)? Pass them: prismaSyncCommand({ targets }).
if (process.argv[2] === 'prisma:sync') {
  const { consoleIo, parseArgv } = await import('@basaltkit/cli')
  const { prismaSyncCommand } = await import('@basaltkit/prisma')
  const { args, flags } = parseArgv(process.argv.slice(2))
  const sync = prismaSyncCommand()
  // It reads only io/args/flags — there is no app to hand it.
  const context = { io: consoleIo(), args, flags } as unknown as Parameters<typeof sync.handle>[0]
  process.exit((await sync.handle(context)) ?? 0)
}
`

/** Marker proving a bin/basalt.ts already delegates the project commands. */
export const PROJECT_COMMANDS_MARKER = "['update', 'add', 'doctor', 'info'].includes(process.argv[2]"

/** Marker proving a bin/basalt.ts already has the dev prelude (.env loading, `upgrade`, env errors). */
export const DEV_PRELUDE_MARKER = 'process.loadEnvFile(envFile)'

/** Marker proving a bin/basalt.ts already runs the generators without booting the app. */
export const GENERATORS_PRELUDE_MARKER = "process.argv[2]?.startsWith('make:')"

/** Marker proving a bin/basalt.ts already starts `dev` without booting the app. */
export const DEV_SERVER_PRELUDE_MARKER = "if (process.argv[2] === 'dev')"

/** Marker proving a bin/basalt.ts already runs `db:status` without booting the app. */
export const DB_STATUS_PRELUDE_MARKER = "if (process.argv[2] === 'db:status')"

/** Marker proving a bin/basalt.ts already runs `prisma:sync` without booting the app. */
export const PRISMA_SYNC_PRELUDE_MARKER = "if (process.argv[2] === 'prisma:sync')"

const APP_IMPORT = "await import('../src/app.js')"
const APP_IMPORT_EXPLAINED = `${APP_IMPORT}.catch(explainBootFailure)`
const RUN_CLI = 'process.exit(await runCli({ app })'

export function basaltBin(): string {
  return `#!/usr/bin/env node
${PRELUDE}
${DEV_PRELUDE}
${GENERATORS_PRELUDE}
${DEV_SERVER_PRELUDE}
${DB_STATUS_PRELUDE}
${PRISMA_SYNC_PRELUDE}
// The dev tools are imported dynamically, after the project commands above.
const { runCli } = await import('@basaltkit/cli')
const { generatorCommands } = await import('@basaltkit/generator')
const { prismaSyncCommand } = await import('@basaltkit/prisma')

// Dev tooling: opt into development defaults unless NODE_ENV is already set
// (imported dynamically below so env.ts is evaluated after this line).
process.env['NODE_ENV'] ??= 'development'
const { buildApp } = ${APP_IMPORT_EXPLAINED}

// The 'basalt' CLI: boots the app WITH the dev/CLI commands, runs one, shuts down.
// The dev tools (@basaltkit/generator; add @basaltkit/ai for ai:*) are imported
// ONLY here — the runtime server (src/server.ts) never loads them, so the SaaS
// runs without the codegen/AI layer.
//   pnpm basalt dev                     — dev server with watch (--worker for a queue worker)
//   pnpm basalt list                    — show available commands
//   pnpm basalt routes                  — list registered HTTP routes
//   pnpm basalt make:resource Project   — generate a full resource vertical
//   pnpm basalt make:service Project    — generate a single artifact (schema/service/…)
const app = buildApp({
  logLevel: 'silent',
  commands: [...generatorCommands(), prismaSyncCommand()],
})
process.exit(await runCli({ app }).catch(explainBootFailure))
`
}

/**
 * Hashes of every bin/basalt.ts an earlier create-basalt release generated
 * (CRLF-insensitive). Only these — or a file the project's manifest records as
 * untouched — are patched automatically.
 */
export const LEGACY_BIN_HASHES: ReadonlySet<string> = new Set([
  // create-basalt 0.x (rebrand, 2026-08-09): static imports, no dev commands.
  'sha256-78537f4bf21ca44d78dc50f8841f39898b86300c4eb2c696f3d1a6e6c9921cbd',
  // 2026-08-13: generator + prisma:sync passed via `commands`.
  'sha256-0c898eb1faf32792fc9d2593070c8421905882ba8d8f2aba9a69c74ce2dfa5d8',
  // 2026-08-22: `basalt dev` documented.
  'sha256-d09d583f1a39bffcb72f302c5f6c3e2651badea358ba38019238a4aa4b842545',
  // 2026-09-19 (create-basalt ≤ 1.9): NODE_ENV defaulted before the app import.
  'sha256-a0df89dee04091a9470f67968ff72cfc3bf64076c1bf3d141ae657c7438a94c8',
  // 2026-10-01 (create-basalt 1.10): project commands (update/add/doctor/info)
  // delegated before boot — but no .env loading and `upgrade` booted the app.
  'sha256-9091e137a5de39929d0e70b2fd973386b9cc1c2f996e130989a22c795b9d0893',
  // 2026-10-01 (create-basalt 1.11): the dev prelude — but make:* booted the
  // app, so a generator needed a migrated database.
  'sha256-bd0b6c9c40089a18c2c2f1a70953044d6a74a329d38a72903b494b1f2265a114',
  // 2026-10-08: database diagnoses in explainBootFailure — make:* still booted.
  'sha256-abea8cbfdb41a302cabad7929617f7fc2fe822345aa8db6ff777e923eb0fc96b',
  // 2026-10-25 (create-basalt ≤ 1.15): make:* without a boot — but `dev`
  // booted the app first, so it did not start while the app could not boot.
  'sha256-5c2cf3f431399b961de890af457c7be5f9a0cb810cd96d6bdf080ac942e33f1b',
  // 2026-10-27 (create-basalt 1.16): `dev` without a boot — but no `db:status`.
  'sha256-3f92702a4e1ec504c42d49d0a92bfce1de02ed517477a665d33bd9292233d60d',
  // 2026-11-01 (create-basalt ≤ 1.17): `db:status` without a boot — but
  // `prisma:sync` booted the app, so it failed before the first migration.
  'sha256-adbfc23c09f2640c5f6cc1961fcaef6dc7650e1fa332b7982bb5adf5a8b576ac',
])

/**
 * Code shape without formatting: every quote as `'`, no whitespace, no
 * trailing commas. A bin run through Prettier (`["update", "add", …]`, an
 * array broken over lines with a trailing comma) still holds the block, and
 * must not be told to paste it again.
 */
const codeShape = (text: string): string =>
  text.replace(/["`]/g, "'").replace(/\s+/g, '').replace(/,([\])}])/g, '$1')
const holds = (content: string, marker: string): boolean => codeShape(content).includes(codeShape(marker))

export const hasProjectCommands = (content: string): boolean => holds(content, PROJECT_COMMANDS_MARKER)
export const hasDevPrelude = (content: string): boolean => holds(content, DEV_PRELUDE_MARKER)
export const hasGeneratorsPrelude = (content: string): boolean => holds(content, GENERATORS_PRELUDE_MARKER)
export const hasDevServerPrelude = (content: string): boolean => holds(content, DEV_SERVER_PRELUDE_MARKER)
export const hasDbStatusPrelude = (content: string): boolean => holds(content, DB_STATUS_PRELUDE_MARKER)
export const hasPrismaSyncPrelude = (content: string): boolean => holds(content, PRISMA_SYNC_PRELUDE_MARKER)

/**
 * Upgrades a template-generated bin/basalt.ts to the current template, step by
 * step: (1) without the project commands, inserts their prelude after the
 * shebang and turns the remaining static imports into dynamic ones (so they no
 * longer run before it); (2) without the dev prelude, inserts it right after
 * the project commands and routes the app import through `explainBootFailure`;
 * (3) without the generators prelude, inserts it right before the dev tools
 * are imported for the booted CLI; (4) without the dev server prelude, inserts
 * it at the same place, after the generators prelude; (5) likewise the
 * `db:status` prelude, after the dev server prelude; (6) likewise the
 * `prisma:sync` prelude, after the `db:status` one.
 * Deterministic for the known templates — for the latest ones (1.9 to 1.16) the
 * result is exactly {@link basaltBin}.
 */
export function patchBasaltBin(content: string): string {
  let text = content.replace(/\r\n/g, '\n')
  if (!hasProjectCommands(text)) text = addProjectCommands(text)
  if (!hasDevPrelude(text)) text = addDevPrelude(text)
  if (!hasGeneratorsPrelude(text)) text = addGeneratorsPrelude(text)
  if (!hasDevServerPrelude(text)) text = addDevServerPrelude(text)
  if (!hasDbStatusPrelude(text)) text = addDbStatusPrelude(text)
  if (!hasPrismaSyncPrelude(text)) text = addPrismaSyncPrelude(text)
  for (const [stale, current] of STALE_COMMENTS) text = text.replace(stale, current)
  return text
}

/**
 * Template comments a release rewrote: an untouched bin gets the current
 * wording too, so a patched file still equals the template. `basalt dev`
 * stopped printing the route table by default (cli 1.8).
 */
const STALE_COMMENTS: ReadonlyArray<readonly [string, string]> = [
  [
    '// variable missing, code mid-edit): the route table is printed when it boots.',
    '// variable missing, code mid-edit); `basalt routes` lists the routes.',
  ],
  [
    '//   pnpm basalt dev                     — dev server: route table + watch (--worker for a queue worker)',
    '//   pnpm basalt dev                     — dev server with watch (--worker for a queue worker)',
  ],
]

function addProjectCommands(content: string): string {
  const lines = content.split('\n')
  const shebang = lines[0]?.startsWith('#!') ? `${lines.shift()}\n` : ''
  const body = lines.map((line) => {
    const match = /^import \{ ([^}]+) \} from '([^']+)'$/.exec(line)
    return match ? `const { ${match[1]} } = await import('${match[2]}')` : line
  })
  const firstDynamic = body.findIndex((line) => line.startsWith('const {') && line.includes('= await import('))
  if (firstDynamic >= 0 && !(body[firstDynamic] ?? '').includes("'../src/app.js'")) {
    body.splice(firstDynamic, 0, '// The dev tools are imported dynamically, after the project commands above.')
  }
  return `${shebang}${PRELUDE}\n${body.join('\n')}`
}

function addDevPrelude(content: string): string {
  const at = content.indexOf(PRELUDE)
  // A file without the template's prelude block is not ours to rearrange.
  if (at < 0) return content
  const end = at + PRELUDE.length + (content.startsWith('\n', at + PRELUDE.length) ? 1 : 0)
  const rest = content
    .slice(end)
    .replace(`= ${APP_IMPORT}\n`, `= ${APP_IMPORT_EXPLAINED}\n`)
    .replace(`${RUN_CLI})\n`, `${RUN_CLI}.catch(explainBootFailure))\n`)
  return `${content.slice(0, end)}${DEV_PRELUDE}\n${rest}`
}

/** Inserts the generators prelude right before the dev tools are imported for the booted CLI. */
function addGeneratorsPrelude(content: string): string {
  const anchor = /^(?:\/\/ The dev tools are imported dynamically[^\n]*\n)?const \{ runCli \} = await import\('@basaltkit\/cli'\)$/m.exec(content)
  // Without the template's dynamic CLI import, the file is not ours to rearrange.
  if (!anchor || !hasDevPrelude(content)) return content
  return `${content.slice(0, anchor.index)}${GENERATORS_PRELUDE}\n${content.slice(anchor.index)}`
}

/** Inserts the dev server prelude right before the dev tools are imported for the booted CLI (after the generators prelude). */
function addDevServerPrelude(content: string): string {
  const anchor = /^(?:\/\/ The dev tools are imported dynamically[^\n]*\n)?const \{ runCli \} = await import\('@basaltkit\/cli'\)$/m.exec(content)
  // Without the template's dynamic CLI import, the file is not ours to rearrange.
  if (!anchor || !hasGeneratorsPrelude(content)) return content
  return `${content.slice(0, anchor.index)}${DEV_SERVER_PRELUDE}\n${content.slice(anchor.index)}`
}

/** Inserts the `db:status` prelude right before the dev tools are imported for the booted CLI (after the dev server prelude). */
function addDbStatusPrelude(content: string): string {
  const anchor = /^(?:\/\/ The dev tools are imported dynamically[^\n]*\n)?const \{ runCli \} = await import\('@basaltkit\/cli'\)$/m.exec(content)
  // Without the template's dynamic CLI import, the file is not ours to rearrange.
  if (!anchor || !hasDevServerPrelude(content)) return content
  return `${content.slice(0, anchor.index)}${DB_STATUS_PRELUDE}\n${content.slice(anchor.index)}`
}

/** Inserts the `prisma:sync` prelude right before the dev tools are imported for the booted CLI (after the `db:status` prelude). */
function addPrismaSyncPrelude(content: string): string {
  const anchor = /^(?:\/\/ The dev tools are imported dynamically[^\n]*\n)?const \{ runCli \} = await import\('@basaltkit\/cli'\)$/m.exec(content)
  // Without the template's dynamic CLI import, the file is not ours to rearrange.
  if (!anchor || !hasDbStatusPrelude(content)) return content
  return `${content.slice(0, anchor.index)}${PRISMA_SYNC_PRELUDE}\n${content.slice(anchor.index)}`
}

export type BinStatus = 'current' | 'patchable' | 'modified' | 'absent'

/** Where a bin/basalt.ts stands: already current, an untouched old template, or user code. */
export function binStatus(content: string | undefined, manifestHash?: string): BinStatus {
  if (content === undefined) return 'absent'
  if (hasProjectCommands(content) && hasDevPrelude(content) && hasGeneratorsPrelude(content) && hasDevServerPrelude(content) && hasDbStatusPrelude(content) && hasPrismaSyncPrelude(content)) {
    return 'current'
  }
  const hash = hashContent(content)
  return LEGACY_BIN_HASHES.has(hash) || hash === manifestHash ? 'patchable' : 'modified'
}

/** What to paste by hand into a customised bin/basalt.ts (only the parts it lacks). */
export function manualBinSnippet(content: string): string {
  const steps: string[] = []
  if (!hasProjectCommands(content)) {
    steps.push(`Paste this right after the shebang line of bin/basalt.ts, then turn its
static imports of @basaltkit/* and ../src/app.js into dynamic ones
(\`import { runCli } from '@basaltkit/cli'\` → \`const { runCli } = await import('@basaltkit/cli')\`)
so they no longer run before it:

${PRELUDE}`)
  }
  if (!hasDevPrelude(content)) {
    steps.push(`${steps.length > 0 ? 'Then paste' : 'Paste'} this after the project-commands block (before anything of the app is
imported) — it runs \`upgrade\` without booting the app, loads .env for development
and explains env errors — and change the app import to
\`const { buildApp } = ${APP_IMPORT_EXPLAINED}\`:

${DEV_PRELUDE}`)
  }
  if (!hasGeneratorsPrelude(content)) {
    steps.push(`${steps.length > 0 ? 'Then paste' : 'Paste'} this after the dev prelude (before the dev tools are imported for the
booted CLI) — it runs the make:* generators without booting the app, so they
work before the database is up or migrated:

${GENERATORS_PRELUDE}`)
  }
  if (!hasDevServerPrelude(content)) {
    steps.push(`${steps.length > 0 ? 'Then paste' : 'Paste'} this after the generators prelude (before the dev tools are imported for
the booted CLI) — \`basalt dev\` then starts its watcher even while the app cannot
boot (database down, a variable missing):

${DEV_SERVER_PRELUDE}`)
  }
  if (!hasDbStatusPrelude(content)) {
    steps.push(`${steps.length > 0 ? 'Then paste' : 'Paste'} this after the dev server prelude (before the dev tools are imported
for the booted CLI) — \`basalt db:status\` then reports where every database's
migrations stand, even while the app cannot boot on an unmigrated one:

${DB_STATUS_PRELUDE}`)
  }
  if (!hasPrismaSyncPrelude(content)) {
    steps.push(`${steps.length > 0 ? 'Then paste' : 'Paste'} this after the \`db:status\` prelude (before the dev tools are imported
for the booted CLI) — \`basalt prisma:sync\` then merges the framework models even
before the first migration, when the app refuses to boot. If your bin passes
options to prismaSyncCommand (targets), pass the same ones here:

${PRISMA_SYNC_PRELUDE}`)
  }
  return steps.join('\n')
}
