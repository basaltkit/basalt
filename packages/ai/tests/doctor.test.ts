import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectProject, hasErrors, memoryReader, nodeReader, runDoctor } from '../src/index.js'

const brokenFiles = {
  'package.json': JSON.stringify({ dependencies: { '@basaltkit/fastify': '^1.0.0', '@basaltkit/prisma': '^1.0.0' } }),
  'src/app.ts': `
    import { fastifyPlugin } from '@basaltkit/fastify'
    import { tenancyPlugin, MemoryTenantSource } from '@basaltkit/tenancy'
    export const app = createApp({ plugins: [
      tenancyPlugin({ source: new MemoryTenantSource() }),
      prismaPlugin({ client: prisma }),
      fastifyPlugin({ routes: [] }),
    ] })
  `,
  'src/server.ts': "const app = await buildApp().boot()\nawait server.listen({ port: 3000 })",
  'src/env.ts': "APP_SECRET: z.string().default('change-me-in-production--'),\nREDIS_URL: z.string().default('redis://localhost:6379'),\nqueuePlugin",
  'prisma/schema.prisma': `
    datasource db { provider = "postgresql" url = env("DATABASE_URL") }
    model Tenant { id String @id }
    model Invoice { id String @id name String }
  `,
}

describe('runDoctor', () => {
  const ctx = detectProject('/proj', memoryReader(brokenFiles))
  const found = runDoctor(ctx)
  const ids = found.map((d) => d.id)

  it('flags the lazy Prisma boot (no $connect)', () => {
    expect(ids).toContain('prisma-lazy-boot')
  })

  it("no longer flags Fastify's logger (the adapters report failures without it)", () => {
    expect(ids).not.toContain('fastify-logger-off')
  })

  it('does not flag a lazy Prisma boot when prismaPlugin asserts the database at boot', () => {
    for (const option of ['assertMigrated: true', "assertMigrated: { tables: ['invoices'] }"]) {
      const app = brokenFiles['src/app.ts']!.replace(/prismaPlugin\(\s*\{/, `prismaPlugin({ ${option},`)
      expect(app).toContain(option)
      const ctx = detectProject('/proj', memoryReader({ ...brokenFiles, 'src/app.ts': app }))
      expect(ctx.app?.dbCheckedAtBoot).toBe(true)
      expect(runDoctor(ctx).map((d) => d.id)).not.toContain('prisma-lazy-boot')
    }
  })

  it('still flags it with assertMigrated: false, and names the real fix', () => {
    const app = brokenFiles['src/app.ts']!.replace(/prismaPlugin\(\s*\{/, 'prismaPlugin({ assertMigrated: false,')
    const lazy = runDoctor(detectProject('/proj', memoryReader({ ...brokenFiles, 'src/app.ts': app }))).find((d) => d.id === 'prisma-lazy-boot')
    expect(lazy?.fix).toContain('assertMigrated: true')
    expect(lazy?.fix).not.toContain('PRISMA')
  })

  it('flags the insecure APP_SECRET default as an error', () => {
    const secret = found.find((d) => d.id === 'insecure-app-secret')
    expect(secret?.severity).toBe('error')
  })

  it('flags a tenant-scoped app model missing tenantId (Invoice, not Tenant)', () => {
    const tenancy = found.find((d) => d.id === 'tenant-scoping-missing')
    expect(tenancy?.detected).toContain('Invoice')
    expect(tenancy?.detected).not.toContain('Tenant')
  })

  it("skips the framework's own untenanted models, but not an app model of the same name", () => {
    const schema = `
      datasource db { provider = "postgresql" url = env("DATABASE_URL") }
      model AuthUser { id String @id email String @unique @@map("auth_users") }
      model AuthSession { id String @id userId String @@map("auth_sessions") }
      model Payment { id String @id amount Int }
    `
    const scoped = runDoctor(detectProject('/proj', memoryReader({ ...brokenFiles, 'prisma/schema.prisma': schema })))
      .find((d) => d.id === 'tenant-scoping-missing')
    expect(scoped?.detected).toBe('models without a tenantId column: Payment')
  })

  it('reads a model past a closing brace inside a comment', () => {
    const schema = `
      datasource db { provider = "postgresql" url = env("DATABASE_URL") }
      model Invoice {
        id       String @id
        // the open record ({ id, ...anything })
        tenantId String
      }
    `
    const scoped = runDoctor(detectProject('/proj', memoryReader({ ...brokenFiles, 'prisma/schema.prisma': schema })))
      .find((d) => d.id === 'tenant-scoping-missing')
    expect(scoped).toBeUndefined()
  })

  it('flags in-memory sources', () => {
    expect(ids).toContain('memory-sources-in-use')
  })

  it('sorts errors before warnings before info', () => {
    const severities = found.map((d) => d.severity)
    expect(severities).toEqual([...severities].sort((a, b) =>
      ({ error: 0, warning: 1, info: 2 })[a] - ({ error: 0, warning: 1, info: 2 })[b]))
  })

  it('reports errors present via hasErrors', () => {
    expect(hasErrors(found)).toBe(true)
  })

  it('flags a missing securityPlugin', () => {
    expect(ids).toContain('missing-security-plugin')
  })

  it('does NOT flag missing membership without auth (no false positive)', () => {
    expect(ids).not.toContain('missing-tenant-membership')
  })
})

describe('missing-tenant-membership (custodian for F1)', () => {
  const base = {
    'package.json': JSON.stringify({
      dependencies: {
        '@basaltkit/fastify': '^1.0.0',
        '@basaltkit/tenancy': '^1.0.0',
        '@basaltkit/auth': '^1.0.0',
        '@basaltkit/teams': '^1.0.0',
      },
    }),
    'src/env.ts': 'APP_SECRET: secret({ minLength: 32 }),',
  }
  const appWith = (extra: string) => `
    import { securityPlugin, fastifyPlugin } from '@basaltkit/fastify'
    import { tenancyPlugin, headerResolver, MemoryTenantSource } from '@basaltkit/tenancy'
    import { authPlugin, MemoryUserSource } from '@basaltkit/auth'
    import { teamsPlugin${extra ? ', ' + extra : ''} } from '@basaltkit/teams'
    export const app = createApp({ plugins: [
      securityPlugin(),
      tenancyPlugin({ source: new MemoryTenantSource(), resolvers: [headerResolver()] }),
      authPlugin({ users: new MemoryUserSource(), secret: env.APP_SECRET }),
      teamsPlugin(),
      ${extra ? extra + '(),' : ''}
      fastifyPlugin({ routes: [] }),
    ] })
  `

  it('fires as an ERROR when tenancy + auth + teams are wired but the membership guard is not', () => {
    const ctx = detectProject('/vuln', memoryReader({ ...base, 'src/app.ts': appWith('') }))
    const d = runDoctor(ctx).find((x) => x.id === 'missing-tenant-membership')
    expect(d?.severity).toBe('error')
  })

  it('clears once tenantMembershipPlugin is registered', () => {
    const ctx = detectProject('/safe', memoryReader({ ...base, 'src/app.ts': appWith('tenantMembershipPlugin') }))
    const ids = runDoctor(ctx).map((x) => x.id)
    expect(ids).not.toContain('missing-tenant-membership')
  })
  it('is not silenced by a COMMENTED-OUT tenantMembershipPlugin() (security)', () => {
    // The realistic regression: production 403s until members are seeded, so a
    // developer comments the guard out — the doctor must still flag the app.
    for (const disabled of [
      '// tenantMembershipPlugin(),',
      '/* tenantMembershipPlugin(), */',
      '/*\n tenantMembershipPlugin({ role: "member" }),\n */',
    ]) {
      const ctx = detectProject('/commented', memoryReader({ ...base, 'src/app.ts': appWith('').replace('teamsPlugin(),', `teamsPlugin(),\n      ${disabled}`) }))
      const d = runDoctor(ctx).find((x) => x.id === 'missing-tenant-membership')
      expect(d?.severity, disabled).toBe('error')
    }
  })

  it('is not silenced by the plugin name inside a string literal', () => {
    const app = appWith('').replace('teamsPlugin(),', "teamsPlugin(),\n      log('TODO: tenantMembershipPlugin() later'),")
    const d = runDoctor(detectProject('/string', memoryReader({ ...base, 'src/app.ts': app }))).find((x) => x.id === 'missing-tenant-membership')
    expect(d?.severity).toBe('error')
  })

  it('still sees a real registration next to comments and URL strings', () => {
    const app = appWith('tenantMembershipPlugin').replace(
      'securityPlugin(),',
      "securityPlugin({ cors: { origin: ['https://app.example.com'] } }), // https://x/*y\n      /* note */",
    )
    const ids = runDoctor(detectProject('/mixed', memoryReader({ ...base, 'src/app.ts': app }))).map((x) => x.id)
    expect(ids).not.toContain('missing-tenant-membership')
    expect(ids).not.toContain('missing-security-plugin')
  })

  it('fires even when @basaltkit/teams is NOT installed (security: never silent on tenancy + auth)', () => {
    const noTeams = {
      'package.json': JSON.stringify({
        dependencies: { '@basaltkit/fastify': '^1.0.0', '@basaltkit/tenancy': '^1.0.0', '@basaltkit/auth': '^1.0.0' },
      }),
      'src/env.ts': 'APP_SECRET: secret({ minLength: 32 }),',
      'src/app.ts': `
        import { securityPlugin, fastifyPlugin } from '@basaltkit/fastify'
        import { tenancyPlugin, headerResolver, MemoryTenantSource } from '@basaltkit/tenancy'
        import { authPlugin, MemoryUserSource } from '@basaltkit/auth'
        export const app = createApp({ plugins: [
          securityPlugin(),
          tenancyPlugin({ source: new MemoryTenantSource(), resolvers: [headerResolver()] }),
          authPlugin({ users: new MemoryUserSource(), secret: env.APP_SECRET }),
          fastifyPlugin({ routes: [] }),
        ] })
      `,
    }
    const d = runDoctor(detectProject('/noteams', memoryReader(noTeams))).find((x) => x.id === 'missing-tenant-membership')
    expect(d?.severity).toBe('error')
    // Tells the developer to install the package that provides the guard.
    expect(d?.recommended).toContain('@basaltkit/teams')
  })
})

describe('runDoctor on a healthy project', () => {
  const healthy = {
    'package.json': JSON.stringify({ dependencies: { '@basaltkit/fastify': '^1.0.0', '@basaltkit/prisma': '^1.0.0' } }),
    'src/app.ts': "import { securityPlugin } from '@basaltkit/fastify'\nexport const app = createApp({ plugins: [ securityPlugin(), prismaPlugin({}), fastifyPlugin({ fastify: { logger: true }, routes: [] }) ] })",
    'src/server.ts': "const app = await buildApp().boot()\nawait app.container.get(PRISMA).$connect()\nawait server.listen({ port: 3000 })",
    'src/env.ts': "APP_SECRET: z.string().min(32),",
    'prisma/schema.prisma': 'datasource db { provider = "postgresql" url = env("DATABASE_URL") }\nmodel Tenant { id String @id }',
  }
  it('returns no diagnostics', () => {
    const ctx = detectProject('/ok', memoryReader(healthy))
    expect(runDoctor(ctx)).toEqual([])
  })
})

describe('in-memory-security-store rule', () => {
  const files = {
    'package.json': JSON.stringify({ dependencies: { '@basaltkit/auth': '^1.0.0' } }),
    'src/app.ts': `
      import { webauthnPlugin, MemoryPasskeyStore } from '@basaltkit/auth'
      export const app = createApp({ plugins: [
        webauthnPlugin({ config, verifier, credentials: new MemoryPasskeyStore() }),
      ] })
    `,
  }
  const found = runDoctor(detectProject('/proj', memoryReader(files)))

  it('flags a security store kept in memory as a warning', () => {
    const d = found.find((x) => x.id === 'in-memory-security-store')
    expect(d?.severity).toBe('warning')
    expect(d?.category).toBe('security')
    expect(d?.detected).toContain('WebAuthn passkeys')
  })

  it('does not fire when no in-memory security store is used', () => {
    const clean = runDoctor(detectProject('/p', memoryReader({
      'package.json': '{}',
      'src/app.ts': 'export const app = createApp({ plugins: [] })',
    })))
    expect(clean.find((x) => x.id === 'in-memory-security-store')).toBeUndefined()
  })
})

describe('platform-route-accepts-tenant (BK-043)', () => {
  const base = {
    'package.json': JSON.stringify({ dependencies: { '@basaltkit/tenancy': '^3.0.0' } }),
    'src/app.ts': 'export const app = createApp({ plugins: [tenancyPlugin({ source, resolvers })] })',
  }
  const run = (files: Record<string, string>) =>
    runDoctor(detectProject('/p', memoryReader({ ...base, ...files }))).find(
      (d) => d.id === 'platform-route-accepts-tenant',
    )

  it('warns on a tenant: false route guarded by a platform: permission, naming file and line', () => {
    const d = run({
      'src/modules/platform/plans.routes.ts': [
        "import { route } from '@basaltkit/http'",
        'export const routes = [',
        "  route({ method: 'GET', url: '/platform/plans', meta: { tenant: false, auth: true, can: 'platform:plans.read' }, handler }),",
        "  route({ method: 'PUT', url: '/platform/operators/:id', meta: { tenant: false, can: ['platform:operators.manage'] }, handler }),",
        ']',
      ].join('\n'),
    })
    expect(d?.severity).toBe('warning')
    expect(d?.category).toBe('tenancy')
    expect(d?.detected).toContain('src/modules/platform/plans.routes.ts:3')
    expect(d?.detected).toContain('src/modules/platform/plans.routes.ts:4')
  })

  it("stays quiet for tenant: 'never', for non-platform permissions and for commented-out code", () => {
    expect(
      run({
        'src/platform.routes.ts': [
          "route({ url: '/platform/plans', meta: { tenant: 'never', can: 'platform:plans.read' }, handler })",
          "route({ url: '/me', meta: { tenant: false, can: 'account:read' }, handler })",
          "// route({ url: '/old', meta: { tenant: false, can: 'platform:x' }, handler })",
        ].join('\n'),
      }),
    ).toBeUndefined()
  })

  it('skips test files, and readers that cannot list files', () => {
    expect(run({ 'src/platform.test.ts': "meta: { tenant: false, can: 'platform:x' }" })).toBeUndefined()
    const { list: _list, ...noList } = memoryReader(base)
    expect(detectProject('/p', noList).centralPlatformRoutes).toBeUndefined()
  })

  it('scans route files on disk through nodeReader, skipping node_modules', () => {
    const root = mkdtempSync(join(tmpdir(), 'basalt-doctor-'))
    try {
      mkdirSync(join(root, 'src/modules/platform'), { recursive: true })
      mkdirSync(join(root, 'src/node_modules/x'), { recursive: true })
      writeFileSync(join(root, 'package.json'), base['package.json'])
      writeFileSync(join(root, 'src/app.ts'), base['src/app.ts'])
      const line = "route({ url: '/platform/plans', meta: { tenant: false, can: 'platform:plans.read' }, handler })"
      writeFileSync(join(root, 'src/modules/platform/plans.routes.ts'), line)
      writeFileSync(join(root, 'src/node_modules/x/index.js'), line)
      expect(detectProject(root, nodeReader(root)).centralPlatformRoutes).toEqual([
        { path: 'src/modules/platform/plans.routes.ts', line: 1 },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('tenant-fk-not-composite (#582)', () => {
  const run = (schema: string, files: Record<string, string> = brokenFiles) =>
    runDoctor(detectProject('/proj', memoryReader({ ...files, 'prisma/schema.prisma': schema }))).find(
      (d) => d.id === 'tenant-fk-not-composite',
    )
  const head = 'datasource db { provider = "postgresql" url = env("DATABASE_URL") }'

  it('flags a single-column foreign key between two tenant-scoped models', () => {
    const found = run(`${head}
      model Project {
        id       String @id
        tenantId String
        tasks    Task[]
      }
      model Task {
        id        String  @id
        tenantId  String
        projectId String
        project   Project @relation(fields: [projectId], references: [id], onDelete: Cascade)
      }
    `)
    expect(found?.severity).toBe('error')
    expect(found?.detected).toBe(
      'relations whose foreign key does not include tenantId: Task.project → Project (projectId)',
    )
    expect(found?.docs).toBe('/guide/security#composite-foreign-keys')
  })

  it('accepts a composite key, optional or named, and lists every other offender', () => {
    const found = run(`${head}
      model Project {
        id       String @id
        tenantId String
        @@unique([tenantId, id])
      }
      model Task {
        id        String   @id
        tenantId  String
        projectId String?
        project   Project? @relation("TaskProject", fields: [tenantId, projectId], references: [tenantId, id])
        parentId  String?
        parent    Task?    @relation("Subtasks", fields: [parentId], references: [id])
        children  Task[]   @relation("Subtasks")
      }
    `)
    expect(found?.detected).toBe('relations whose foreign key does not include tenantId: Task.parent → Task (parentId)')
  })

  it('ignores links to untenanted models and the framework identity models', () => {
    expect(
      run(`${head}
        model Tenant { id String @id }
        model AuthUser { id String @id email String @unique @@map("auth_users") }
        model Invoice {
          id       String   @id
          tenantId String
          tenant   Tenant   @relation(fields: [tenantId], references: [id])
          ownerId  String
          owner    AuthUser @relation(fields: [ownerId], references: [id])
        }
      `),
    ).toBeUndefined()
  })

  it('stays quiet without tenancy, and with schema-per-tenant models (no tenantId)', () => {
    const fk = `${head}
      model Project { id String @id tenantId String }
      model Task {
        id        String  @id
        tenantId  String
        projectId String
        project   Project @relation(fields: [projectId], references: [id])
      }
    `
    const noTenancy = { ...brokenFiles, 'src/app.ts': 'export const app = createApp({ plugins: [fastifyPlugin({ routes: [] })] })' }
    expect(run(fk, noTenancy)).toBeUndefined()
    expect(
      run(`${head}
        model Project { id String @id }
        model Task {
          id        String  @id
          projectId String
          project   Project @relation(fields: [projectId], references: [id])
        }
      `),
    ).toBeUndefined()
  })

  it('exposes the relation on the parsed column', () => {
    const ctx = detectProject(
      '/proj',
      memoryReader({
        ...brokenFiles,
        'prisma/schema.prisma': `${head}
          model Task {
            id        String  @id
            tenantId  String
            projectId String
            project   Project @relation(fields: [ tenantId , projectId ], references: [tenantId, id])
          }
        `,
      }),
    )
    const project = ctx.prisma?.models[0]?.columns?.find((c) => c.name === 'project')
    expect(project?.relation).toEqual({ fields: ['tenantId', 'projectId'], references: ['tenantId', 'id'] })
    expect(ctx.prisma?.models[0]?.columns?.find((c) => c.name === 'projectId')?.relation).toBeUndefined()
  })
})
