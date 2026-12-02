/**
 * What the server has left: disk, memory, load, and what Docker keeps on it.
 *
 * Two uses. `basalt-deploy metrics` (read-only, no lock) answers the dashboard
 * of @basaltkit/deploy-ui. And {@link diskFindings} runs in every preflight:
 * a build that runs out of disk half-way fails with Docker's least readable
 * error («mount callback failed on /var/lib/containerd/tmpmounts/…»), and the
 * run log written while the disk was full is cut mid-line — the deploy that
 * prompted this check failed both ways, on a server at 96 %.
 *
 * Everything here reads. Nothing is removed: what can be reclaimed is said,
 * with the command, and left to the operator — on a shared server the images
 * of other applications are theirs.
 */
import type { DeployContext } from './context.js'
import { collectEnvironment, environmentLine } from './environment.js'
import type { Finding, MetricsResult } from './protocol.js'

/** Below either, a deploy stops before the build (`--skip=disk` to go on anyway). */
export const DISK_ERROR = { freeBytes: 3 * 1024 ** 3, usedPercent: 95 } as const
/** Below either, a warning: the next deploy or two may not fit. */
export const DISK_WARNING = { freeBytes: 8 * 1024 ** 3, usedPercent: 90 } as const

export interface DiskUsage { mount: string; paths: string[]; sizeBytes: number; usedBytes: number; availBytes: number; usedPercent: number }

const usesDocker = (ctx: DeployContext) => ctx.config.infra?.kind === 'docker' || ctx.config.runtime.kind === 'compose'

/**
 * `df -Pk` (POSIX output, 1 KiB blocks — the same on Linux and macOS), one
 * row per path asked, deduplicated by mount point. A path df cannot read is
 * left out rather than guessed.
 */
export function parseDf(stdout: string, paths: string[]): DiskUsage[] {
  const rows = stdout.split('\n').slice(1).map((l) => l.trim()).filter(Boolean)
  const byMount = new Map<string, DiskUsage>()
  rows.forEach((row, i) => {
    // Filesystem 1024-blocks Used Available Capacity Mounted-on (the mount may hold spaces)
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(row)
    if (!m) return
    const [size, used, avail] = [Number(m[2]) * 1024, Number(m[3]) * 1024, Number(m[4]) * 1024]
    const mount = m[6]!
    const path = paths[i]
    const known = byMount.get(mount)
    if (known) { if (path && !known.paths.includes(path)) known.paths.push(path); return }
    byMount.set(mount, { mount, paths: path ? [path] : [], sizeBytes: size, usedBytes: used, availBytes: avail, usedPercent: Number(m[5]) })
  })
  return [...byMount.values()]
}

/** The directories a deploy writes to: the checkout, its state, and Docker's root when it builds there. */
async function deployPaths(ctx: DeployContext): Promise<string[]> {
  const paths = [ctx.dir, ctx.stateDir]
  if (usesDocker(ctx)) {
    const root = await ctx.host.exec('docker', ['info', '--format', '{{.DockerRootDir}}'])
    const dir = root.code === 0 ? root.stdout.trim() : ''
    if (dir.startsWith('/')) paths.push(dir)
  }
  return [...new Set(paths)]
}

