import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { BasaltApp } from '@basaltkit/core'
import { AUDIT } from '@basaltkit/audit'
import { OUTBOX } from '@basaltkit/events'
import { FASTIFY } from '@basaltkit/fastify'
import { GATE } from '@basaltkit/permissions'
import { TENANCY } from '@basaltkit/tenancy'

// Integration test against the real database (migrated + `pnpm db:seed` for the
// `demo` tenant). Skips when no database URL is configured.
const hasDb = Object.keys(process.env).some((key) => key.endsWith('DATABASE_URL') && Boolean(process.env[key]))

describe.skipIf(!hasDb)('invoices (integration, real auth + Postgres)', () => {
  let app: BasaltApp
  const dispatched: { event: string; payload: unknown; tenantId?: string }[] = []
  const tenant = { 'x-tenant-id': 'demo' }

  beforeAll(async () => {
    const { buildApp } = await import('../src/app.js')
    app = await buildApp({
      logLevel: 'silent',
      dispatchOutbox: vi.fn(async (entry) => {
        dispatched.push(entry)
      }),
    }).boot()
  })
  afterAll(async () => {
    await app?.shutdown()
  })

  const server = () => app.container.get(FASTIFY)

  /** Registers + logs in a fresh user through the real auth routes. */
  async function signIn(): Promise<{ id: string; headers: Record<string, string> }> {
    const email = `u-${randomUUID()}@example.test`
    const password = 'correct horse battery staple'
    expect((await server().inject({ method: 'POST', url: '/auth/register', payload: { email, password } })).statusCode).toBe(202)
    const login = await server().inject({ method: 'POST', url: '/auth/login', payload: { email, password } })
    expect(login.statusCode).toBe(200)
    const { user, accessToken } = login.json()
    return { id: user.id, headers: { ...tenant, authorization: `Bearer ${accessToken}` } }
  }

  /** Grants go through the Gate (audited `permission:*` hooks), scoped to the tenant. */
  async function grantAccountant(userId: string) {
    const gate = app.container.get(GATE)
    await gate.grantToRole('accountant', ['invoices:*'], 'demo')
    await gate.assignRole(userId, 'accountant', 'demo')
  }

  it('rejects anonymous (401) and ungranted (403) callers', async () => {
    expect((await server().inject({ method: 'GET', url: '/invoices', headers: tenant })).statusCode).toBe(401)
    const bob = await signIn()
    const res = await server().inject({ method: 'GET', url: '/invoices', headers: bob.headers })
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('PERMISSION_DENIED')
  })

  it('validates the body with the route schema (400 HTTP_VALIDATION)', async () => {
    const ana = await signIn()
    await grantAccountant(ana.id)
    const res = await server().inject({
      method: 'POST', url: '/invoices', headers: ana.headers, payload: { number: '', amountCents: -5 },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('HTTP_VALIDATION')
  })

  it('pays in one transaction: state + audit + outbox commit together; job and event run after', async () => {
    const ana = await signIn()
    await grantAccountant(ana.id)
    const number = `INV-${randomUUID().slice(0, 8)}`
    const created = await server().inject({ method: 'POST', url: '/invoices', headers: ana.headers, payload: { number, amountCents: 12_500 } })
    expect(created.statusCode).toBe(201)
    const id = created.json().id

    const paid = await server().inject({ method: 'POST', url: `/invoices/${id}/pay`, headers: ana.headers })
    expect(paid.statusCode).toBe(200)
    expect(paid.json().status).toBe('paid')

    // Audit entry written inside the transaction, in the tenant's chain.
    const trail = await app.container.get(AUDIT).trail({ tenantId: 'demo', event: 'invoice.paid' })
    expect(trail.some((e) => (e.payload as { invoiceId: string }).invoiceId === id)).toBe(true)

    // Outbox entry committed with it; relay() drains it now through the configured dispatch.
    await app.container.get(OUTBOX).relay()
    expect(dispatched.some((e) => e.event === 'invoice.paid' && (e.payload as { invoiceId: string }).invoiceId === id && e.tenantId === 'demo')).toBe(true)

    // Exactly one audit entry for the action (recorded in the transaction, source 'manual').
    expect(trail.filter((e) => (e.payload as { invoiceId: string }).invoiceId === id)).toHaveLength(1)

    // A second payment is a state conflict (409), not an authorization failure.
    const again = await server().inject({ method: 'POST', url: `/invoices/${id}/pay`, headers: ana.headers })
    expect(again.statusCode).toBe(409)
    expect(again.json().error.code).toBe('INVOICE_NOT_PAYABLE')

    // Another accountant holds the grant but is not the owner → the policy denies.
    const bob = await signIn()
    await grantAccountant(bob.id)
    const other = await server().inject({ method: 'POST', url: '/invoices', headers: ana.headers, payload: { number: `${number}-2`, amountCents: 1 } })
    const foreign = await server().inject({ method: 'POST', url: `/invoices/${other.json().id}/pay`, headers: bob.headers })
    expect(foreign.statusCode).toBe(403)
  })

  it('rolls the audit entry back with the transaction', async () => {
    const { db } = await import('../src/db.js')
    const audit = app.container.get(AUDIT)
    const marker = randomUUID()
    await app.container.get(TENANCY).run('demo', async () => {
      await expect(
        db.$transaction(async (tx) => {
          await audit.record('test.rollback', { marker }, { tx })
          throw new Error('boom')
        }),
      ).rejects.toThrow('boom')
    })
    const trail = await audit.trail({ tenantId: 'demo', event: 'test.rollback' })
    expect(trail.some((e) => (e.payload as { marker: string }).marker === marker)).toBe(false)
  })
})
