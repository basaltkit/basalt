/**
 * `deploy.config.ts` — committed with the app, holds no secrets (RFC 0006 §3, §11.2).
 *
 * Targets are plain data (`{ kind: 'pm2', … }`); what each kind does lives in
 * its own module. A config can therefore be printed, diffed and validated
 * without running anything.
 */

import { notifyProblems, type NotifyTarget } from './notify.js'
import { policyProblems, type PolicyConfig } from './policy.js'
import { systemPackageProblems } from './system.js'
import { apacheHeadersProblem, ASK_PATH, isApiPrefix, caddyExtraProblem, CERT_NAME, envLocationProblem, isConfigRoot, isWebRoot, vhostFileProblem } from './trust.js'

/**
 * The app's environment, as `defineEnv` returns it: `defineDeploy<typeof env>`
 * with `import type { env } from './src/env.js'` types every `.env` key the
 * config names (RFC 0007 §2.1). Type-only — the app is never loaded.
 */
// `any`, not `unknown` (SmartLand BK-020): an untyped `dockerInfra()` or
// `external()` inside an untyped `defineDeploy()` infers its env from the
// config's `EnvShape`, and through `EnvValue`'s `T & {}` an `unknown` value
// came back as `{}`, a `DockerInfra<{ [x: string]: {} }>` the config refused.
export type EnvShape = Record<string, any>

/**
 * The `.env` keys of an app whose `defineEnv` reads them under a prefix
 * (BK-020): `defineEnv({ PORT }, { prefix: 'SHOP' })` reads `SHOP_PORT`, so
 * the deploy config must name `SHOP_PORT`, not `PORT`.
 *
 * ```ts
 * import type { env } from './src/env.js'
 * type ServerEnv = PrefixedEnv<typeof env, 'SHOP', false> & { NODE_ENV: string }
 * export default defineDeploy<ServerEnv>({ … })
 * ```
 *
 * `Fallback` mirrors `prefix: { fallback }`: `true` (the default, as in
 * `defineEnv`) also accepts the bare names, which `defineEnv` falls back to.
 */
export type PrefixedEnv<E extends object, P extends string, Fallback extends boolean = true> =
  { [K in Extract<keyof E, string> as `${P}_${K}`]: E[K] } & (Fallback extends true ? E : unknown)

/** A key of the app's `.env`: any string until `defineDeploy<typeof env>` narrows it. */
export type EnvKey<E extends object = EnvShape> = Extract<keyof E, string>

/**
 * What a `.env` line may hold for a value of type `T`: an enum's members, a
 * number's digits, `true`/`false` — else any string.
 */
export type EnvValue<T> = ValueOf<T & {}>

type ValueOf<N> =
  [N] extends [never] ? string
    : N extends string ? (string extends N ? string : N)
      : N extends number ? `${number}`
        : N extends boolean ? 'true' | 'false'
          : string

export interface DeployConfig<E extends object = EnvShape> {
  /**
   * Owner label: names every process, container, volume, vhost and backup.
   * `[a-z][a-z0-9-]{1,30}`.
   * @example 'acme'
   */
  app: string
  /**
   * The apex the app answers on.
   * @example 'acme.example.com'
   */
  domain: string
  /**
   * `subdomain` → tenants live on `<id>.<domain>`: the wildcard certificate is checked too.
   * @default 'none'
   */
  tenants?: 'subdomain' | 'none'
  /**
   * The branch a deploy fetches and fast-forwards to.
   * @default 'main'
   */
  branch?: string
  /** @default 'origin' */
  remote?: string
  /** The `.env`: where it lives and what the deploy keeps in it. */
  env: EnvConfig<E>
  /** Databases, caches and object storage: `dockerInfra(app)` or `external()`. */
  infra?: InfraConfig<E>
  build?: BuildConfig
  migrate?: MigrateConfig<E>
  /** The `pg_dump` before migrating (RFC 0006 §8). */
  backup?: BackupConfig<E>
  /** How the app runs: `pm2({ … })` or `compose({ … })`. */
  runtime: RuntimeConfig
  /** What sits in front: `apache({ … })` or `none()`. Default: none. */
  proxy?: ProxyConfig
  health?: HealthConfig
  /**
   * Migration directory names (e.g. `20261011_drop_legacy`) that cannot run
   * under the previous release's code. A release that applies one is never
   * rolled back automatically: the health failure prints the restore command
   * for the pre-migration dump instead (RFC 0006 §8).
   */
  destructive?: string[]
  /**
   * Commands only this app needs, run at fixed points (RFC 0006 §13.3): in the
   * checkout, as the deploy user, with the `.env` values plus `DEPLOY_SHA` and
   * `DEPLOY_APP` in their environment. Idempotent — they run on every deploy.
   */
  hooks?: HooksConfig
  /** Declarative checks after the health check; a failure is a failed release, rolled back (RFC 0007 §6). */
  verify?: VerifyConfig
  /**
   * Every release record already says who (`--actor` or `$USER`), from where
   * (`$SSH_CONNECTION`) and how. `syslog: true` also sends one line per
   * release to the system log (`logger -t basalt-deploy`).
   */
  audit?: { syslog?: boolean }
  /**
   * Slack, Teams or a signed webhook on a run's start and on every release
   * outcome (RFC 0011 §1). `url`/`secret` name keys of `<stateDir>/deploy.env`
   * (or the environment), never values. Best effort: never fails a deploy.
   */
  notify?: NotifyTarget[]
  /**
   * When a deploy may run and what its commit must prove (RFC 0011 §2): freeze
   * periods, deploy windows, green checks on GitHub, a signature, a typed
   * confirmation. `--override=<reason>` lets one run through, recorded.
   */
  policy?: PolicyConfig
  /**
   * What the app needs from the operating system, outside node_modules
   * (RFC 0007 §12, system packages). Checked on every deploy (C12, before
   * anything is built); installed by root — `bootstrap` and `install` — from
   * the install plan, never by a deploy.
   */
  system?: SystemConfig
  /** What `basalt-deploy bootstrap` sets up on a fresh server (RFC 0007 §7). */
  bootstrap?: {
    /** Swap created when RAM is under 6 GB and there is none; 0 = never. @default 4 */
    swapGb?: number
    /** ufw: SSH (+ 80/443 behind a proxy), turned on only when nothing else listens. @default true */
    firewall?: boolean
  }
}

export interface SystemConfig {
  /**
   * Debian/Ubuntu apt package names the app runs (binaries it spawns, shared
   * libraries it loads): `[a-z0-9][a-z0-9.+-]{1,62}`, each once — names only,
   * no version, no release.
   * @example ['tesseract-ocr', 'tesseract-ocr-por', 'poppler-utils', 'unzip']
   */
  packages?: string[]
}

