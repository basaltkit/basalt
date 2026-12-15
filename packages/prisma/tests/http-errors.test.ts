import { describe, expect, it } from 'vitest'
import { createApp, ensureMetadata } from '@basaltkit/core'
import { errorResponderFor } from '@basaltkit/http'
import { prismaErrorMapper, prismaPlugin } from '../src/index.js'

/** A stand-in with the shape Prisma's errors have: a class name and a code. */
class PrismaClientKnownRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly meta?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'PrismaClientKnownRequestError'
  }
}
class PrismaClientInitializationError extends Error {
  override name = 'PrismaClientInitializationError'
}

// LexFirma E4: Prisma errors a client caused left as 500.
describe('prismaErrorMapper', () => {
  it('P2002 → 409 with the fields, and no driver text', () => {
    const mapped = prismaErrorMapper(
      new PrismaClientKnownRequestError('Unique constraint failed on the fields: (`email`) secret', 'P2002', { target: ['email'] }),
    )
    expect(mapped).toMatchObject({ status: 409, code: 'DB_UNIQUE_VIOLATION', details: { fields: ['email'] } })
    expect(mapped!.message).not.toContain('secret')
  })

  it('P2002 from a driver adapter (pg) names the fields from the constraint', () => {
    const meta = {
      modelName: 'Client',
      driverAdapterError: { name: 'DriverAdapterError', cause: { kind: 'UniqueConstraintViolation', originalCode: '23505', constraint: { fields: ['tenant_id', 'nif'] } } },
    }
    expect(prismaErrorMapper(new PrismaClientKnownRequestError('x', 'P2002', meta))).toMatchObject({ details: { fields: ['tenant_id', 'nif'] } })
    const byIndex = { driverAdapterError: { cause: { constraint: { index: 'client_nif_key' } } } }
    expect(prismaErrorMapper(new PrismaClientKnownRequestError('x', 'P2002', byIndex))!.details).toBeUndefined()
  })

  it('an index name as target is not passed on', () => {
    expect(prismaErrorMapper(new PrismaClientKnownRequestError('x', 'P2002', { target: 'users_email_key' }))!.details).toBeUndefined()
  })

  it('P2003 → 409, P2025 → 404, connection failures → 503', () => {
    expect(prismaErrorMapper(new PrismaClientKnownRequestError('x', 'P2003'))).toMatchObject({ status: 409, code: 'DB_FOREIGN_KEY_VIOLATION' })
    expect(prismaErrorMapper(new PrismaClientKnownRequestError('x', 'P2025'))).toMatchObject({ status: 404, code: 'DB_RECORD_NOT_FOUND' })
    expect(prismaErrorMapper(new PrismaClientKnownRequestError('x', 'P1001'))).toMatchObject({ status: 503, code: 'DB_UNREACHABLE' })
    expect(prismaErrorMapper(new PrismaClientInitializationError('down'))).toMatchObject({ status: 503 })
  })

  it('leaves server faults and non-Prisma errors alone', () => {
    expect(prismaErrorMapper(new PrismaClientKnownRequestError('x', 'P2021'))).toBeUndefined()
    expect(prismaErrorMapper(Object.assign(new Error('x'), { code: 'P2002' }))).toBeUndefined()
    expect(prismaErrorMapper('P2002')).toBeUndefined()
  })
})

describe('prismaPlugin registers the mapper', () => {
  const client = { $disconnect: async () => {} }

  it('by default: the app answers 409 for a unique violation', async () => {
    const app = createApp({ plugins: [prismaPlugin({ client })] })
    await app.boot()
    const { status, body } = errorResponderFor(app.container)(new PrismaClientKnownRequestError('x', 'P2002', { target: ['email'] }))
    expect(status).toBe(409)
    expect(body.error).toEqual({
      code: 'DB_UNIQUE_VIOLATION',
      message: 'A record with these values already exists.',
      details: { fields: ['email'] },
    })
    await app.shutdown()
  })

  it('httpErrors: false keeps them 500', async () => {
    const app = createApp({ plugins: [prismaPlugin({ client, httpErrors: false })] })
    await app.boot()
    expect(ensureMetadata(app.container).get('http:error-mappers')).toEqual([])
    expect(errorResponderFor(app.container)(new PrismaClientKnownRequestError('x', 'P2002')).status).toBe(500)
    await app.shutdown()
  })
})
