import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PassThrough } from 'node:stream'
import { buildAiMcpServer, createAiMcpServer } from '../src/index.js'
import { assertConfined, resolveWriteRoot, within, WorkspaceEscapeError } from '../src/safety.js'

const PLAN = {
  schemaVersion: 1,
  request: 'add a widget module',
  summary: 'Widget',
  entities: [{ name: 'Widget', fields: [{ name: 'title', type: 'String' }], tenantScoped: false }],
  steps: [{ order: 1, title: 'scaffold', kind: 'generator', detail: '', command: 'basalt make:resource Widget --prisma' }],
  permissions: [],
  auditEvents: [],
  tenantScoped: false,
  warnings: [],
}

function makeProject(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'basalt-make-')))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'prisma'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { '@basaltkit/prisma': '^1' } }))
  writeFileSync(join(root, 'src', 'app.ts'), 'createApp({ plugins: [ prismaPlugin({}), fastifyPlugin({ routes: [] }) ] })')
  writeFileSync(
    join(root, 'prisma', 'schema.prisma'),
    'datasource db { provider = "postgresql" url = env("X") }\nmodel Tenant { id String @id }',
  )
  return root
}

/** A client that confirms every elicitation — the default for the apply tests below. */
const confirming = { elicit: async () => true }

const call = (
  server: ReturnType<typeof buildAiMcpServer>,
  args: Record<string, unknown>,
  callCtx: Record<string, unknown> = confirming,
) =>
  server.handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'basalt_make', arguments: args } },
    callCtx,
  )

const isError = (res: any): boolean => res?.result?.isError === true
const text = (res: any): string => res?.result?.content?.[0]?.text ?? ''

// -------------------------------------------------------------------------

describe('safety functions (confinement)', () => {
  let base: string
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'basalt-conf-')))
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  it('within() distinguishes inside vs outside', () => {
    expect(within(base, base)).toBe(true)
    expect(within(base, join(base, 'a/b'))).toBe(true)
    expect(within(base, join(base, '..'))).toBe(false)
  })

  it('resolveWriteRoot accepts the base and inner paths', () => {
    expect(resolveWriteRoot(base, undefined)).toBe(base)
    expect(resolveWriteRoot(base, 'sub/dir')).toBe(join(base, 'sub/dir'))
  })

  it('resolveWriteRoot rejects ../ traversal and absolute paths outside', () => {
    expect(() => resolveWriteRoot(base, '../escape')).toThrow(WorkspaceEscapeError)
    expect(() => resolveWriteRoot(base, '/etc')).toThrow(WorkspaceEscapeError)
  })

  it('resolveWriteRoot rejects a symlink that escapes the base', () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'basalt-outside-')))
    try {
      symlinkSync(outside, join(base, 'link'), 'dir')
      expect(() => resolveWriteRoot(base, 'link')).toThrow(WorkspaceEscapeError)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('assertConfined rejects traversal/absolute and accepts inner paths', () => {
    expect(() => assertConfined(base, ['../evil.ts'])).toThrow(WorkspaceEscapeError)
    expect(() => assertConfined(base, ['/abs/evil.ts'])).toThrow(WorkspaceEscapeError)
    expect(() => assertConfined(base, ['src/modules/widget/widget.schema.ts'])).not.toThrow()
  })
})

// -------------------------------------------------------------------------

