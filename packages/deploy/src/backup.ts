import { basename, join } from 'node:path'
import { DeployError, type DeployContext, type Finding } from './context.js'
import type { InfraPlan } from './infra.js'
import { dumpContainer, dumpUrlKey } from './services.js'
import { secretsReader } from './notify.js'
import { putObject } from './s3.js'

/**
 * `pg_dump -Fc` of the central database before migrating — migrations do not
 * undo themselves, and rollback restores code only (RFC 0006 §8). With
 * schema-per-tenant every company's schema is in the same database, so one
 * dump covers them all.
 *
 * With dedicated infra, or `backup.container`, the dump runs INSIDE the
 * container: same pg_dump major as the server, by construction. The password,
 * when there is one, travels in the environment (`docker exec -e PGPASSWORD`,
 * no value), never on a command line.
 */
/**
 * Where the dumps go: `<stateDir>/backups` (0700). Once `install` ran that is
 * `/var/lib/basalt/<app>/backups`, outside the checkout — never in a
 * `COPY . .` image, a commit or a served directory. Before, it is
 * `<checkout>/.basalt/backups`, and {@link backupPlaceFindings} says when
 * git or the Docker build context would take it. `backup.dir` (relative to
 * the checkout) keeps the old place for those who chose it.
 */
export const backupDir = (ctx: DeployContext) => (ctx.config.backup?.dir ? join(ctx.dir, ctx.config.backup.dir) : join(ctx.stateDir, 'backups'))

/** A .dockerignore line that keeps `top` (a top-level directory) out of the build context. */
const ignoresTop = (dockerignore: string, top: string) => dockerignore.split('\n').map((l) => l.trim().replace(/\/+$/, '')).some((l) => [top, `/${top}`, `${top}/**`, `/${top}/**`, `**/${top}`].includes(l))

/**
 * Dumps of the whole database inside the checkout: said before the deploy
 * writes one, when git does not ignore them or a Docker build would copy
 * them into an image. And dumps left in the pre-0.6 place
 * (`backups/predeploy`), which nothing prunes any more.
 */
export async function backupPlaceFindings(ctx: DeployContext): Promise<Finding[]> {
  const { host } = ctx
  const findings: Finding[] = []
  const dir = backupDir(ctx)
  const fix = `run install once (dumps then go to /var/lib/basalt/${ctx.config.app}/backups, outside the checkout)`
  if (dir.startsWith(`${ctx.dir}/`)) {
    const relative = dir.slice(ctx.dir.length + 1)
    const top = relative.split('/')[0] as string
    const ignored = await host.exec('git', ['check-ignore', '-q', '--no-index', '--', `${relative}/x.dump`], { cwd: ctx.dir })
    if (ignored.code !== 0) {
      findings.push({ id: 'dumps', level: 'warning', message: `database dumps go to ${dir}, inside the checkout, and git does not ignore them`, fix: `add /${top}/ to .gitignore, or ${fix}` })
    }
    const dockerBuild = ctx.config.runtime.kind === 'compose' || (await host.exists(join(ctx.dir, 'Dockerfile')))
    const dockerignore = await host.readFile(join(ctx.dir, '.dockerignore'))
    if (dockerBuild && !ignoresTop(dockerignore ?? '', top)) {
      findings.push({ id: 'dumps', level: 'warning', message: `database dumps go to ${dir}, inside the Docker build context: a COPY . . puts them in the image`, fix: `add ${top} to .dockerignore, or ${fix}` })
    }
  }
  // /var/lib/basalt is there (another app's install, or this one's with a
  // parent the app user cannot enter) but this app's state is not: the deploy
  // falls back to the checkout, which is easy to miss.
  const system = `/var/lib/basalt/${ctx.config.app}`
  if (ctx.stateDir !== system && (await host.stat('/var/lib/basalt'))?.kind === 'dir') {
    findings.push({ id: 'state-dir', level: 'warning', message: `${system} is missing or not reachable by this user: the deploy's state (release history, lock, dumps) stays in ${ctx.stateDir}, inside the checkout`, fix: 'run install-plan, then the root command it prints: install makes it yours (0700) and its parent enterable' })
  }
  if (!ctx.config.backup?.dir) {
    const legacy = join(ctx.dir, 'backups', 'predeploy')
    const left = (await host.list(legacy)).filter((name) => name.endsWith('.dump'))
    if (left.length > 0) {
      findings.push({ id: 'dumps', level: 'warning', message: `${left.length} dump(s) left in ${legacy} (the old place): new dumps go to ${dir}, and nothing prunes these`, fix: `move them next to the new ones (install -d -m 700 ${dir} && mv ${legacy}/*.dump ${dir}/) or delete them` })
    }
  }
  return findings
}