export interface VerifyConfig {
  /**
   * Per compose service, text that must not appear in its logs since the
   * release started — a worker that cannot reach its queue logs, it does not crash.
   * @example { 'ingest-worker': ['EAI_AGAIN', 'ECONNREFUSED'] }
   */
  logs?: Record<string, string[]>
  /**
   * More URLs on the API than `health.path`, each answering `expect` (default 200).
   * @example [{ path: '/readyz' }]
   */
  http?: Array<{ path: `/${string}`; expect?: number }>
}

export interface HooksConfig {
  /** After the `.env` and the infra, before the build. Failing stops the deploy (code put back). */
  infra?: string[][]
  /** After the health check. Failing is a failed release (rolled back). */
  verify?: string[][]
}

export interface EnvConfig<E extends object = EnvShape> {
  /**
   * Relative to the app directory, or absolute. Written 0600, backed up
   * before every change, in its own directory.
   * @default '.env'
   * @example '/etc/globex/api.env'
   */
  file?: string
  /** Exact copies of the file (0600), rewritten with it; one that differs is a C10 error. */
  mirror?: string[]
  /**
   * The module whose import runs the app's `defineEnv(...)`; the new `.env`
   * is validated against it before migrating.
   * @example 'src/env.ts'
   */
  schema?: string
  /**
   * Always these values — a different one in the file is corrected.
   * @example { NODE_ENV: 'production' }
   */
  fixed?: { [K in EnvKey<E>]?: EnvValue<E[K]> }
  /**
   * Generated once when absent, then kept.
   * @example { APP_SECRET: secret(32) }
   */
  generate?: { [K in EnvKey<E>]?: SecretSpec }
  /**
   * Asked once when absent or empty, then kept.
   * @example { SMTP_URL: ask('SMTP URL', { secret: true }) }
   */
  ask?: { [K in EnvKey<E>]?: Question }
  /** Computed from the deploy's own values on every run. */
  derive?: (context: DeriveContext) => { [K in EnvKey<E>]?: string }
  /**
   * Must not exist in the file at all (e.g. a flag whose "0" would read as
   * true). Usually keys the schema no longer has, so any string.
   */
  forbid?: string[]
  /**
   * Keys kept out of `file` (BK-U25): written to a second file the app is
   * never given — the database owner's URL, say, which the migrations and
   * the pre-migration dump need and the running app must not hold. The deploy
   * reads both files and joins them in memory for its own steps (roles,
   * migrations, dump, restore drill); a key found in `file` is moved here on
   * the next `env` or `run`, with a backup of both.
   * @example { keys: ['DATABASE_OWNER_URL'] }
   */
  privileged?: PrivilegedEnv
}

export interface PrivilegedEnv {
  /**
   * Absolute. Written 0600 by the deploy user, backed up before every change.
   * Must not be inside the checkout.
   * @default '<stateDir>/privileged.env' (`/var/lib/basalt/<app>/privileged.env` once `install` ran)
   */
  file?: string
  /** The keys that live there and nowhere else. */
  keys: string[]
}

export interface DeriveContext {
  app: string
  domain: string
  port: number
}

export interface SecretSpec {
  kind: 'secret'
  /** Random bytes, written as hex. */
  bytes: number
}

export interface Question {
  kind: 'question'
  prompt: string
  secret: boolean
  /** May be left empty (the app then runs without it, e.g. mail to the log). */
  optional: boolean
  default?: string
}

export type InfraConfig<E extends object = EnvShape> = ExternalInfra<E> | DockerInfra<E>

/**
 * Containers this deploy does not create (their data outlives any release),
 * but keeps: checked running in the preflight, the app's database role and the
 * buckets maintained on every deploy, the database dumped before migrating
 * (RFC 0007 §4.5). Without services, `external()` means "nothing to do".
 */
export interface ExternalInfra<E extends object = EnvShape> {
  kind: 'external'
  postgres?: ExternalPostgres<E>
  redis?: { container: string }
  /** Any S3-compatible store the app reaches with the `.env`'s credentials: its buckets kept. */
  s3?: ExternalS3<E>
}

/** The `.env` keys that hold an S3 store's endpoint and credentials. */
export interface S3Keys<E extends object = EnvShape> {
  endpoint: EnvKey<E>
  accessKey: EnvKey<E>
  secretKey: EnvKey<E>
}

export interface ExternalS3<E extends object = EnvShape> {
  /** @default { endpoint: 'S3_ENDPOINT', accessKey: 'S3_ACCESS_KEY', secretKey: 'S3_SECRET_KEY' } */
  keys?: S3Keys<E>
  /**
   * Where THIS deploy reaches the store, when the `.env`'s endpoint is an
   * address only the app's containers resolve (`http://storage:8333`).
   * @example 'http://127.0.0.1:8333'
   */
  hostEndpoint?: string
  buckets?: Bucket[]
}

export interface ExternalPostgres<E extends object = EnvShape> {
  container: string
  /**
   * The `.env` key with the OWNER's URL (user, password, database): what the
   * role, the grants and the dump run as.
   * @default 'DATABASE_URL'
   */
  urlKey?: EnvKey<E>
  appRole?: AppRole<E>
}

/**
 * The role the app connects as: no DDL, no superuser (RFC 0007 §4.1). Created
 * when missing, its password kept equal to the URL at `urlKey` (generated
 * there when absent), and granted DML through the owner's default privileges.
 */
export interface AppRole<E extends object = EnvShape> {
  /** @example 'globex_app' */
  name: string
  /** The `.env` key with the app's URL. */
  urlKey: EnvKey<E>
}

/**
 * A bucket name, or one with its policy: `versioned` turns versioning on,
 * `expireDays` adds an expiry rule — once (RFC 0007 §4.2).
 */
export type Bucket = string | { name: string; versioned?: boolean; expireDays?: number }

export interface DockerInfra<E extends object = EnvShape> {
  kind: 'docker'
  postgres?: PostgresService<E>
  redis?: RedisService<E>
  seaweedfs?: SeaweedfsService<E>
  /**
   * The compose project the containers belong to. Default: the app — what an
   * older compose file of the app's infra already used. An app whose own
   * runtime is a compose project named after it needs another one.
   * @example 'myapp-infra'
   */
  project?: string
  /**
   * Who reaches the services through the URLs written to the `.env`:
   * `host` — a process on the host (PM2): `127.0.0.1:<published port>`;
   * `containers` — the app's containers: `<container>:<internal port>`, on
   * the networks `runtime.attach` connects them to. Migrations and the dump,
   * which run on the host, get the `127.0.0.1` form either way.
   * @default 'host'
   */
  access?: 'host' | 'containers'
}

export interface PostgresService<E extends object = EnvShape> {
  image: string
  /** Host port on 127.0.0.1; `auto` keeps the running container's, else the `.env` URL's, else the first free from 5433. */
  port: number | 'auto'
  user: string
  database: string
  /**
   * The `.env` key that receives the connection URL.
   * @default 'DATABASE_URL'
   */
  urlKey: EnvKey<E>
  /** Query parameters appended to the URL (e.g. `{ schema: 'public' }` for Prisma). */
  urlParams: Record<string, string>
  /** Adopt a container under another name. Default `<app>-pg`. */
  container?: string
  appRole?: AppRole<E>
}

