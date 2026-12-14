import { basename, dirname, join, resolve } from 'node:path'
import { definedEntries, type DeployConfig, type Question } from './config.js'
import { DeployError, type DeployContext, type Finding } from './context.js'
import { applyEnvChanges, envValues, formatValue, parseEnv, UnwritableValueError, type EnvChange, type EnvDocument } from './dotenv.js'
import { answerProblem } from './env-check.js'
import type { PromptDescriptor } from './protocol.js'

/**
 * The `.env` step (RFC 0006 §6.1). Order: fixed → generated (only when absent)
 * → derived → infra → asked (only when absent) → forbidden removed.
 *
 * Nothing here prints a value. The summary is keys and reasons only.
 */

/**
 * The `.env` as read: the app's file, and — with `env.privileged` (BK-U25) —
 * the second file the app is never given. {@link allValues} joins them.
 */
export interface EnvFiles extends EnvDocument {
  privileged?: { document: EnvDocument; keys: string[]; file: string }
}

export interface EnvPlan {
  document: EnvFiles
  values: Map<string, string>
  changes: EnvChange[]
  /** Privileged keys still in the app's file: the write moves them out. */
  moves: string[]
  /** Keys still to ask — answered by {@link answerQuestions}. */
  questions: string[]
  findings: Finding[]
}

/** The `.env`: relative to the checkout, or absolute (`/etc/<app>/api.env`). */
export const envFile = (ctx: DeployContext) => resolve(ctx.dir, ctx.config.env.file ?? '.env')

/** Its exact copies (`env.mirror`), resolved the same way. */
export const envMirrors = (ctx: DeployContext) => (ctx.config.env.mirror ?? []).map((m) => resolve(ctx.dir, m))

/** `env.privileged.file`, else `<stateDir>/privileged.env`; undefined without `env.privileged`. */
export function privilegedFile(ctx: DeployContext): string | undefined {
  const privileged = ctx.config.env.privileged
  if (!privileged) return undefined
  return privileged.file ?? join(ctx.stateDir, 'privileged.env')
}

export async function readEnv(ctx: DeployContext): Promise<EnvFiles> {
  const document: EnvFiles = parseEnv((await ctx.host.readFile(envFile(ctx))) ?? '')
  const file = privilegedFile(ctx)
  if (file !== undefined) {
    document.privileged = { document: parseEnv((await ctx.host.readFile(file)) ?? ''), keys: [...ctx.config.env.privileged?.keys ?? []], file }
  }
  return document
}

/**
 * Every value the deploy works with: the app's file, then the privileged
 * file's keys over it. A privileged key only the app's file has yet (before
 * its move) still counts, so the first run after turning `privileged` on
 * keeps working.
 */
export function allValues(document: EnvFiles): Map<string, string> {
  const values = envValues(document)
  if (!document.privileged) return values
  const privileged = envValues(document.privileged.document)
  for (const key of document.privileged.keys) {
    const value = privileged.get(key)
    if (value !== undefined) values.set(key, value)
  }
  return values
}

/** Privileged keys still in the app's own file. */
const strayKeys = (document: EnvFiles): string[] => {
  if (!document.privileged) return []
  const app = envValues(document)
  return document.privileged.keys.filter((key) => app.has(key))
}

export function syntaxFindings(document: EnvDocument, file: string): Finding[] {
  return document.problems.map((p) => ({
    id: 'C5',
    level: 'error' as const,
    message: `${file}:${p.line}: ${p.message}`,
    fix: `edit line ${p.line} by hand (KEY=value on one line); the value is not shown here`,
  }))
}