export async function backupDatabase(ctx: DeployContext, values: Map<string, string>, infra: InfraPlan, sha: string): Promise<string> {
  const { host, config } = ctx
  const dir = backupDir(ctx)
  await host.mkdir(dir, 0o700)
  // A directory made earlier with a looser mode: every dump is the whole database.
  const made = await host.stat(dir)
  if (made?.kind === 'dir' && made.uid === host.uid() && made.mode !== undefined && (made.mode & 0o077) !== 0) await host.chmod(dir, 0o700)
  const stamp = host.now().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
  const file = join(dir, `${stamp}-${sha.slice(0, 7)}.dump`)

  const pg = infra.services.find((s) => s.service === 'postgres')
  let result
  if (pg) {
    result = await host.exec('docker', ['exec', pg.container, 'pg_dump', '-U', pg.user ?? config.app, '-d', pg.database ?? config.app, '--format=custom', '--no-owner', '--no-acl'], { stdoutFile: file })
  } else {
    const url = databaseUrl(ctx, values)
    const password = decodeURIComponent(url.password)
    const container = dumpContainer(config)
    if (container) {
      const args = ['exec', '-e', 'PGPASSWORD', container, 'pg_dump', '-U', decodeURIComponent(url.username), '-d', databaseName(url), '--format=custom', '--no-owner', '--no-acl']
      result = await host.exec('docker', args, { stdoutFile: file, env: { PGPASSWORD: password } })
    } else {
      url.password = ''
      // Prisma's `?schema=` is not a libpq parameter; pg_dump refuses it.
      url.search = ''
      result = await host.exec('pg_dump', ['--dbname', url.toString(), '--format=custom', '--no-owner', '--no-acl'], { stdoutFile: file, env: { PGPASSWORD: password } })
    }
  }
  const size = (await host.stat(file))?.size ?? 0
  if (result.code !== 0 || size === 0) {
    await host.remove(file)
    throw new DeployError(`pg_dump failed — nothing was changed: ${result.stderr.trim().split('\n')[0] ?? ''}`)
  }

  const keep = config.backup?.keep ?? 10
  const dumps = (await host.list(dir)).filter((name) => name.endsWith('.dump')).sort()
  for (const old of dumps.slice(0, -keep)) await host.remove(join(dir, old))
  return file
}

export function restoreCommand(ctx: DeployContext, infra: InfraPlan, file: string, values: Map<string, string> = new Map()): string {
  const pg = infra.services.find((s) => s.service === 'postgres')
  if (pg) return `docker exec -i ${pg.container} pg_restore --clean --if-exists --no-owner -U ${pg.user ?? ctx.config.app} -d ${pg.database ?? ctx.config.app} < ${file}`
  const container = dumpContainer(ctx.config)
  if (container) {
    const url = databaseUrl(ctx, values)
    return `docker exec -i ${container} pg_restore --clean --if-exists --no-owner -U ${decodeURIComponent(url.username)} -d ${databaseName(url)} < ${file}`
  }
  return `pg_restore --clean --if-exists --no-owner --dbname "<the database URL, without ?schema=>" ${file}`
}

