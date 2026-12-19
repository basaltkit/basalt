import { describe, expect, it } from 'vitest'
import { lockfileFrameworkVersions } from '../src/project/doctor.js'

// SmartLand obs. 4: doctor read node_modules/.pnpm, where orphans linger.
describe('lockfileFrameworkVersions', () => {
  it('reads lockfile v9 keys, ignoring peer suffixes and other scopes', () => {
    const lock = [
      "lockfileVersion: '9.0'",
      'packages:',
      "  '@basaltkit/permissions@5.3.0':",
      '    resolution: {}',
      "  '@basaltkit/permissions@5.2.0':",
      "  '@other/permissions@1.0.0':",
      'snapshots:',
      "  '@basaltkit/permissions@5.3.0(zod@4.1.0)': {}",
      "  '@basaltkit/core@1.7.0': {}",
    ].join('\n')
    const found = lockfileFrameworkVersions(lock)
    expect([...found.get('@basaltkit/permissions')!].sort()).toEqual(['5.2.0', '5.3.0'])
    expect([...found.get('@basaltkit/core')!]).toEqual(['1.7.0'])
    expect(found.has('@other/permissions')).toBe(false)
  })

  it('reads lockfile v6 keys', () => {
    const found = lockfileFrameworkVersions("lockfileVersion: '6.0'\npackages:\n  /@basaltkit/auth@5.13.0(zod@4.1.0):\n    resolution: {}\n")
    expect([...found.get('@basaltkit/auth')!]).toEqual(['5.13.0'])
  })

  it('ignores dependency lines (deeper indentation) and workspace links', () => {
    const found = lockfileFrameworkVersions("importers:\n  .:\n    dependencies:\n      '@basaltkit/core':\n        specifier: ^1.0.0\n        version: link:../core\n")
    expect(found.size).toBe(0)
  })
})