export interface RedisService<E extends object = EnvShape> {
  image: string
  port: number | 'auto'
  /** @default 'REDIS_URL' */
  urlKey: EnvKey<E>
  /** Adopt a container under another name. Default `<app>-redis`. */
  container?: string
}

/**
 * S3-compatible object storage in one SeaweedFS container (RFC 0010). Only
 * the S3 API is published (127.0.0.1); the master, volume and filer listen
 * inside the container only — they have no authentication of their own.
 */
export interface SeaweedfsService<E extends object = EnvShape> {
  image: string
  /** Host port on 127.0.0.1 for the S3 API; `auto` keeps the running container's, else the `.env` endpoint's, else the first free from 8333. */
  port: number | 'auto'
  /**
   * The access key a new store gets. @default a random 20-character key,
   * generated with the store (it used to be the app's name, which then
   * looked like a secret wherever the name appeared).
   */
  accessKey?: string
  buckets: Bucket[]
  /** The `.env` keys that receive the endpoint and the credentials. */
  keys: S3Keys<E>
  /** Adopt a container under another name. Default `<app>-seaweedfs`. */
  container?: string
}

export interface BuildConfig {
  /** Prisma config files, each generated with `prisma generate --config <file>`. */
  prisma?: string[]
  /**
   * The package.json script that compiles the app, run after `prisma
   * generate` — needed when `start` runs the compiled output (`node dist/…`),
   * as a create-basalt app's does.
   * @example 'build'
   */
  script?: string
  /** Frontend directory built with `<pm> --dir <web> build`. */
  web?: string
}

export interface MigrateConfig<E extends object = EnvShape> {
  /**
   * `prisma migrate deploy` with the root Prisma config — or, with
   * `{ config }`, with that plane's own `prisma.config.ts` (relative to the
   * checkout). With two planes, `prisma:sync` leaves the root config for
   * `prisma generate` only, so the central plane migrates through its own.
   * @example { config: 'prisma/prisma.config.ts' }
   */
  central?: boolean | { config: string }
  /** `<pm> basalt tenant:migrate` (or the given package.json script arguments). */
  tenants?: boolean | string[]
  /**
   * The app's own migration command, run in the checkout instead of
   * `central`/`tenants` (e.g. `['./node_modules/.bin/tsx', 'scripts/db.ts', 'deploy']`).
   */
  command?: string[]
  /**
   * Values that override the `.env` for the migration and the pre-migration
   * dump — e.g. URLs that name a container (`@globex-postgres:`) rewritten to
   * reach it from the host (`@127.0.0.1:`).
   */
  env?: (values: ReadonlyMap<EnvKey<E>, string>) => { [K in EnvKey<E>]?: string }
}

export interface BackupConfig<E extends object = EnvShape> {
  /**
   * Unsaid: the dump runs when something is migrated and there is a Postgres
   * to dump. `true`/`false` force it either way.
   */
  beforeMigrate?: boolean
  /**
   * Dumps kept; older ones are removed.
   * @default 10
   */
  keep?: number
  /**
   * Relative to the app directory. Unset, the dumps go to
   * `<stateDir>/backups` (0700): `/var/lib/basalt/<app>/backups` once
   * `install` ran — outside the checkout, so never in an image or a commit.
   * @default '<stateDir>/backups'
   */
  dir?: string
  /**
   * With external infra: the `.env` key holding the database URL.
   * @default 'DATABASE_URL'
   */
  urlKey?: EnvKey<E>
  /**
   * With external infra: the Postgres container to dump INSIDE (`docker exec`)
   * — the server's own pg_dump major, and no pg_dump needed on the host. The
   * user and database come from the URL at `urlKey`.
   */
  container?: string
  /**
   * Read every dump back (`pg_restore --list`, where it was made) before
   * migrating: a dump that does not read back stops the deploy. @default true
   */
  verify?: boolean
  /**
   * A copy of every dump off this server, to any S3 API (RFC 0011 F). The
   * keys name entries of `<stateDir>/deploy.env` (or the environment), never
   * values. A failed upload stops the deploy before migrating, unless
   * `required: false`.
   */
  offsite?: OffsiteConfig
}

export interface OffsiteConfig {
  /** e.g. `https://s3.eu-west-1.amazonaws.com`, `https://<account>.r2.cloudflarestorage.com`. */
  endpoint: string
  bucket: string
  /** Before `<app>/<file>`. @default '' */
  prefix?: string
  region?: string
  /** Key of deploy.env holding the access key id. */
  accessKey: string
  /** Key of deploy.env holding the secret. */
  secretKey: string
  /** @default true */
  required?: boolean
}

export type RuntimeConfig = Pm2Runtime | ComposeRuntime

/** A Docker Compose project, its images built per commit (RFC 0006 §13.2). */
export interface ComposeRuntime {
  kind: 'compose'
  /** The compose file, relative to the checkout. */
  file: string
  /** Built as `<tag>:<sha>`; each tag must start with the app name (C4). */
  images: ComposeImage[]
  /** What the proxy reaches on 127.0.0.1: the service and its published port. */
  upstream: { service: string; port: number }
  /** Compose interpolation values (never secrets: they are not in a 0600 file). */
  env: Record<string, string>
  /** Releases whose images are kept for a rollback without a rebuild. */
  keepImages: number
  /**
   * `.env` keys handed to compose for interpolation (`${KEY}` in the file) —
   * a service without `env_file` that still needs one value, a password among
   * them. In compose's environment only: never on a command line, never in a file.
   * @example ['MYAPP_REDIS_URL']
   */
  passEnv?: string[]
  /**
   * Containers this project does not own, connected to its networks before
   * `up` — creating the project first on a fresh server, so the first release
   * is healthy, not the second (RFC 0007 §4.3).
   * @example { 'myapp-postgres': ['data'], 'myapp-redis': ['data', 'sandbox'] }
   */
  attach?: Record<string, string[]>
  /** One-off commands before `up`, with this commit's images (RFC 0007 §4.4). */
  jobs?: ComposeJob[]
  /**
   * Zero-downtime releases (RFC 0012 phase 2): the upstream service runs in two
   * colours (`<service>-blue`/`-green`, from a generated override file) on unix
   * sockets; the proxy follows the `current.sock` link the deploy moves.
   */
  zeroDowntime?: boolean
  /** How long the previous colour keeps serving what it had after the switch. @default 10 */
  drainSeconds?: number
}

export interface ComposeJob {
  /** A service of the compose file; the job runs `docker compose run --rm --no-deps <service> …`. */
  service: string
  /** The command; default the service's own. */
  command?: string[]
  /**
   * Skip the job when this path (a glob, inside the service's container)
   * already exists — e.g. signatures already in a volume.
   * @example { exists: '/var/lib/clamav/main.c?d' }
   */
  once?: { exists: string }
}