function databaseUrl(ctx: DeployContext, values: Map<string, string>): URL {
  const key = dumpUrlKey(ctx.config)
  const raw = values.get(key)
  if (!raw) throw new DeployError(`backup: ${key} is not set in the .env`)
  return new URL(raw)
}

function databaseName(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\//, ''))
}

// ── backups you can trust (RFC 0011 F) ─────────────────────────────────────

/** Where the Postgres tools run for this app: inside a container (its own major), or on the host with the URL. */
type PgTools =
  | { kind: 'container'; container: string; user: string; database: string; env: Record<string, string> }
  | { kind: 'host'; url: URL; password: string }

function pgTools(ctx: DeployContext, infra: InfraPlan, values: Map<string, string>): PgTools {
  const pg = infra.services.find((s) => s.service === 'postgres')
  if (pg) return { kind: 'container', container: pg.container, user: pg.user ?? ctx.config.app, database: pg.database ?? ctx.config.app, env: {} }
  const url = databaseUrl(ctx, values)
  const password = decodeURIComponent(url.password)
  const container = dumpContainer(ctx.config)
  if (container) return { kind: 'container', container, user: decodeURIComponent(url.username), database: databaseName(url), env: password ? { PGPASSWORD: password } : {} }
  url.password = ''
  url.search = ''
  return { kind: 'host', url, password }
}

/** A tool run where the dump lives: `docker exec [-i] [-e PGPASSWORD] <container> <tool> -U <user> …`, or on the host. */
async function pgRun(ctx: DeployContext, tools: PgTools, tool: string, args: string[], options: { stdinFile?: string; database?: string } = {}) {
  if (tools.kind === 'container') {
    const exec = ['exec', ...(options.stdinFile ? ['-i'] : []), ...(tools.env['PGPASSWORD'] ? ['-e', 'PGPASSWORD'] : []), tools.container, tool, ...args]
    return ctx.host.exec('docker', exec, { env: tools.env, ...(options.stdinFile ? { stdinFile: options.stdinFile } : {}), maxOutputBytes: 16 * 1024 * 1024 })
  }
  return ctx.host.exec(tool, args, { env: tools.password ? { PGPASSWORD: tools.password } : {}, ...(options.stdinFile ? { stdinFile: options.stdinFile } : {}), maxOutputBytes: 16 * 1024 * 1024 })
}

/**
 * The dump reads back: `pg_restore --list` walks its table of contents. A cut
 * or corrupt file (a full disk, a killed pg_dump that still exited 0) fails
 * here — before the migration it was meant to protect.
 */
export async function verifyDump(ctx: DeployContext, infra: InfraPlan, values: Map<string, string>, file: string): Promise<string> {
  const tools = pgTools(ctx, infra, values)
  const listed = tools.kind === 'container'
    ? await pgRun(ctx, tools, 'pg_restore', ['--list'], { stdinFile: file })
    : await pgRun(ctx, tools, 'pg_restore', ['--list', file])
  const lines = listed.stdout.split('\n').filter((l) => l.trim() !== '' && !l.startsWith(';'))
  if (listed.code !== 0 || lines.length === 0) {
    throw new DeployError(`the dump ${basename(file)} does not read back (pg_restore --list: ${listed.stderr.trim().split('\n')[0] || 'empty table of contents'}) — nothing was migrated`)
  }
  const tables = lines.filter((l) => / TABLE DATA /.test(l)).length
  return `${basename(file)} reads back: ${lines.length} entries, ${tables} table(s) of data`
}

