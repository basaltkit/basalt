import { describe, expect, it } from 'vitest'
import { Container, createToken, UnknownTokenError } from '../src/index.js'

/** LexFirma B18: two copies of a package each create their own `fastify` token. */
describe('UnknownTokenError names a duplicate package copy', () => {
  it('says two copies are installed when a namesake token has a provider', () => {
    const fromCopyA = createToken<string>('fastify')
    const fromCopyB = createToken<string>('fastify')
    const root = new Container().singleton(fromCopyA, () => 'app')
    const scope = root.createScope()
    const error = (() => {
      try {
        scope.get(fromCopyB)
      } catch (e) {
        return e
      }
    })()
    expect(error).toBeInstanceOf(UnknownTokenError)
    expect((error as Error).message).toMatch(/Two copies of the package/)
    expect((error as Error).message).toMatch(/pnpm why/)
    expect((error as UnknownTokenError).code).toBe('DI_UNKNOWN_TOKEN')
  })

  it('keeps the plain message when nothing by that name is registered', () => {
    expect(() => new Container().get(createToken('fastify'))).toThrow(/No provider registered for token "fastify"\. Register it/)
  })
})