export async function diskUsage(ctx: DeployContext): Promise<DiskUsage[]> {
  const paths = await deployPaths(ctx)
  const df = await ctx.host.exec('df', ['-Pk', ...paths])
  // df exits non-zero when one of the paths is missing but still prints the others.
  return df.stdout ? parseDf(df.stdout, paths) : []
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

/** What a disk's numbers mean for a deploy, as findings. */
export function judgeDisk(disks: DiskUsage[], docker: boolean): Finding[] {
  const fix = docker
    ? 'free space first: `docker system df` says what is reclaimable; `docker builder prune` and removing the images of old releases (`docker images`) are the usual room. Or --skip=disk'
    : 'free space first (`du -xh --max-depth=1 / | sort -h`), or --skip=disk'
  return disks.flatMap((d): Finding[] => {
    const where = `${d.mount} (${d.paths.join(', ')})`
    const numbers = `${d.usedPercent}% used, ${gib(d.availBytes)} free of ${gib(d.sizeBytes)}`
    if (d.availBytes < DISK_ERROR.freeBytes || d.usedPercent >= DISK_ERROR.usedPercent) {
      return [{ id: 'disk', level: 'error', message: `${where} is nearly full: ${numbers} — a build would fail half-way, and the run log with it`, fix }]
    }
    if (d.availBytes < DISK_WARNING.freeBytes || d.usedPercent >= DISK_WARNING.usedPercent) {
      return [{ id: 'disk', level: 'warning', message: `${where} is getting full: ${numbers}`, fix }]
    }
    return []
  })
}

/** The preflight's disk check. A server that cannot say (no df) is not refused. */
export async function diskFindings(ctx: DeployContext): Promise<Finding[]> {
  return judgeDisk(await diskUsage(ctx), usesDocker(ctx))
}

/** `/proc/meminfo` → bytes. Undefined off Linux. */
export function parseMeminfo(text: string | undefined): MetricsResult['memory'] {
  if (!text) return undefined
  const kb = (key: string) => {
    const m = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(text)
    return m ? Number(m[1]) * 1024 : undefined
  }
  const total = kb('MemTotal')
  const available = kb('MemAvailable')
  if (total === undefined || available === undefined) return undefined
  return { totalBytes: total, availableBytes: available, swapTotalBytes: kb('SwapTotal') ?? 0, swapFreeBytes: kb('SwapFree') ?? 0 }
}

/** `/proc/loadavg` → the three averages. */
export function parseLoadavg(text: string | undefined): [number, number, number] | undefined {
  const m = text ? /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/.exec(text) : null
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
}

/** Docker's `{{.Size}}` («1.49GB», «212MB», «57.8kB», «0B») → bytes. */
export function parseDockerSize(text: string): number {
  const m = /^([\d.]+)\s*([kKMGT]?B)/.exec(text.trim())
  if (!m) return 0
  const unit = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }[m[2]!] ?? 1
  return Math.round(Number(m[1]) * unit)
}

/** `docker system df --format {{json .}}`'s `Reclaimable` («11.39GB (55%)») → bytes. */
const reclaimable = (text: unknown) => (typeof text === 'string' ? parseDockerSize(text) : 0)

function jsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout.split('\n').map((l) => l.trim()).filter(Boolean).flatMap((l) => {
    try { const v = JSON.parse(l) as unknown; return v && typeof v === 'object' ? [v as Record<string, unknown>] : [] } catch { return [] }
  })
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

/**
 * Docker on this server: the space by type, the containers, and the images.
 * Images of OTHER applications are summed, never listed by name: the
 * dashboard is this app's, and what to remove of theirs is not its call.
 */
export async function dockerUsage(ctx: DeployContext, ownRepositories: string[]): Promise<MetricsResult['docker']> {
  const df = await ctx.host.exec('docker', ['system', 'df', '--format', '{{json .}}'])
  if (df.code !== 0) return { ok: false, reason: (df.stderr || df.stdout).trim().split('\n')[0]?.slice(0, 200) || 'docker is not available' }
  const space: Record<string, { sizeBytes: number; reclaimableBytes: number; count: number }> = {}
  for (const row of jsonLines(df.stdout)) {
    const key = { Images: 'images', Containers: 'containers', 'Local Volumes': 'volumes', 'Build Cache': 'buildCache' }[str(row['Type'])]
    if (key) space[key] = { sizeBytes: parseDockerSize(str(row['Size'])), reclaimableBytes: reclaimable(row['Reclaimable']), count: Number(row['TotalCount'] ?? 0) || 0 }
  }
  const ps = await ctx.host.exec('docker', ['ps', '-a', '--format', '{{json .}}'])
  const containers = jsonLines(ps.code === 0 ? ps.stdout : '').map((c) => ({ name: str(c['Names']), image: str(c['Image']), state: str(c['State']), status: str(c['Status']) }))
  const inUse = new Set(containers.filter((c) => c.state === 'running').map((c) => c.image))
  const images = await ctx.host.exec('docker', ['images', '--format', '{{json .}}'])
  const all = jsonLines(images.code === 0 ? images.stdout : '').map((i) => ({ ref: `${str(i['Repository'])}:${str(i['Tag'])}`, repository: str(i['Repository']), sizeBytes: parseDockerSize(str(i['Size'])), created: str(i['CreatedSince']) }))
  const own = (repo: string) => ownRepositories.some((r) => repo === r || repo.startsWith(`${r}-`) || repo.startsWith(`${r}/`))
  const appImages = all.filter((i) => own(i.repository)).map((i) => ({ ref: i.ref, sizeBytes: i.sizeBytes, created: i.created, inUse: inUse.has(i.ref) }))
  const others = all.filter((i) => !own(i.repository))
  return {
    ok: true,
    ...(space['images'] ? { images: space['images'] } : {}),
    ...(space['buildCache'] ? { buildCache: space['buildCache'] } : {}),
    ...(space['volumes'] ? { volumes: space['volumes'] } : {}),
    containers,
    appImages,
    otherImages: { count: others.length, sizeBytes: others.reduce((n, i) => n + i.sizeBytes, 0) },
  }
}