export interface ComposeImage {
  tag: string
  dockerfile: string
  /** Build context, relative to the checkout. Default `.`. */
  context?: string
  /** The compose variable that receives `<tag>:<sha>`. */
  env: string
}

export interface Pm2Runtime {
  kind: 'pm2'
  /** Default `<app>-api`. Must start with `<app>-` (RFC 0006 §5, C4). */
  name?: string
  /** package.json script the process runs. */
  script: string
  port: number | 'auto'
  /** Ports never picked by `auto` (e.g. a port the proxy itself listens on). */
  avoid: number[]
  /**
   * Give the app its `env.file`: the process gets the file's path and a preload
   * that loads it inside the app's own processes only, so the values never reach
   * pm2's environment or `pm2 save`'s dump. Default true; `false` for an app that
   * loads its environment itself (and then gets only NODE_ENV, PORT and HOST).
   */
  loadEnv?: boolean
  /**
   * Zero-downtime releases (RFC 0012): the app listens on a unix socket, in two
   * colours; a release starts the idle one, checks it, then moves the proxy's
   * `current.sock` link to it. Needs apache() or caddy(), and install once.
   */
  zeroDowntime?: boolean
  /** How long the previous colour keeps serving what it had after the switch. @default 10 */
  drainSeconds?: number
  /**
   * Run the app as this system user, not as the deploy user (BK-U25). The
   * deploy user keeps the checkout, the `.env` and `env.privileged`; the app
   * user gets its own pm2, read access to the checkout and to the `.env`
   * (0640, its group) and nothing else — so the app can neither read the
   * privileged file nor change the code the deploy runs. The deploy drives
   * that pm2 through `sudo -u <user>`, which `install` allows.
   * @example 'acme'
   */
  user?: string
  /**
   * More Node servers of the same checkout, each its own pm2 process
   * `<app>-<name>` on its own fixed port (BK-019): a Next frontend beside the
   * API, say. Every release and every rollback restarts them with the main
   * process, and the health step checks each one's `health` path. The C1
   * preflight checks their ports, and `apache({ managed: false })` vhosts may
   * proxy to any of them. Not with `zeroDowntime` yet.
   * @example [{ name: 'web', script: 'start:web', port: 3100 }]
   */
  processes?: Pm2ExtraProcess[]
}

/** One more pm2 process of the app (BK-019). */
export interface Pm2ExtraProcess {
  /** pm2 runs it as `<app>-<name>`. Lowercase letters, digits and `-`. */
  name: string
  /** package.json script the process runs. */
  script: string
  /** The port it listens on; it gets it as PORT. A fixed number, not `auto`. */
  port: number
  /**
   * Path the health step asks for on `127.0.0.1:<port>` after a release or a
   * rollback; any 2xx or 3xx passes. `false` skips the check. @default '/'
   */
  health?: `/${string}` | false
}

/** The extra pm2 processes with their pm2 names (`<app>-<name>`). */
export const extraProcesses = (config: DeployConfig): Array<Pm2ExtraProcess & { processName: string }> =>
  config.runtime.kind === 'pm2' ? (config.runtime.processes ?? []).map((p) => ({ ...p, processName: `${config.app}-${p.name}` })) : []

export type ProxyConfig = ApacheProxy | CaddyProxy | NoProxy

/**
 * Caddy on the host (RFC 0007 §8): `install` writes `/etc/caddy/sites/<app>.caddy`
 * (imported by the main Caddyfile) and reloads after `caddy validate`; deploys
 * diff it and never rewrite it. TLS is Caddy's own: one certificate per host,
 * issued on first visit — for tenants, only once the app says the host is
 * theirs (`onDemandTls.ask`).
 */
export interface CaddyProxy {
  kind: 'caddy'
  /** Directory served at `/`, relative to the app directory. @default 'web/dist' */
  webRoot: string
  /** Path prefix proxied to the API (stripped). @default '/api' */
  apiPrefix: string
  /**
   * Issue certificates on demand, after asking the app (`GET <ask>?domain=<host>`
   * answering 200) — required for `tenants: 'subdomain'` and customer domains.
   * Caddy has one such endpoint per server: it lives in the main Caddyfile.
   * @example { ask: '/tls/allowed' }
   */
  onDemandTls?: { ask: `/${string}` }
  /** More Caddyfile appended to the site file, as is (another host of the app, special routes). */
  extra?: string
  /** `false`: the site file is the app's own — checked (imported, C1), never written. */
  managed?: boolean
  /** @default '/etc/caddy' */
  root?: string
}

export interface ApacheProxy {
  kind: 'apache'
  /**
   * `false`: the app writes its own vhosts (more than one site, special
   * rules). They are checked on every deploy — C2 (linked, not copied) and C1
   * (every ProxyPass to 127.0.0.1 targets the upstream port) — and never
   * rendered, diffed or written; `install` leaves Apache alone (§13.4).
   */
  managed?: boolean
  /** With `managed: false`: the vhost file names to check. */
  vhosts?: string[]
  /** File name under `sites-available/`. Default `<app>.conf`. */
  vhost?: string
  /** Directory served as the site's root, relative to the app directory. */
  webRoot: string
  /** Path prefix proxied to the API (stripped). */
  apiPrefix: string
  /** Let's Encrypt certificate name (`/etc/letsencrypt/live/<name>/`). Default: the domain. */
  certName?: string
  /** Default `/etc/apache2`. */
  root?: string
  /**
   * Response headers for everything the site serves — the web root included,
   * which the API's own security headers never reach. Merged over the
   * defaults ({@link APACHE_SECURITY_HEADERS}: HSTS, `nosniff`,
   * `X-Frame-Options: DENY`, `Referrer-Policy`); `false` drops one. Each is
   * set only when the response has none, so an API answer keeps its own.
   * No `Content-Security-Policy` by default — it depends on the frontend; add
   * yours here. Structured, not free-form: Apache configuration is root's.
   */
  headers?: Record<string, string | false>
}

/** Security headers every managed Apache site sends unless `proxy.headers` changes them. */
export const APACHE_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
})

export interface NoProxy {
  kind: 'none'
}

export interface HealthConfig {
  /**
   * Path on the API itself (without the proxy prefix).
   * @default '/health'
   * @example '/readyz'
   */
  path?: `/${string}`
  /**
   * How long the release may take to answer before it is rolled back.
   * @default 60
   */
  timeoutSeconds?: number
  /**
   * Also check `https://<domain><apiPrefix><path>` — what users reach.
   * @default true with a proxy
   */
  public?: boolean
}

/** The entries of an env record, without the keys a mapped type left `undefined`. */
export function definedEntries<T>(record: { readonly [key: string]: T | undefined } | undefined): [string, T][] {
  return Object.entries(record ?? {}).filter((entry): entry is [string, T] => entry[1] !== undefined)
}

// ── helpers used in deploy.config.ts ───────────────────────────────────────