/** The copy off this server: `<prefix><app>/<file>` on any S3 API. */
export async function offsiteCopy(ctx: DeployContext, file: string): Promise<string | undefined> {
  const offsite = ctx.config.backup?.offsite
  if (!offsite) return undefined
  const get = await secretsReader(ctx)
  const accessKey = get(offsite.accessKey)
  const secretKey = get(offsite.secretKey)
  if (!accessKey || !secretKey) throw new DeployError(`backup.offsite: ${!accessKey ? offsite.accessKey : offsite.secretKey} is not set (in the deploy.env of the state directory, or the environment)`)
  const key = `${offsite.prefix ?? ''}${ctx.config.app}/${basename(file)}`
  await putObject(ctx, { label: 'backup.offsite', endpoint: offsite.endpoint, accessKey, secretKey, ...(offsite.region ? { region: offsite.region } : {}) }, offsite.bucket, key, file)
  return `copied off the server: ${offsite.bucket}/${key}`
}

/** The newest dump in the backup directory. */
export async function latestDump(ctx: DeployContext): Promise<string | undefined> {
  const dir = backupDir(ctx)
  const dumps = (await ctx.host.list(dir)).filter((name) => name.endsWith('.dump')).sort()
  return dumps.length ? join(dir, dumps.at(-1) as string) : undefined
}

export interface DrillOutcome { dump: string; database: string; tables: number; seconds: number }

/**
 * A backup is only as good as its last restore. Restore `file` into a new,
 * scratch database next to the real one, count its tables, drop it. The
 * real database is never written to.
 */
export async function restoreDrill(ctx: DeployContext, infra: InfraPlan, values: Map<string, string>, file: string): Promise<DrillOutcome> {
  const { host } = ctx
  const tools = pgTools(ctx, infra, values)
  const source = tools.kind === 'container' ? tools.database : databaseName(tools.url)
  const stamp = host.now().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').toLowerCase()
  const drill = `${source}_drill_${stamp}`.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 63)
  const started = host.now().getTime()
  const at = (database: string) => {
    if (tools.kind === 'container') return ['-U', tools.user, '-d', database]
    const url = new URL(tools.url.toString())
    url.pathname = `/${encodeURIComponent(database)}`
    return ['--dbname', url.toString()]
  }
  const created = tools.kind === 'container'
    ? await pgRun(ctx, tools, 'createdb', ['-U', tools.user, drill])
    : await pgRun(ctx, tools, 'createdb', [`--maintenance-db=${tools.url.toString()}`, drill])
  if (created.code !== 0) throw new DeployError(`restore drill: could not create the scratch database ${drill} (${created.stderr.trim().split('\n')[0] ?? ''}) — the database user needs CREATEDB`)
  try {
    const restored = tools.kind === 'container'
      ? await pgRun(ctx, tools, 'pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', ...at(drill)], { stdinFile: file })
      : await pgRun(ctx, tools, 'pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', ...at(drill), file])
    if (restored.code !== 0) throw new DeployError(`restore drill: ${basename(file)} did not restore: ${restored.stderr.trim().split('\n')[0] ?? `exit ${restored.code}`}`)
    const counted = await pgRun(ctx, tools, 'psql', [...at(drill), '-Atc', "select count(*) from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema')"])
    const tables = Number(counted.stdout.trim())
    if (counted.code !== 0 || !Number.isFinite(tables)) throw new DeployError(`restore drill: could not count the restored tables (${counted.stderr.trim().split('\n')[0] ?? ''})`)
    if (tables === 0) throw new DeployError(`restore drill: ${basename(file)} restored no table`)
    return { dump: file, database: drill, tables, seconds: Math.round((host.now().getTime() - started) / 1000) }
  } finally {
    const dropped = tools.kind === 'container'
      ? await pgRun(ctx, tools, 'dropdb', ['-U', tools.user, '--if-exists', drill])
      : await pgRun(ctx, tools, 'dropdb', [`--maintenance-db=${tools.url.toString()}`, '--if-exists', drill])
    if (dropped.code !== 0) host.out.warn(`restore drill: the scratch database ${drill} was not dropped (${dropped.stderr.trim().split('\n')[0] ?? ''}) — drop it by hand`)
  }
}