/** `basalt-deploy metrics`: read-only, no lock, safe while a deploy runs. */
export async function metrics(ctx: DeployContext): Promise<number> {
  const { host } = ctx
  const disks = await diskUsage(ctx)
  const docker = usesDocker(ctx)
  const findings = judgeDisk(disks, docker)
  const memory = parseMeminfo(await host.readFile('/proc/meminfo'))
  const load = parseLoadavg(await host.readFile('/proc/loadavg'))
  const nproc = await host.exec('nproc', [])
  const cpus = nproc.code === 0 ? Number(nproc.stdout.trim()) || undefined : undefined
  const uptime = Number((await host.readFile('/proc/uptime'))?.split(/\s+/)[0])
  if (memory && memory.availableBytes / memory.totalBytes < 0.1) {
    findings.push({ id: 'memory', level: 'warning', message: `memory is low: ${gib(memory.availableBytes)} available of ${gib(memory.totalBytes)}${memory.swapTotalBytes === 0 ? ', and no swap' : ''}`, fix: memory.swapTotalBytes === 0 ? 'a swap file (`bootstrap` can add one: system.swapGb) keeps a build from being killed' : 'check what runs here: docker stats --no-stream' })
  }
  if (load && cpus && load[1] > cpus * 1.5) {
    findings.push({ id: 'load', level: 'warning', message: `the load is high: ${load[1].toFixed(2)} over 5 min on ${cpus} CPU(s)` })
  }
  // C4 makes every image tag start with the app name; the tags are named too, in case.
  const repositories = [ctx.config.app, ...(ctx.config.runtime.kind === 'compose' ? ctx.config.runtime.images.map((i) => i.tag) : [])]
  const [dockerUse, env] = await Promise.all([
    docker ? dockerUsage(ctx, [...new Set(repositories)]) : Promise.resolve(undefined),
    // 0.13.6: the environment, in the same call (no extra SSH round trip for the dashboard).
    collectEnvironment(ctx),
  ])
  findings.push(...env.findings)

  host.out.step(`${ctx.config.app} — ${host.hostname()}`)
  host.out.info(`environment: ${environmentLine(env.environment)}`)
  for (const d of disks) host.out.info(`disk ${d.mount}: ${d.usedPercent}% used, ${gib(d.availBytes)} free of ${gib(d.sizeBytes)} (${d.paths.join(', ')})`)
  if (memory) host.out.info(`memory: ${gib(memory.availableBytes)} available of ${gib(memory.totalBytes)}; swap ${gib(memory.swapFreeBytes)} free of ${gib(memory.swapTotalBytes)}`)
  if (load) host.out.info(`load: ${load.map((l) => l.toFixed(2)).join(' ')}${cpus ? ` on ${cpus} CPU(s)` : ''}`)
  if (dockerUse?.ok) {
    for (const [name, s] of [['images', dockerUse.images], ['build cache', dockerUse.buildCache], ['volumes', dockerUse.volumes]] as const) {
      if (s) host.out.info(`docker ${name}: ${gib(s.sizeBytes)} (${gib(s.reclaimableBytes)} reclaimable)`)
    }
    for (const i of dockerUse.appImages) host.out.info(`image ${i.ref}: ${gib(i.sizeBytes)}${i.inUse ? ' (in use)' : ''}`)
  } else if (dockerUse) host.out.warn(`docker: ${dockerUse.reason}`)
  for (const f of findings) (f.level === 'error' ? host.out.error : host.out.warn)(`[${f.id}] ${f.message}${f.fix ? ` — ${f.fix}` : ''}`)

  host.out.result?.('metrics', {
    app: ctx.config.app,
    host: host.hostname(),
    at: host.now().toISOString(),
    disks,
    ...(memory ? { memory } : {}),
    ...(load ? { load: { one: load[0], five: load[1], fifteen: load[2], ...(cpus ? { cpus } : {}) } } : {}),
    ...(Number.isFinite(uptime) ? { uptimeSeconds: Math.round(uptime) } : {}),
    ...(dockerUse ? { docker: dockerUse } : {}),
    environment: env.environment,
    thresholds: { disk: { error: DISK_ERROR, warning: DISK_WARNING } },
    findings,
  })
  return 0
}