export function planEnv(ctx: DeployContext, document: EnvFiles, port: number, infra: EnvChange[]): EnvPlan {
  const { config } = ctx
  const values = allValues(document)
  const changes: EnvChange[] = []
  const pending = new Map(values)
  const set = (key: string, value: string, reason: string) => {
    if (pending.get(key) === value) return
    const existing = changes.findIndex((c) => c.key === key)
    if (existing !== -1) changes.splice(existing, 1)
    changes.push({ kind: 'set', key, value, reason })
    pending.set(key, value)
  }

  // PM2 runs the app on the host: PORT is where it listens. Under compose the
  // port inside the container is the compose file's business, not the .env's.
  if (config.runtime.kind === 'pm2') set('PORT', String(port), 'the port the process listens on')
  for (const [key, value] of definedEntries(config.env.fixed)) set(key, value, 'fixed in deploy.config.ts')
  for (const [key, spec] of definedEntries(config.env.generate)) {
    if (!pending.get(key)) set(key, ctx.host.randomHex(spec.bytes), 'generated')
  }
  const derived = config.env.derive?.({ app: config.app, domain: config.domain, port }) ?? {}
  for (const [key, value] of definedEntries(derived)) set(key, value, 'derived from the domain/port')
  for (const change of infra) if (change.kind === 'set') set(change.key, change.value, change.reason)

  const questions: string[] = []
  for (const [key, question] of definedEntries(config.env.ask)) {
    const current = pending.get(key)
    if (current === undefined || (current === '' && !question.optional)) questions.push(key)
  }
  for (const key of config.env.forbid ?? []) {
    if (pending.has(key)) changes.push({ kind: 'remove', key, reason: 'forbidden in production by deploy.config.ts' })
  }
  const findings = syntaxFindings(document, config.env.file ?? '.env')
  if (document.privileged) findings.push(...syntaxFindings(document.privileged.document, document.privileged.file))
  return { document, values, changes, moves: strayKeys(document), questions, findings }
}

/**
 * Asks once, at the terminal (secrets with echo off), or takes the answer from
 * the deploy's own environment under the same name — CI, or a person who
 * prefers `MAILER_URL=… basalt-deploy run`. Returns what is still missing.
 */
export async function answerQuestions(ctx: DeployContext, plan: EnvPlan, options: { secretsNeverDefault?: boolean } = {}): Promise<string[]> {
  const missing: string[] = []
  for (const key of plan.questions) {
    const question = ctx.config.env.ask?.[key]
    if (!question) continue
    let answer = ctx.host.env[key]?.trim()
    for (let attempt = 0; answer === undefined && attempt < 3; attempt++) {
      const meta = { id: `env.${key}`, key, optional: question.optional, ...(question.default === undefined ? {} : { default: question.default }) }
      const typed = await ctx.host.prompt(promptText(key, question), { secret: question.secret }, meta)
      if (typed === undefined) break
      const value = typed === '' && question.default !== undefined ? question.default : typed
      if (value === '' && !question.optional) { ctx.host.out.warn(`${key} is required`); continue }
      try {
        formatValue(value, key)
      } catch (error) {
        if (!(error instanceof UnwritableValueError)) throw error
        ctx.host.out.warn(error.message)
        continue
      }
      // An optional question left empty is the app's own choice to run without it.
      const problem = value === '' ? undefined : await answerProblem(ctx, key, value, plan.values)
      if (problem !== undefined) {
        // The schema's message names the rule, never the value (a secret stays unechoed).
        ctx.host.out.warn(`${key}: ${problem} — try again`)
        continue
      }
      answer = value
    }
    if (answer === undefined) {
      if (!question.optional) { missing.push(key); continue }
      // A program's unanswered secret is never defaulted, not even to empty (RFC 0008 §7.3).
      if (question.secret && options.secretsNeverDefault) {
        ctx.host.out.warn(`${key} was not answered: left out of the .env`)
        continue
      }
      answer = question.default ?? ''
    }
    plan.changes.push({ kind: 'set', key, value: answer, reason: 'answered' })
  }
  plan.questions = []
  return missing
}

const promptText = (key: string, question: Question) => `${question.prompt} [${key}]${question.optional ? ' (empty to skip)' : ''}`

/** The questions for `keys`, as a program sees them (`plan --json`): never a value, never a secret's default. */
export function questionDescriptors(config: DeployConfig, keys: string[]): PromptDescriptor[] {
  return keys.flatMap((key) => {
    const question = config.env.ask?.[key as keyof typeof config.env.ask] as Question | undefined
    if (!question) return []
    return [{
      id: `env.${key}`, kind: question.secret ? 'secret' as const : 'text' as const, message: promptText(key, question), key, optional: question.optional,
      ...(!question.secret && question.default !== undefined ? { default: question.default } : {}),
    }]
  })
}

export function describeEnv(plan: EnvPlan): string[] {
  return [
    ...plan.moves.map((key) => `move ${key} out of the app's .env, into ${plan.document.privileged?.file ?? 'the privileged file'} (env.privileged)`),
    ...plan.changes.map((c) => c.kind === 'remove'
      ? `remove ${c.key} (${c.reason})`
      : `${plan.values.has(c.key) ? 'change' : 'add'} ${c.key} (${c.reason})`),
    ...plan.questions.map((key) => `ask ${key}`),
  ]
}

