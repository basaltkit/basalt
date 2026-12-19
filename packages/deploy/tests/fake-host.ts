import type { DeployConfig } from '../src/config.js'
import type { DeployContext } from '../src/context.js'
import type { ExecOptions, ExecResult, FileRange, Host, LogHandle, TlsCertificate } from '../src/host.js'

interface Owner { uid?: number; gid?: number }
type Node = ({ kind: 'file'; content: string; mode: number } | { kind: 'symlink'; target: string } | { kind: 'dir'; mode?: number }) & Owner

export interface Call {
  command: string
  args: string[]
  options: ExecOptions
}

type Handler = (call: Call) => ExecResult | undefined | Promise<ExecResult | undefined>

export const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' })
export const fail = (stderr = 'failed', code = 1): ExecResult => ({ code, stdout: '', stderr })

/**
 * A server in memory: files, processes (via handlers), a clock, a terminal.
 * Every command is recorded; everything printed is kept in `printed`, so a
 * test can assert that no secret ever reached the screen.
 */
export class FakeHost implements Host {
  files = new Map<string, Node>()
  calls: Call[] = []
  printed: string[] = []
  answers: string[] = []
  prompts: string[] = []
  confirmations: boolean[] = []
  handlers: Handler[] = []
  certificates = new Map<string, TlsCertificate | { error: string }>()
  http: (url: string, host?: string, socketPath?: string) => { status: number } | { error: string } = () => ({ status: 200 })
  /** Every `httpRequest`, and what answers it (an S3 store, by default an empty 200). */
  requests: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = []
  respond: (request: { url: string; method: string; headers: Record<string, string>; body: string }) => { status: number; body?: string } | { error: string } = () => ({ status: 200 })
  env: Record<string, string | undefined> = { USER: 'deployer' }
  userId = 1000
  tty = false
  clock = new Date('2026-10-11T12:00:00Z').getTime()
  /** The owner of files and directories that do not name one: the app user. */
  defaultUid = 1000
  processId = 4100
  name = 'server-1'
  /** Pids that run on this host; the deploy's own is always among them. */
  alive = new Set<number>([4100])
  signalListeners: Array<(signal: string) => void> = []
  private counter = 0

  out = {
    step: (t: string) => { this.printed.push(`STEP ${t}`) },
    info: (m: string) => { this.printed.push(`INFO ${m}`) },
    ok: (m: string) => { this.printed.push(`OK ${m}`) },
    warn: (m: string) => { this.printed.push(`WARN ${m}`) },
    error: (m: string) => { this.printed.push(`ERROR ${m}`) },
  }

  /** Handlers are tried in the order they were added: register the specific ones first. */
  on(handler: Handler): this {
    this.handlers.push(handler)
    return this
  }

  /** Every printed line, joined — for "never contains" assertions. */
  get transcript(): string {
    return this.printed.join('\n')
  }

  commands(command?: string): string[] {
    return this.calls.filter((c) => command === undefined || c.command === command).map((c) => [c.command, ...c.args].join(' '))
  }

  file(path: string): string | undefined {
    const node = this.files.get(path)
    return node?.kind === 'file' ? node.content : undefined
  }

  mode(path: string): number | undefined {
    const node = this.files.get(path)
    return node?.kind === 'file' ? node.mode : undefined
  }

  put(path: string, content: string, mode = 0o644, owner: Owner = {}): this {
    this.files.set(path, { kind: 'file', content, mode, ...owner })
    return this
  }

  /** A directory with an owner and mode (for the checks that read them). */
  dir(path: string, mode = 0o755, owner: Owner = {}): this {
    this.files.set(path, { kind: 'dir', mode, ...owner })
    return this
  }