describe('basalt_make — safety (temp-dir sandbox)', () => {
  let root: string
  beforeEach(() => {
    root = makeProject()
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('preview (default) writes ZERO files', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const res = await call(server, { plan: PLAN })
    const sc = (res as any).result.structuredContent
    expect(sc.dryRun).toBe(true)
    expect(sc.preview.perFile.length).toBeGreaterThan(0)
    expect(sc.preview.perFile.every((f: any) => f.action === 'create')).toBe(true)
    // nothing on disk
    expect(existsSync(join(root, 'src', 'modules', 'widget'))).toBe(false)
  })

  it('apply writes; a second apply refuses the clash without force; force overwrites', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const r1 = await call(server, { plan: PLAN, mode: 'apply' })
    expect(isError(r1)).toBe(false)
    expect(existsSync(join(root, 'src', 'modules', 'widget', 'widget.schema.ts'))).toBe(true)
    // no DB push happened (migrate not set)
    expect((r1 as any).result.structuredContent.migration).toBeUndefined()

    const r2 = await call(server, { plan: PLAN, mode: 'apply' })
    expect(isError(r2)).toBe(true)
    expect(text(r2)).toMatch(/force/i)

    const r3 = await call(server, { plan: PLAN, mode: 'apply', force: true })
    expect(isError(r3)).toBe(false)
  })

  it('does NOT run prisma migrate dev unless migrate:true (default apply leaves migration undefined)', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const res = await call(server, { plan: PLAN, mode: 'apply' })
    expect(isError(res)).toBe(false)
    expect((res as any).result.structuredContent.migration).toBeUndefined()
  })

  it('a mock elicit returning false BLOCKS the apply — nothing is written', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const res = await call(server, { plan: PLAN, mode: 'apply' }, { elicit: async () => false })
    expect(isError(res)).toBe(true)
    expect(text(res)).toMatch(/cancel|not confirmed/i)
    expect(existsSync(join(root, 'src', 'modules', 'widget'))).toBe(false)
  })

  it('FAILS CLOSED: an apply with no elicit available is refused — nothing is written', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const res = await call(server, { plan: PLAN, mode: 'apply' }, {})
    expect(isError(res)).toBe(true)
    expect(text(res)).toMatch(/without confirmation/i)
    expect(existsSync(join(root, 'src', 'modules', 'widget'))).toBe(false)
  })

  it('allowUnconfirmedApply is the explicit opt-out for clients that cannot elicit', async () => {
    const server = buildAiMcpServer({ cwd: root, allowUnconfirmedApply: true })
    const res = await call(server, { plan: PLAN, mode: 'apply' }, {})
    expect(isError(res)).toBe(false)
    expect(existsSync(join(root, 'src', 'modules', 'widget', 'widget.schema.ts'))).toBe(true)
  })

  it('over stdio, a client announcing elicitation is asked via elicitation/create before the apply', async () => {
    const input = new PassThrough()
    const out: any[] = []
    const handle = createAiMcpServer({
      cwd: root,
      input,
      output: { write: (c: string) => { for (const l of c.split('\n')) if (l.trim()) out.push(JSON.parse(l)) } },
    })
    const send = (m: unknown) => input.write(`${JSON.stringify(m)}\n`)
    const until = async (pred: () => boolean) => { for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 10)) }
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 't', version: '1' } } })
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'basalt_make', arguments: { plan: PLAN, mode: 'apply' } } })
      await until(() => out.some((m) => m.method === 'elicitation/create'))
      const ask = out.find((m) => m.method === 'elicitation/create')
      expect(ask.params.message).toMatch(/Proceed\?/)
      expect(existsSync(join(root, 'src', 'modules', 'widget'))).toBe(false) // nothing before the answer
      send({ jsonrpc: '2.0', id: ask.id, result: { action: 'accept', content: { confirm: true } } })
      await until(() => out.some((m) => m.id === 2))
      expect(out.find((m) => m.id === 2).result.isError ?? false).toBe(false)
      expect(existsSync(join(root, 'src', 'modules', 'widget', 'widget.schema.ts'))).toBe(true)
    } finally {
      handle.close()
    }
  })

  it('rejects a workspaceRoot that escapes the launch directory — before any write', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const res = await call(server, { plan: PLAN, mode: 'apply', force: true, workspaceRoot: '../escape' })
    expect(isError(res)).toBe(true)
    expect(text(res)).toMatch(/escape|Refused/i)
    // nothing created in the sibling escape target
    expect(existsSync(join(root, '..', 'escape'))).toBe(false)
  })

  it('preview reports a clash as overwrite after a prior apply, still writing nothing new', async () => {
    const server = buildAiMcpServer({ cwd: root })
    await call(server, { plan: PLAN, mode: 'apply' })
    const res = await call(server, { plan: PLAN })
    const sc = (res as any).result.structuredContent
    expect(sc.preview.clashes.length).toBeGreaterThan(0)
    expect(sc.preview.perFile.some((f: any) => f.action === 'overwrite')).toBe(true)
  })
})

describe('basalt_make — the client-supplied plan is validated before any code is generated (security)', () => {
  let root: string
  beforeEach(() => {
    root = makeProject()
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const PAYLOAD = "x'); require('child_process').execSync('touch /tmp/pwned'); ('"

  it('rejects a plan whose field name is not an identifier (nothing written)', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const plan = { ...PLAN, entities: [{ name: 'Widget', fields: [{ name: 'title: z.any() }); evil(); ({ x', type: 'String' }], tenantScoped: false }] }
    const res = await call(server, { plan, mode: 'apply', force: true })
    expect(isError(res)).toBe(true)
    expect(text(res)).toMatch(/invalid plan/i)
    expect(existsSync(join(root, 'src', 'modules', 'widget'))).toBe(false)
  })

  it('rejects a structurally malformed plan instead of casting it', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const res = await call(server, { plan: { entities: 'not-an-array' } })
    expect(isError(res)).toBe(true)
    expect(text(res)).toMatch(/invalid plan/i)
  })

  it('a malicious enum value is emitted only as an escaped string literal', async () => {
    const server = buildAiMcpServer({ cwd: root })
    const plan = { ...PLAN, entities: [{ name: 'Widget', fields: [{ name: 'status', type: 'String', enum: [PAYLOAD] }], tenantScoped: false }] }
    const res = await call(server, { plan })
    expect(isError(res)).toBe(false)
    expect(text(res)).not.toContain("require('child_process')")
  })
})