/**
 * Backs the files up (0600, last 5 kept) and writes them atomically, 0600.
 * With `env.privileged`, its keys go to the privileged file and never to the
 * app's: a change to one of them is written there, and one still in the app's
 * file is moved (removed there, kept there with its value when the privileged
 * file has none yet).
 */
export async function writeEnv(ctx: DeployContext, plan: EnvPlan): Promise<void> {
  if (plan.changes.length === 0 && plan.moves.length === 0) return
  const privileged = plan.document.privileged
  const keys = new Set(privileged?.keys ?? [])
  const appChanges: EnvChange[] = plan.changes.filter((c) => !keys.has(c.key))
  const privilegedChanges: EnvChange[] = plan.changes.filter((c) => keys.has(c.key))
  if (privileged) {
    const app = envValues(plan.document)
    const held = envValues(privileged.document)
    for (const key of plan.moves) {
      appChanges.push({ kind: 'remove', key, reason: 'privileged: moved out of the app\'s .env' })
      const value = app.get(key)
      if (!held.has(key) && value !== undefined && !privilegedChanges.some((c) => c.key === key)) {
        privilegedChanges.push({ kind: 'set', key, value, reason: 'moved from the app\'s .env' })
      }
    }
  }
  let appDocument: EnvDocument = plan.document
  if (appChanges.length > 0) {
    const text = applyEnvChanges(plan.document, appChanges)
    await backupAndWrite(ctx, envFile(ctx), text)
    await writeMirrors(ctx, text)
    await shareWithApp(ctx)
    appDocument = parseEnv(text)
  }
  const next: EnvFiles = { ...appDocument }
  if (privileged) {
    let document = privileged.document
    if (privilegedChanges.length > 0) {
      const text = applyEnvChanges(privileged.document, privilegedChanges)
      await backupAndWrite(ctx, privileged.file, text)
      document = parseEnv(text)
    }
    next.privileged = { ...privileged, document }
  }
  plan.document = next
  plan.values = allValues(next)
  // compose's passEnv reads ctx.values: it must see what was just written,
  // not the .env before it (a recreated Redis left the worker on the old URL).
  ctx.values = plan.values
  plan.changes = []
  plan.moves = []
}

/** `pm2({ user })` (BK-U25): the user the app runs as, when it is not the deploy user. */
const runtimeUser = (ctx: DeployContext): string | undefined => ctx.config.runtime.kind === 'pm2' ? ctx.config.runtime.user : undefined

/**
 * With `pm2({ user })`, the app user reads the `.env` (its pm2 preload loads
 * it): the file and its mirrors go to that user's group, 0640 — the deploy
 * user is in the group (install adds it). Never the privileged file.
 */
export async function shareWithApp(ctx: DeployContext): Promise<string[]> {
  const user = runtimeUser(ctx)
  if (user === undefined) return []
  const shared: string[] = []
  for (const file of [envFile(ctx), ...envMirrors(ctx)]) {
    if (!(await ctx.host.exists(file))) continue
    const result = await ctx.host.exec('chgrp', [user, file])
    if (result.code !== 0) throw new DeployError(`chgrp ${user} ${file} failed: ${result.stderr.trim() || result.stdout.trim()} — is the deploy user in ${user}'s group? (install adds it; log in again after)`)
    await ctx.host.chmod(file, 0o640)
    shared.push(file)
  }
  return shared
}

/** A copy of the file as it was (0600, last 5 kept), then the new text, atomically, 0600. */
async function backupAndWrite(ctx: DeployContext, file: string, text: string): Promise<void> {
  const { host } = ctx
  if (await host.exists(file)) {
    const stamp = host.now().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
    await host.copyFile(file, `${file}.bak-${stamp}`, 0o600)
    const base = basename(file)
    const dir = dirname(file)
    const backups = (await host.list(dir)).filter((name) => name.startsWith(`${base}.bak-`)).sort()
    for (const old of backups.slice(0, -5)) await host.remove(join(dir, old))
  }
  await host.writeFile(file, text, 0o600)
}

/** Rewrites every mirror as an exact copy of the file (0600). */
export async function writeMirrors(ctx: DeployContext, text: string): Promise<void> {
  for (const mirror of envMirrors(ctx)) {
    if ((await ctx.host.readFile(mirror)) === text) continue
    await ctx.host.writeFile(mirror, text, 0o600)
  }
}

