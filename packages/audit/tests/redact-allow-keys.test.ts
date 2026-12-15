import { describe, expect, it } from 'vitest'
import { createAuditRedactor, createPiiMinimizingRedactor, redactSensitive } from '../src/index.js'

describe('allowKeys', () => {
  const payload = { mfaWaived: true, authorName: 'Ana', mfaSecret: 'JBSWY3DP', password: 'x', nested: { mfaWaived: false } }

  it('the default still masks domain words that contain auth/mfa', () => {
    expect(redactSensitive(payload)).toMatchObject({ mfaWaived: '[redacted]', mfaSecret: '[redacted]' })
  })

  it('keeps allowed keys readable at any depth, and masks everything else', () => {
    const redact = createAuditRedactor({ allowKeys: ['mfaWaived', 'authorName'] })
    expect(redact(payload, 'user.updated')).toEqual({
      mfaWaived: true,
      authorName: 'Ana',
      mfaSecret: '[redacted]',
      password: '[redacted]',
      nested: { mfaWaived: false },
    })
    const byPredicate = createAuditRedactor({ allowKeys: (k) => k.endsWith('Waived') })
    expect(byPredicate({ mfaWaived: true, __proto__x: 1 }, 'e')).toMatchObject({ mfaWaived: true })
  })

  it('never unmasks prototype keys, and works with the PII redactor', () => {
    const redact = createAuditRedactor({ allowKeys: () => true })
    const out = redact(JSON.parse('{"__proto__": {"a": 1}, "token": "t"}'), 'e') as Record<string, unknown>
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toBe('[redacted]')
    expect(out['token']).toBe('t')
    const pii = createPiiMinimizingRedactor({ key: 'k'.repeat(32), allowKeys: ['mfaWaived'] })
    expect(pii({ mfaWaived: true, email: 'a@b.ao', otp: '123456' }, 'e')).toMatchObject({ mfaWaived: true, otp: '[redacted]' })
  })
})