  async exec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
    const call = { command, args, options }
    this.calls.push(call)
    for (const handler of this.handlers) {
      const result = await handler(call)
      if (result) {
        if (options.stdoutFile) this.put(options.stdoutFile, result.stdout, 0o600)
        // A streamed child's output reaches the sink (JSON mode), as a pipe would hand it over.
        if (options.stream && options.onOutput) {
          if (result.stdout) options.onOutput(result.stdout, 'stdout')
          if (result.stderr) options.onOutput(result.stderr, 'stderr')
          return { code: result.code, stdout: '', stderr: '' }
        }
        return result
      }
    }
    // A dump reads back unless a test says otherwise (RFC 0011 F verifies every dump).
    if ((command === 'pg_restore' || (command === 'docker' && args.includes('pg_restore'))) && args.includes('--list')) return { code: 0, stdout: PG_RESTORE_LIST, stderr: '' }
    return fail(`fake: no handler for ${command} ${args.join(' ')}`, 127)
  }

  async readFile(path: string) { return this.file(path) }
  async writeFile(path: string, content: string, mode = 0o644) { this.put(path, content, mode, this.userId === 0 ? { uid: 0, gid: 0 } : {}) }
  async copyFile(from: string, to: string, mode?: number) {
    const content = this.file(from)
    if (content === undefined) throw new Error(`ENOENT ${from}`)
    this.put(to, content, mode ?? this.mode(from) ?? 0o644)
  }
  async exists(path: string) { return this.files.has(path) }
  async stat(path: string) {
    const node = this.files.get(path)
    if (!node) return undefined
    const mode = node.kind === 'file' ? node.mode : node.kind === 'dir' ? (node.mode ?? 0o755) : 0o777
    return { kind: node.kind, size: node.kind === 'file' ? node.content.length : 0, mode, uid: node.uid ?? this.defaultUid, gid: node.gid ?? node.uid ?? this.defaultUid }
  }
  async realpath(path: string) {
    let current = path
    for (let hops = 0; hops < 40; hops++) {
      const node = this.files.get(current)
      if (!node) return undefined
      if (node.kind !== 'symlink') return current
      current = node.target.startsWith('/') ? node.target : `${current.slice(0, current.lastIndexOf('/'))}/${node.target}`
    }
    return undefined
  }
  async readPlainFile(path: string, maxBytes: number) {
    const node = this.files.get(path)
    if (!node) throw new Error(`ENOENT ${path}`)
    if (node.kind === 'symlink') throw new Error(`${path} is a symbolic link — refused, never followed`)
    if (node.kind !== 'file') throw new Error(`${path} is not a regular file`)
    if (node.content.length > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`)
    return node.content
  }
  owned: Array<{ path: string; uid: number; gid: number; mode: number }> = []
  /** Paths with more than one hard link (only `secureOwner` looks). */
  hardLinked = new Set<string>()
  async secureOwner(path: string, owner: { uid: number; gid: number; mode: number; kind: 'file' | 'dir' }) {
    const node = this.files.get(path)
    if (!node) throw new Error(`ENOENT ${path}`)
    if (node.kind === 'symlink') throw new Error(`${path} is a symbolic link — refused, never followed`)
    if (node.kind !== owner.kind) throw new Error(`${path} is not a ${owner.kind === 'dir' ? 'directory' : 'regular file'}`)
    if (this.hardLinked.has(path)) throw new Error(`${path} has 2 hard links`)
    node.uid = owner.uid
    node.gid = owner.gid
    node.mode = owner.mode
    this.owned.push({ path, uid: owner.uid, gid: owner.gid, mode: owner.mode })
  }
  async chmod(path: string, mode: number) {
    const node = this.files.get(path)
    if (!node) throw new Error(`ENOENT ${path}`)
    if (node.kind !== 'symlink') node.mode = mode
  }
  async readlink(path: string) {
    const node = this.files.get(path)
    return node?.kind === 'symlink' ? node.target : undefined
  }
  async symlink(target: string, path: string) { this.files.set(path, { kind: 'symlink', target }) }
  async rename(from: string, to: string) {
    const node = this.files.get(from)
    if (!node) throw new Error(`ENOENT ${from}`)
    this.files.set(to, node)
    this.files.delete(from)
  }
  async mkdir(path: string, mode?: number) {
    if (!this.files.has(path)) this.files.set(path, { kind: 'dir', ...(mode === undefined ? {} : { mode }), ...(this.userId === 0 ? { uid: 0, gid: 0 } : {}) })
  }
  async remove(path: string) { this.files.delete(path) }
  async removeFile(path: string) {
    if (this.files.get(path)?.kind === 'dir') throw new Error(`EISDIR ${path}`)
    this.files.delete(path)
  }
  async list(dir: string) {
    const prefix = `${dir}/`
    // Like readdir: files and subdirectories (a directory exists when a file is under it).
    return [...new Set([...this.files.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length).split('/')[0] as string))]
  }
  async prompt(question: string) {
    this.prompts.push(question)
    return this.answers.shift()
  }
  async confirm(question: string) {
    this.prompts.push(question)
    return this.confirmations.shift() ?? false
  }
  randomHex(bytes: number) {
    this.counter++
    return this.counter.toString(16).padStart(bytes * 2, 'a')
  }
  now() { return new Date(this.clock) }
  async sleep(ms: number) { this.clock += ms }
  async tlsCertificate(servername: string) {
    return this.certificates.get(servername) ?? this.certificates.get('*') ?? { error: 'getaddrinfo ENOTFOUND' }
  }
  async httpGet(url: string, options: { host?: string; socketPath?: string } = {}) { return this.http(url, options.host, options.socketPath) }
  async httpRequest(url: string, options: { method: string; headers?: Record<string, string>; body?: string; bodyFile?: string }) {
    const request = { url, method: options.method, headers: options.headers ?? {}, body: options.bodyFile ? this.file(options.bodyFile) ?? '' : options.body ?? '' }
    this.requests.push(request)
    const answer = this.respond(request)
    return 'error' in answer ? answer : { status: answer.status, body: answer.body ?? '' }
  }
  uid() { return this.userId }
  pid() { return this.processId }
  hostname() { return this.name }
  processAlive(pid: number) { return this.alive.has(pid) }
  async appendFile(path: string, content: string, mode: number) {
    this.put(path, (this.file(path) ?? '') + content, this.mode(path) ?? mode)
  }
  async createExclusive(path: string, content: string, mode: number) {
    if (this.files.has(path)) return false
    this.put(path, content, mode)
    return true
  }
  onSignal(listener: (signal: string) => void) {
    this.signalListeners.push(listener)
    return () => { this.signalListeners = this.signalListeners.filter((l) => l !== listener) }
  }
  /** Delivers a signal as the terminal would (the first one reaches the listeners). */
  signal(name = 'SIGINT') { for (const listener of [...this.signalListeners]) listener(name) }
  interactive() { return this.tty }

  // ── the machine protocol's optional members (RFC 0008) ──
  async createLog(path: string, mode: number): Promise<LogHandle> {
    if (this.files.has(path)) throw new Error(`EEXIST ${path}`)
    if (!this.files.has(path.slice(0, path.lastIndexOf('/')))) throw new Error(`ENOENT ${path}`)
    this.put(path, '', mode)
    const node = this.files.get(path) as { kind: 'file'; content: string }
    return { append: (text) => { node.content += text }, close: () => { this.closedLogs.push(path) } }
  }
  closedLogs: string[] = []
  async readFileRange(path: string, offset: number, length: number): Promise<FileRange> {
    const node = this.files.get(path)
    if (!node) throw new Error(`ENOENT ${path}`)
    if (node.kind === 'symlink') throw new Error(`${path} is a symbolic link — refused, never followed`)
    if (node.kind !== 'file') throw new Error(`${path} is not a regular file`)
    const bytes = Buffer.from(node.content, 'utf8')
    return { data: bytes.subarray(offset, offset + length), size: bytes.length, uid: node.uid ?? this.defaultUid, mode: node.mode }
  }
  detached: Array<{ command: string; args: string[]; cwd: string; env: Record<string, string | undefined>; stdin: string; stdout: LogHandle }> = []
  /** What a detached child does with its run log (write events), by default nothing. */
  onDetached: (call: FakeHost['detached'][number]) => number | void = () => undefined
  async spawnDetached(command: string, args: string[], options: { cwd: string; env: Record<string, string | undefined>; stdin: string; stdout: LogHandle }) {
    const call = { command, args, ...options }
    this.detached.push(call)
    return { pid: this.onDetached(call) ?? 5100 }
  }
  killed: Array<{ pid: number; signal: string }> = []
  kill(pid: number, signal: 'SIGTERM') { this.killed.push({ pid, signal }) }
  cmdlines = new Map<number, string[]>()
  async processCmdline(pid: number) { return this.cmdlines.get(pid) }
}

export const DIR = '/srv/acme'

export function acmeConfig(overrides: Partial<DeployConfig> = {}): DeployConfig {
  return {
    app: 'acme',
    domain: 'acme.example.com',
    tenants: 'subdomain',
    branch: 'master',
    env: {
      schema: 'src/env.ts',
      fixed: { NODE_ENV: 'production', HOST: '127.0.0.1' },
      generate: { APP_SECRET: { kind: 'secret', bytes: 32 } },
      ask: {
        MAILER_URL: { kind: 'question', prompt: 'SMTP URL', secret: true, optional: true },
        PAYCO_SECRET_TOKEN: { kind: 'question', prompt: 'PayCo token', secret: true, optional: false },
      },
      derive: ({ domain }) => ({ PAYCO_CALLBACK_URL: `https://${domain}/api/webhooks/payco` }),
      forbid: ['PAYCO_FAKE'],
    },
    infra: { kind: 'external' },
    build: { prisma: ['prisma.config.ts'], web: 'web' },
    migrate: { central: true, tenants: true },
    runtime: { kind: 'pm2', script: 'start', port: 'auto', avoid: [3000, 3001] },
    proxy: { kind: 'apache', webRoot: 'web/dist', apiPrefix: '/api' },
    health: { path: '/health', timeoutSeconds: 10 },
    ...overrides,
  }
}