/**
 * The `.env` and its mirrors readable by anyone but their owner, or owned by
 * someone else than the deploy user: the secrets are exposed, or the deploy
 * cannot keep them 0600. `env` (and `run`) puts the mode right; an owner only
 * root can change.
 */
export async function envModeFindings(ctx: DeployContext): Promise<Finding[]> {
  const findings: Finding[] = []
  const me = ctx.host.uid()
  for (const file of secretFiles(ctx)) {
    const stat = await ctx.host.stat(file)
    if (stat?.kind !== 'file' || stat.mode === undefined) continue
    if (stat.uid !== undefined && stat.uid !== me) {
      findings.push({ id: 'env-owner', level: 'warning', message: `${file} is owned by uid ${stat.uid}, not by the deploy user (uid ${me})`, fix: `sudo chown "$USER": ${file} && chmod 600 ${file}` })
    } else if ((stat.mode & (sharedFile(ctx, file) ? 0o027 : 0o077)) !== 0) {
      findings.push({ id: 'env-mode', level: 'warning', message: `${file} is ${(stat.mode & 0o777).toString(8).padStart(3, '0')}: its secrets are readable by other users of this server`, fix: 'this deploy sets it to 0600 (env and run do)' })
    }
  }
  return findings
}

/** The `.env` and its mirrors with `pm2({ user })`: group-readable (0640) by design. */
const sharedFile = (ctx: DeployContext, file: string): boolean => runtimeUser(ctx) !== undefined && file !== privilegedFile(ctx)

/** The `.env`, its mirrors and the privileged file: every file the deploy keeps secrets in. */
const secretFiles = (ctx: DeployContext): string[] => {
  const privileged = privilegedFile(ctx)
  return [envFile(ctx), ...envMirrors(ctx), ...(privileged === undefined ? [] : [privileged])]
}

/**
 * `env.privileged` (BK-U25): its file must be out of the app's reach — never
 * in the checkout (before `install`, the state directory is `<checkout>/.basalt`)
 * — and a privileged key still in the app's file is said, before the step
 * that moves it.
 */
export function privilegedFindings(ctx: DeployContext, document: EnvFiles): Finding[] {
  const file = privilegedFile(ctx)
  if (file === undefined) return []
  const findings: Finding[] = []
  if (file === ctx.dir || file.startsWith(`${ctx.dir}/`)) {
    findings.push({
      id: 'C13', level: 'error',
      message: `env.privileged: ${file} is inside the checkout, where the app can read it`,
      fix: ctx.config.env.privileged?.file === undefined
        ? 'run install once (the state directory moves to /var/lib/basalt/<app>), or set env.privileged.file outside the checkout'
        : 'set env.privileged.file outside the checkout',
    })
  }
  for (const key of strayKeys(document)) {
    findings.push({ id: 'C13', level: 'warning', message: `${key} is privileged but still in ${ctx.config.env.file ?? '.env'}, which the app reads`, fix: `the next env or run moves it to ${file}` })
  }
  return findings
}

/** Puts the `.env` and its mirrors back to 0600 when the deploy user owns them. Returns the files changed. */
export async function secureEnvModes(ctx: DeployContext): Promise<string[]> {
  const fixed: string[] = []
  const me = ctx.host.uid()
  for (const file of secretFiles(ctx)) {
    const stat = await ctx.host.stat(file)
    const open = sharedFile(ctx, file) ? 0o027 : 0o077
    if (stat?.kind !== 'file' || stat.mode === undefined || stat.uid !== me || (stat.mode & open) === 0) continue
    await ctx.host.chmod(file, sharedFile(ctx, file) ? 0o640 : 0o600)
    fixed.push(file)
  }
  return fixed
}

/** C10 — a mirror that is not an exact copy: two env files that disagree are two configurations. */
export async function mirrorFindings(ctx: DeployContext): Promise<Finding[]> {
  const mirrors = envMirrors(ctx)
  if (mirrors.length === 0) return []
  const text = await ctx.host.readFile(envFile(ctx))
  const findings: Finding[] = []
  for (const mirror of mirrors) {
    const copy = await ctx.host.readFile(mirror)
    if (text === undefined || copy === text) continue
    findings.push({
      id: 'C10',
      level: 'error',
      message: copy === undefined ? `${mirror} (env.mirror) does not exist` : `${mirror} (env.mirror) differs from ${envFile(ctx)}`,
      fix: `cp -p ${envFile(ctx)} ${mirror} — after checking which one is right; the deploy rewrites the mirror from the file`,
    })
  }
  return findings
}

