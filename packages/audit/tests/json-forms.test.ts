import { describe, expect, it } from 'vitest'
import { defaultAuditRedactor, redactSensitive, redactSensitiveAndPii } from '../src/index.js'

// LexFirma E6: the default redactor walked a Date key by key and stored `{}`.
describe('redactors keep values that only have a JSON form', () => {
  const when = new Date('2026-09-09T12:00:00.000Z')

  it('stores a Date as its ISO string, at any depth', () => {
    expect(defaultAuditRedactor({ quando: when, nested: { at: when }, list: [when] }, 'x')).toEqual({
      quando: '2026-09-09T12:00:00.000Z',
      nested: { at: '2026-09-09T12:00:00.000Z' },
      list: ['2026-09-09T12:00:00.000Z'],
    })
  })

  it('stores an invalid Date as null, a bigint as its decimal string', () => {
    expect(redactSensitive({ bad: new Date('nope'), big: 12345678901234567890n })).toEqual({
      bad: null,
      big: '12345678901234567890',
    })
  })

  it('uses toJSON() for other value objects (a Prisma Decimal) and still masks secrets inside', () => {
    const decimal = { toJSON: () => '10.50' }
    const wrapper = { toJSON: () => ({ password: 'x', amount: 1 }) }
    expect(redactSensitive({ amount: decimal, w: wrapper })).toEqual({
      amount: '10.50',
      w: { password: '[redacted]', amount: 1 },
    })
  })

  it('the PII redactor keeps dates and pseudonymizes a date under a PII key', () => {
    const out = redactSensitiveAndPii({ at: when, email: 'a@b.co' }, 0, { key: 'k'.repeat(32) }) as Record<string, unknown>
    expect(out['at']).toBe('2026-09-09T12:00:00.000Z')
    expect(out['email']).not.toBe('a@b.co')
  })

  it('a throwing toJSON does not break the write', () => {
    expect(redactSensitive({ x: { toJSON: () => { throw new Error('boom') } } })).toEqual({ x: '[truncated]' })
  })
})
