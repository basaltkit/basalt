import { describe, expect, it } from 'vitest'
import { BasaltError } from '../src/index.js'

describe('BasaltError', () => {
  it('keeps code, name and the standard cause', () => {
    class DomainError extends BasaltError {}
    const cause = new Error('root')
    const error = new DomainError('DOMAIN_FAILED', 'It failed.', { cause })
    expect(error.code).toBe('DOMAIN_FAILED')
    expect(error.name).toBe('DomainError')
    expect(error.cause).toBe(cause)
    expect(error.details).toBeUndefined()
  })

  it('carries an optional structured payload for the HTTP layer to serialize (BK-021)', () => {
    const details = { limit: 100, used: 100 }
    const error = new BasaltError('QUOTA_EXCEEDED', 'Plan quota exceeded.', { details })
    expect(error.details).toBe(details)
  })
})

describe('BasaltError status (HTTP mapping without a subclass field)', () => {
  it('carries the status given in the options', () => {
    const error = new BasaltError('COURSE_NOT_FOUND', 'Course not found.', { status: 404 })
    expect(error.status).toBe(404)
  })

  it('leaves status undefined when none is given (a 500 at the HTTP boundary)', () => {
    expect(new BasaltError('X', 'x').status).toBeUndefined()
    expect('status' in new BasaltError('X', 'x')).toBe(false)
  })

  it("never shadows a subclass's own status field", () => {
    class Conflict extends BasaltError {
      readonly status = 409
      constructor() {
        super('CONFLICT', 'Conflict.')
      }
    }
    expect(new Conflict().status).toBe(409)
  })
})