/**
 * Types `deploy.config.ts`. With the app's env, every `.env` key the config
 * names is completed and checked (RFC 0007 §2.1):
 *
 * ```ts
 * import type { env } from './src/env.js'
 * export default defineDeploy<typeof env>({ … })
 * ```
 */
export function defineDeploy<E extends object = EnvShape>(config: NoInfer<DeployConfig<E>>): DeployConfig<E> {
  return config
}

export const secret = (bytes = 32): SecretSpec => ({ kind: 'secret', bytes })

export const ask = {
  secret: (prompt: string, options: { optional?: boolean } = {}): Question => ({
    kind: 'question', prompt, secret: true, optional: options.optional ?? false,
  }),
  text: (prompt: string, options: { optional?: boolean; default?: string } = {}): Question => ({
    kind: 'question', prompt, secret: false, optional: options.optional ?? false,
    ...(options.default === undefined ? {} : { default: options.default }),
  }),
}

export const pm2 = (options: { name?: string; script?: string; port?: number | 'auto'; avoid?: number[]; loadEnv?: boolean; zeroDowntime?: boolean; drainSeconds?: number; user?: string; processes?: Pm2ExtraProcess[] } = {}): Pm2Runtime => ({
  kind: 'pm2',
  ...(options.name === undefined ? {} : { name: options.name }),
  script: options.script ?? 'start',
  port: options.port ?? 'auto',
  avoid: options.avoid ?? [],
  ...(options.loadEnv === undefined ? {} : { loadEnv: options.loadEnv }),
  ...(options.zeroDowntime === undefined ? {} : { zeroDowntime: options.zeroDowntime }),
  ...(options.drainSeconds === undefined ? {} : { drainSeconds: options.drainSeconds }),
  ...(options.user === undefined ? {} : { user: options.user }),
  ...(options.processes === undefined ? {} : { processes: options.processes }),
})

export const caddy = (options: { webRoot?: string; apiPrefix?: string; onDemandTls?: { ask: `/${string}` }; extra?: string; managed?: boolean; root?: string } = {}): CaddyProxy => ({
  kind: 'caddy',
  webRoot: options.webRoot ?? 'web/dist',
  apiPrefix: options.apiPrefix ?? '/api',
  ...(options.onDemandTls ? { onDemandTls: options.onDemandTls } : {}),
  ...(options.extra === undefined ? {} : { extra: options.extra }),
  ...(options.managed === undefined ? {} : { managed: options.managed }),
  ...(options.root === undefined ? {} : { root: options.root }),
})

export const apache = (options: { vhost?: string; webRoot?: string; apiPrefix?: string; certName?: string; root?: string; managed?: boolean; vhosts?: string[]; headers?: Record<string, string | false> } = {}): ApacheProxy => ({
  kind: 'apache',
  ...(options.managed === undefined ? {} : { managed: options.managed }),
  ...(options.vhosts === undefined ? {} : { vhosts: options.vhosts }),
  ...(options.vhost === undefined ? {} : { vhost: options.vhost }),
  webRoot: options.webRoot ?? 'web/dist',
  apiPrefix: options.apiPrefix ?? '/api',
  ...(options.certName === undefined ? {} : { certName: options.certName }),
  ...(options.root === undefined ? {} : { root: options.root }),
  ...(options.headers === undefined ? {} : { headers: options.headers }),
})

export const compose = (options: {
  file: string
  images: ComposeImage[]
  upstream: { service: string; port: number }
  env?: Record<string, string>
  keepImages?: number
  attach?: Record<string, string[]>
  jobs?: ComposeJob[]
  passEnv?: string[]
  zeroDowntime?: boolean
  drainSeconds?: number
}): ComposeRuntime => ({
  kind: 'compose',
  file: options.file,
  images: options.images,
  upstream: options.upstream,
  env: options.env ?? {},
  keepImages: options.keepImages ?? 3,
  ...(options.attach ? { attach: options.attach } : {}),
  ...(options.zeroDowntime === undefined ? {} : { zeroDowntime: options.zeroDowntime }),
  ...(options.drainSeconds === undefined ? {} : { drainSeconds: options.drainSeconds }),
  ...(options.jobs ? { jobs: options.jobs } : {}),
  ...(options.passEnv ? { passEnv: options.passEnv } : {}),
})

export const none = (): NoProxy => ({ kind: 'none' })
export const external = <E extends object = EnvShape>(services: NoInfer<Omit<ExternalInfra<E>, 'kind'>> = {}): ExternalInfra<E> => ({ kind: 'external', ...services })

/** A bucket's name, whichever form it was given in. */
export const bucketName = (bucket: Bucket): string => (typeof bucket === 'string' ? bucket : bucket.name)

/** Pinned: a SeaweedFS upgrade is a decision, not a side effect of a deploy. */
export const SEAWEEDFS_IMAGE = 'chrislusf/seaweedfs:4.48'

/** What a config that still names MinIO is told (RFC 0010 §1). */
export const MINIO_REMOVED = 'minio was removed in @basaltkit/deploy 0.6: MinIO\'s community edition is archived (no images, no fixes). '
  + 'Use seaweedfs: { … } in dockerInfra(), or s3: { … } in external() for a store you run yourself — moving the data: the README, "Moving off MinIO"'

export const DEFAULT_S3_KEYS = { endpoint: 'S3_ENDPOINT', accessKey: 'S3_ACCESS_KEY', secretKey: 'S3_SECRET_KEY' } as const

export interface DockerInfraOptions<E extends object = EnvShape> {
  project?: string
  access?: 'host' | 'containers'
  postgres?: Partial<PostgresService<E>> | false
  redis?: Partial<RedisService<E>> | false
  seaweedfs?: Partial<SeaweedfsService<E>> | false
}

/**
 * Dedicated containers on 127.0.0.1 for this app only. Names are fixed by the
 * app label — `<app>-pg`, `<app>-redis`, `<app>-seaweedfs` — so a server that
 * already runs them (created by hand or by an older script) is adopted, not
 * duplicated.
 */
export function dockerInfra<E extends object = EnvShape>(app: string, options: NoInfer<DockerInfraOptions<E>> = {}): DockerInfra<E> {
  if ('minio' in options) throw new DeployConfigError([MINIO_REMOVED])
  const infra: DockerInfra<E> = { kind: 'docker', ...(options.project ? { project: options.project } : {}), ...(options.access ? { access: options.access } : {}) }
  if (options.postgres !== false) {
    infra.postgres = {
      image: 'postgres:16', port: 'auto', user: app, database: app, urlKey: 'DATABASE_URL' as EnvKey<E>, urlParams: {},
      ...options.postgres,
    }
  }
  if (options.redis !== false) {
    infra.redis = { image: 'redis:7-alpine', port: 'auto', urlKey: 'REDIS_URL' as EnvKey<E>, ...options.redis }
  }
  if (options.seaweedfs !== false && options.seaweedfs !== undefined) {
    infra.seaweedfs = {
      image: SEAWEEDFS_IMAGE, port: 'auto', buckets: [],
      keys: { ...DEFAULT_S3_KEYS } as S3Keys<E>,
      ...options.seaweedfs,
    }
  }
  return infra
}

