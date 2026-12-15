import { describe, expect, it } from 'vitest'
import { MemoryOneTimeCodeStore, OneTimeCodes } from '../src/index.js'

describe('OneTimeCodes', () => {
  it('a code works once, before it expires', async () => {
    let now = 0
    const codes = new OneTimeCodes({ ttl: '10m', now: () => now })
    const code = await codes.issue('sign:s1')
    expect(code).toMatch(/^\d{6}$/)
    expect(await codes.verify('sign:s2', code)).toBe(false) // another subject
    expect(await codes.verify('sign:s1', ` ${code} `)).toBe(true)
    expect(await codes.verify('sign:s1', code)).toBe(false) // used
    const late = await codes.issue('sign:s1')
    now += 10 * 60_000
    expect(await codes.verify('sign:s1', late)).toBe(false)
  })

  it('burns the code after maxAttempts wrong guesses, and a new issue replaces the old', async () => {
    const codes = new OneTimeCodes({ maxAttempts: 3 })
    const code = await codes.issue('x')
    const wrong = code === '000000' ? '000001' : '000000'
    for (let i = 0; i < 3; i++) expect(await codes.verify('x', wrong)).toBe(false)
    expect(await codes.verify('x', code)).toBe(false)
    const first = await codes.issue('y')
    const second = await codes.issue('y')
    if (first !== second) expect(await codes.verify('y', first)).toBe(false)
    expect(await codes.verify('y', second)).toBe(true)
  })

  it('stores only a keyed hash; parallel right answers succeed once', async () => {
    const store = new MemoryOneTimeCodeStore()
    const codes = new OneTimeCodes({ store, secret: 's'.repeat(32) })
    const code = await codes.issue('z')
    expect(JSON.stringify(await store.get('z'))).not.toContain(code)
    const results = await Promise.all([codes.verify('z', code), codes.verify('z', code), codes.verify('z', code)])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(() => new OneTimeCodes({ store })).toThrow(/secret/)
  })
})