export function context(host: FakeHost, config: DeployConfig = acmeConfig(), dir = DIR): DeployContext {
  return { config, dir, host, pm: 'pnpm', envPath: `${dir}/.env`, stateDir: `${dir}/.basalt` }
}

/** `ss -ltnpH` output for listeners `[port, pid?]`. */
export function ss(...listeners: Array<[number, number?]>): string {
  return listeners.map(([port, pid]) => `LISTEN 0 511 127.0.0.1:${port} 0.0.0.0:*${pid ? ` users:(("node",pid=${pid},fd=20))` : ''}`).join('\n')
}

/** `pm2 jlist` output. */
export function jlist(...processes: Array<{ name: string; cwd: string; pid?: number; status?: string; args?: unknown }>): string {
  return JSON.stringify(processes.map((p) => ({ name: p.name, pid: p.pid ?? 4242, pm2_env: { pm_cwd: p.cwd, status: p.status ?? 'online', ...(p.args === undefined ? {} : { args: p.args }) } })))
}

/** What `pg_restore --list` prints for a small dump. */
export const PG_RESTORE_LIST = [
  ';',
  '; Archive created at 2026-10-11 12:00:00 UTC',
  ';     dbname: acme',
  '215; 1259 16390 TABLE public company acme',
  '216; 1259 16398 TABLE public document acme',
  '3401; 0 16390 TABLE DATA public company acme',
  '3402; 0 16398 TABLE DATA public document acme',
  '',
].join('\n')
