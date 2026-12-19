import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// BK-020 (SmartLand): the deploy config's env typing, checked the way an app
// compiles it — a standalone strict tsconfig, not the monorepo's.
describe('deploy config env typing (BK-020)', () => {
  it('untyped dockerInfra()/external() compile, and PrefixedEnv names the prefixed keys', () => {
    const tsc = fileURLToPath(new URL('../node_modules/.bin/tsc', import.meta.url))
    const project = fileURLToPath(new URL('./fixtures/env-typing/tsconfig.json', import.meta.url))
    let output = ''
    try {
      execFileSync(tsc, ['-p', project, '--pretty', 'false'], { encoding: 'utf8' })
    } catch (error) {
      output = String((error as { stdout?: string }).stdout ?? error)
    }
    expect(output).toBe('')
  }, 120_000)
})