// ── validation and server-local overrides ──────────────────────────────────

export const APP_NAME = /^[a-z][a-z0-9-]{1,30}$/
/** `once.exists`: an absolute path with glob characters, nothing a shell would treat as syntax. */
export const ONCE_GLOB = /^\/[A-Za-z0-9._/*?[\]-]+$/
/** A git remote name: never an option (`-…`), never a URL or a path. */
export const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * `git check-ref-format --branch`, narrowed to the characters a branch name
 * needs — and never a leading `-`, which git would read as an option
 * (`--upload-pack=…` runs a command).
 */
export function isBranchName(name: unknown): boolean {
  if (typeof name !== 'string' || name.length === 0 || name.length > 200) return false
  if (!/^[A-Za-z0-9._/+-]+$/.test(name)) return false
  if (/^[-/.]/.test(name) || /[/.]$/.test(name) || name.endsWith('.lock')) return false
  return !/\.\.|\/\/|\/\.|\.lock\//.test(name)
}

/** A relative path that stays inside its base: no absolute path, no `..`, no empty segment. */
export function isInsidePath(path: unknown): boolean {
  if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('\0')) return false
  return path.replace(/\/$/, '').split('/').every((segment) => segment !== '' && segment !== '..')
}

export const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export class DeployConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`deploy.config.ts:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    this.name = 'DeployConfigError'
  }
}

/** The PM2 process name (`<app>-api` by default). Compose names its own containers. */
export const processName = (config: DeployConfig) =>
  config.runtime.kind === 'pm2' ? (config.runtime.name ?? `${config.app}-api`) : config.app
export const vhostName = (config: DeployConfig) =>
  config.proxy?.kind === 'apache' ? (config.proxy.vhost ?? `${config.app}.conf`) : undefined

/** `pm2({ processes })` (BK-019): names, scripts, ports and health paths. */
function processesProblems(config: DeployConfig, main: string): string[] {
  if (config.runtime.kind !== 'pm2' || config.runtime.processes === undefined) return []
  const runtime = config.runtime
  const processes: unknown = runtime.processes
  if (!Array.isArray(processes)) return ['runtime.processes must be a list']
  const problems: string[] = []
  if (runtime.zeroDowntime && processes.length > 0) problems.push('runtime.processes with zeroDowntime is not supported yet: only the main process has colours')
  const names = new Set<string>()
  const ports = new Set<number>(typeof runtime.port === 'number' ? [runtime.port] : [])
  for (const entry of processes as Array<Partial<Pm2ExtraProcess>>) {
    const label = `runtime.processes "${String(entry?.name)}"`
    if (typeof entry?.name !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(entry.name)) {
      problems.push(`${label}: name is lowercase letters, digits and -, starting with a letter`)
      continue
    }
    if (`${config.app}-${entry.name}` === main) problems.push(`${label}: ${main} is already the main process`)
    if (names.has(entry.name)) problems.push(`${label}: each name once`)
    names.add(entry.name)
    if (typeof entry.script !== 'string' || entry.script.trim() === '') problems.push(`${label}: script names a package.json script`)
    if (typeof entry.port !== 'number' || !Number.isInteger(entry.port) || entry.port < 1 || entry.port > 65535) problems.push(`${label}: port is a port number`)
    else if (ports.has(entry.port)) problems.push(`${label}: port ${entry.port} is already another process's`)
    else if (runtime.avoid.includes(entry.port)) problems.push(`${label}: port ${entry.port} is in runtime.avoid`)
    else ports.add(entry.port)
    const health: unknown = entry.health
    if (health !== undefined && health !== false && (typeof health !== 'string' || !/^\/[^\s]*$/.test(health))) problems.push(`${label}: health is a path starting with / (or false)`)
  }
  return problems
}

export function validateConfig<E extends object = EnvShape>(typed: DeployConfig<E>): DeployConfig<E> {
  // The checks read keys as plain strings; the app's key types are for the editor.
  const config = typed as unknown as DeployConfig
  const problems: string[] = []
  if (!APP_NAME.test(config.app)) problems.push(`app "${config.app}" must match ${APP_NAME}`)
  if (!DOMAIN.test(config.domain)) problems.push(`domain "${config.domain}" is not a lowercase host name`)
  if (config.branch !== undefined && !isBranchName(config.branch)) problems.push(`branch "${String(config.branch)}" is not a plain git branch name (no leading "-", no "..", letters, digits, . _ / + - only)`)
  if (config.remote !== undefined && !REMOTE_NAME.test(config.remote)) problems.push(`remote "${String(config.remote)}" is not a git remote name (${REMOTE_NAME})`)
  // C4: the deploy only ever names what carries the app's label. `pm2 restart
  // all` once was one keystroke away from a production app that is not ours.
  if (config.runtime.kind === 'pm2') {
    const name = processName(config)
    if (!name.startsWith(`${config.app}-`)) problems.push(`runtime.name "${name}" must start with "${config.app}-" — the deploy only touches what the app owns`)
    if (!/^[a-z0-9-]+$/.test(name)) problems.push(`runtime.name "${name}" may only use a-z, 0-9 and -`)
    const loadEnv = (config.runtime as { loadEnv?: unknown }).loadEnv
    if (loadEnv !== undefined && typeof loadEnv !== 'boolean') problems.push('runtime.loadEnv must be true or false')
    problems.push(...processesProblems(config, name))
  } else {
    const rt = config.runtime
    if (rt.images.length === 0) problems.push('runtime.images: at least one image')
    for (const image of rt.images) {
      // C4: an image tag outside the app's name could prune another app's images.
      if (image.tag !== config.app && !image.tag.startsWith(`${config.app}-`)) problems.push(`runtime image "${image.tag}" must be "${config.app}" or start with "${config.app}-" — the deploy only touches what the app owns`)
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(image.tag)) problems.push(`runtime image "${image.tag}" is not a plain image name (no registry, no tag)`)
      if (!/^[A-Z_][A-Z0-9_]*$/.test(image.env)) problems.push(`runtime image env "${image.env}" is not a variable name`)
    }
    if (new Set(rt.images.map((i) => i.tag)).size !== rt.images.length) problems.push('runtime.images: each tag once')
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(rt.upstream.service)) problems.push(`runtime.upstream.service "${rt.upstream.service}" is not a compose service name`)
    if (!Number.isInteger(rt.upstream.port) || rt.upstream.port < 1 || rt.upstream.port > 65535) problems.push('runtime.upstream.port must be a port number')
    if (!Number.isInteger(rt.keepImages) || rt.keepImages < 1) problems.push('runtime.keepImages must be a whole number ≥ 1')
    for (const key of Object.keys(rt.env)) if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) problems.push(`runtime.env key "${key}" is not a variable name`)
    for (const job of rt.jobs ?? []) {
      if (job.once && !ONCE_GLOB.test(job.once.exists)) problems.push(`runtime.jobs ${job.service}: once.exists "${job.once.exists}" must be an absolute path pattern (letters, digits, . _ / - and * ? [ ])`)
    }
  }
  if (config.proxy?.kind === 'apache' && config.proxy.managed === false) {
    const vhosts = config.proxy.vhosts ?? []
    if (vhosts.length === 0) problems.push('proxy.vhosts: name the vhost files to check when managed is false')
    for (const v of vhosts) if (!/^[a-z0-9.-]+\.conf$/.test(v)) problems.push(`proxy.vhosts "${v}" must be a plain *.conf file name`)
  }
  for (const hook of [...(config.hooks?.infra ?? []), ...(config.hooks?.verify ?? [])]) {
    if (!Array.isArray(hook) || hook.length === 0 || hook.some((part) => typeof part !== 'string')) problems.push('hooks: each hook is a non-empty array of strings (a command and its arguments)')
  }
  if (config.migrate?.command && config.migrate.command.length === 0) problems.push('migrate.command must not be empty')
  const central = config.migrate?.central
  if (typeof central === 'object' && (central === null || !isPrismaConfigPath(central.config))) {
    problems.push('migrate.central.config must be a prisma config file inside the checkout, such as prisma/prisma.config.ts')
  }
  const vhost = vhostName(config)
  const vhostProblem = vhost !== undefined && config.proxy?.kind === 'apache' && config.proxy.managed !== false ? vhostFileProblem(config.app, vhost) : undefined
  if (vhostProblem) problems.push(`proxy.vhost "${vhost}" ${vhostProblem}`)
  const keys = [
    ...Object.keys(config.env.fixed ?? {}),
    ...Object.keys(config.env.generate ?? {}),
    ...Object.keys(config.env.ask ?? {}),
  ]
  for (const key of keys) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) problems.push(`env key "${key}" is not a valid variable name`)
  for (const key of config.env.forbid ?? []) {
    if (keys.includes(key)) problems.push(`env key "${key}" is both forbidden and set`)
  }
  const privileged = config.env.privileged
  if (privileged) {
    if (!Array.isArray(privileged.keys) || privileged.keys.length === 0) problems.push('env.privileged.keys must name at least one key')
    for (const key of privileged.keys ?? []) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) problems.push(`env.privileged key "${key}" is not a valid variable name`)
      if ((config.env.forbid ?? []).includes(key)) problems.push(`env key "${key}" is both forbidden and privileged`)
      if (config.runtime.kind === 'compose' && (config.runtime.passEnv ?? []).includes(key)) problems.push(`env key "${key}" is privileged: compose({ passEnv }) would hand it to the app's containers`)
    }
    if (new Set(privileged.keys ?? []).size !== (privileged.keys ?? []).length) problems.push('env.privileged.keys names a key twice')
    if (privileged.file !== undefined && (!privileged.file.startsWith('/') || privileged.file.endsWith('/'))) problems.push(`env.privileged.file "${privileged.file}" must be an absolute file path`)
  }
  if (config.infra && 'minio' in config.infra) problems.push(MINIO_REMOVED)
  const services = config.infra?.kind === 'external' ? config.infra : undefined
  const buckets = [...(services?.s3?.buckets ?? []), ...(config.infra?.kind === 'docker' ? config.infra.seaweedfs?.buckets ?? [] : [])]
  for (const bucket of buckets) {
    if (!/^[a-z0-9][a-z0-9.-]{2,62}$/.test(bucketName(bucket))) problems.push(`bucket "${bucketName(bucket)}" is not a valid S3 bucket name`)
    if (typeof bucket === 'object' && bucket.expireDays !== undefined && (!Number.isInteger(bucket.expireDays) || bucket.expireDays < 1)) {
      problems.push(`bucket "${bucket.name}": expireDays must be a whole number ≥ 1`)
    }
  }
  const hostEndpoint = services?.s3?.hostEndpoint
  if (hostEndpoint !== undefined && !/^https?:\/\/[^/\s]+\/?$/.test(hostEndpoint)) problems.push(`s3.hostEndpoint "${hostEndpoint}" must be http(s)://host[:port]`)
  const containers = [
    services?.postgres?.container, services?.redis?.container,
    ...(config.infra?.kind === 'docker' ? [config.infra.postgres?.container, config.infra.redis?.container, config.infra.seaweedfs?.container] : []),
  ]
  for (const container of containers) {
    if (container !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) problems.push(`container "${container}" is not a container name`)
  }
  if (config.infra?.kind === 'docker' && config.infra.project !== undefined && !/^[a-z0-9][a-z0-9_-]*$/.test(config.infra.project)) {
    problems.push(`infra.project "${config.infra.project}" is not a compose project name`)
  }
  if (config.infra?.kind === 'docker' && (config.infra.project ?? config.app) === config.app && config.runtime.kind === 'compose') {
    problems.push(`infra.project "${config.app}" is the runtime's compose project too: the two would remove each other's containers as orphans — use "${config.app}-infra"`)
  }
  const role = services?.postgres?.appRole ?? (config.infra?.kind === 'docker' ? config.infra.postgres?.appRole : undefined)
  if (role && !/^[a-z_][a-z0-9_]{0,62}$/.test(role.name)) problems.push(`appRole "${role.name}" must be a lowercase Postgres identifier`)
  if (config.backup?.keep !== undefined && (!Number.isInteger(config.backup.keep) || config.backup.keep < 1)) {
    problems.push('backup.keep must be a whole number ≥ 1')
  }
  if (config.backup?.dir !== undefined && !isInsidePath(config.backup.dir)) {
    problems.push(`backup.dir "${config.backup.dir}" must be a path inside the checkout (relative, no "..")`)
  }
  if (config.backup?.container !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(config.backup.container)) {
    problems.push(`backup.container "${config.backup.container}" is not a container name`)
  }
  // What install writes, as root, into Apache/Caddy configuration and hands to
  // the app user: checked here and again by install on the plan (trust.ts).
  if (config.proxy?.kind === 'apache' || config.proxy?.kind === 'caddy') {
    const proxy = config.proxy
    // Unmanaged: root writes nothing from these two, so nothing to hold them to.
    const managed = proxy.managed !== false
    if (managed && !isWebRoot(proxy.webRoot)) problems.push(`proxy.webRoot "${String(proxy.webRoot)}" must be a directory inside the checkout (relative; letters, digits, . _ -; no dot directories, not the checkout itself)`)
    if (managed && !isApiPrefix(proxy.apiPrefix)) problems.push(`proxy.apiPrefix "${String(proxy.apiPrefix)}" must be a URL path such as /api, or '' when the whole host is the API`)
    // '' serves no web root: a frontend built for this host would never be served.
    if (managed && proxy.apiPrefix === '' && config.build?.web !== undefined) problems.push(`proxy.apiPrefix '' makes ${config.domain} API only (no web root), but build.web builds "${config.build.web}" for it: remove build.web, or serve the web under the API with apiPrefix '/api'`)
    if (proxy.root !== undefined && !isConfigRoot(proxy.root)) problems.push(`proxy.root "${String(proxy.root)}" must be an absolute directory such as ${proxy.kind === 'apache' ? '/etc/apache2' : '/etc/caddy'}`)
    if (proxy.kind === 'apache' && proxy.certName !== undefined && !CERT_NAME.test(proxy.certName)) problems.push(`proxy.certName "${proxy.certName}" is not a certificate name`)
    const headers = proxy.kind === 'apache' && proxy.headers !== undefined ? apacheHeadersProblem(proxy.headers) : undefined
    if (headers) problems.push(`proxy.headers ${headers}`)
    if (proxy.kind === 'caddy' && proxy.onDemandTls && !ASK_PATH.test(proxy.onDemandTls.ask)) problems.push(`proxy.onDemandTls.ask "${proxy.onDemandTls.ask}" must be a URL path such as /tls/allowed`)
    const extra = proxy.kind === 'caddy' && proxy.extra !== undefined ? caddyExtraProblem(proxy.extra) : undefined
    if (extra) problems.push(`proxy.extra ${extra}`)
  }
  for (const file of [config.env.file ?? '.env', ...(config.env.mirror ?? [])]) {
    const problem = typeof file === 'string' ? envLocationProblem(config.app, file) : 'must be a string'
    if (problem) problems.push(`env file ${problem}`)
  }
  // Root installs these from the plan: a name is never an option, never shell syntax.
  if (config.system?.packages !== undefined) problems.push(...systemPackageProblems(config.system.packages, 'system.packages'))
  if (config.proxy?.kind === 'caddy' && config.tenants === 'subdomain' && !config.proxy.onDemandTls) {
    problems.push(`tenants: 'subdomain' behind caddy() needs onDemandTls: { ask: '/…' } — a certificate per tenant host, issued only for hosts the app vouches for`)
  }
  problems.push(...notifyProblems(config.notify))
  const offsite = config.backup?.offsite
  if (offsite) {
    const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
    let endpoint: URL | undefined
    try { endpoint = new URL(offsite.endpoint) } catch { endpoint = undefined }
    if (!endpoint || (endpoint.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(endpoint.hostname))) problems.push('backup.offsite.endpoint must be an https:// URL (or http:// to 127.0.0.1)')
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(String(offsite.bucket))) problems.push('backup.offsite.bucket is not a bucket name')
    if (offsite.prefix !== undefined && !/^[A-Za-z0-9!_.*'()/-]{0,200}$/.test(offsite.prefix)) problems.push('backup.offsite.prefix uses letters, digits and / ! _ . * \' ( ) - only')
    for (const key of ['accessKey', 'secretKey'] as const) if (!KEY.test(String(offsite[key]))) problems.push(`backup.offsite.${key} names a key of deploy.env, never the value itself`)
  }
  problems.push(...policyProblems(config.policy))
  if (config.runtime.kind === 'pm2' && config.runtime.user !== undefined) {
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(config.runtime.user) || config.runtime.user === 'root') problems.push(`runtime.user "${config.runtime.user}" must be a login name, not root`)
    if (config.runtime.zeroDowntime) problems.push('runtime.user with zeroDowntime is not supported yet: the socket directory is the deploy user\'s')
    if (config.runtime.loadEnv === false) problems.push('runtime.user needs loadEnv (the default): the app user reads the .env through it')
  }
  if (config.runtime.zeroDowntime) {
    if (config.proxy?.kind !== 'apache' && config.proxy?.kind !== 'caddy') problems.push('runtime.zeroDowntime needs a proxy (apache() or caddy()): the proxy follows the socket link the deploy moves')
    if (config.proxy?.kind === 'caddy' && config.proxy.onDemandTls) problems.push("runtime.zeroDowntime with caddy({ onDemandTls }) is not supported yet: Caddy's ask endpoint needs the TCP port (RFC 0012 §3)")
    const drain = config.runtime.drainSeconds
    if (drain !== undefined && (!Number.isInteger(drain) || drain < 0 || drain > 300)) problems.push('runtime.drainSeconds is a whole number of seconds, 0–300')
  }
  if (problems.length > 0) throw new DeployConfigError(problems)
  return typed
}

/**
 * `/etc/basalt/<app>.json` — what is true of ONE server and so cannot be
 * committed: a port taken there by something else, a branch it tracks. Data
 * only; functions stay in deploy.config.ts.
 */
export interface ServerOverrides {
  domain?: string
  branch?: string
  port?: number
  infra?: { postgres?: { port?: number }; redis?: { port?: number }; seaweedfs?: { port?: number } }
}

export function applyOverrides(config: DeployConfig, overrides: ServerOverrides): DeployConfig {
  const next: DeployConfig = { ...config }
  if (overrides.domain !== undefined) next.domain = overrides.domain
  if (overrides.branch !== undefined) next.branch = overrides.branch
  if (overrides.port !== undefined) {
    next.runtime = config.runtime.kind === 'pm2'
      ? { ...config.runtime, port: overrides.port }
      : { ...config.runtime, upstream: { ...config.runtime.upstream, port: overrides.port } }
  }
  if (overrides.infra && config.infra?.kind === 'docker') {
    const infra: DockerInfra = { ...config.infra }
    const o = overrides.infra
    if (infra.postgres && o.postgres?.port !== undefined) infra.postgres = { ...infra.postgres, port: o.postgres.port }
    if (infra.redis && o.redis?.port !== undefined) infra.redis = { ...infra.redis, port: o.redis.port }
    if (infra.seaweedfs && o.seaweedfs?.port !== undefined) infra.seaweedfs = { ...infra.seaweedfs, port: o.seaweedfs.port }
    next.infra = infra
  }
  return next
}

export function parseOverrides(text: string, path: string): ServerOverrides {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new DeployConfigError([`${path} is not valid JSON: ${(error as Error).message}`])
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DeployConfigError([`${path} must be a JSON object`])
  }
  const known = new Set(['domain', 'branch', 'port', 'infra'])
  const unknown = Object.keys(value).filter((key) => !known.has(key))
  if (unknown.length > 0) throw new DeployConfigError([`${path}: unknown keys ${unknown.join(', ')} (known: ${[...known].join(', ')})`])
  return value as ServerOverrides
}

/** A Prisma config file inside the checkout: relative, no dot segments, `*.ts` / `*.js` / `*.mjs` / `*.cjs` / `*.mts` / `*.cts`. */
export function isPrismaConfigPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 200 || value.startsWith('/')) return false
  const segments = value.split('/')
  if (!segments.every((segment) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(segment) && segment !== '..')) return false
  return /\.(c|m)?(t|j)s$/.test(value)
}
