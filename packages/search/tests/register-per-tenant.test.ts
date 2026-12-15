import { describe, expect, it } from 'vitest'
import { createApp, runWithContext, tryCtx } from '@basaltkit/core'
import { defineIndex, MemorySearchDriver, SEARCH, searchPlugin } from '../src/index.js'
import type { IndexDefinition } from '../src/types.js'

/** LexFirma B8 · an index that lives in each tenant's own schema is registered there, on first use. */
class RecordingDriver extends MemorySearchDriver {
  readonly registrations: string[] = []
  failNext = false
  override async register(index: IndexDefinition): Promise<void> {
    const tenant = (tryCtx() as { tenant?: { id?: string } } | undefined)?.tenant?.id ?? '(none)'
    if (this.failNext) {
      this.failNext = false
      throw new Error('backend down')
    }
    this.registrations.push(`${tenant}:${index.name}`)
    await super.register(index)
  }
}

const indexes = [defineIndex({ name: 'parties', fields: ['name'] }), defineIndex({ name: 'busca', fields: ['titulo'] })]
const as = <T>(tenant: string, fn: () => Promise<T>) => runWithContext({ tenant: { id: tenant } } as never, fn)

describe("searchPlugin({ registerIndexes: 'per-tenant' })", () => {
  it('registers nothing at boot, then each tenant once, inside its own context', async () => {
    const driver = new RecordingDriver()
    const app = await createApp({ plugins: [searchPlugin({ driver, indexes, registerIndexes: 'per-tenant' })] }).boot()
    const search = app.container.get(SEARCH)
    expect(driver.registrations).toEqual([])

    await as('acme', () => search.index('parties', { id: '1', name: 'Ana' }))
    await as('acme', () => search.search('parties', 'Ana'))
    await as('globex', () => search.search('busca', 'x'))
    expect(driver.registrations).toEqual(['acme:parties', 'acme:busca', 'globex:parties', 'globex:busca'])
    expect((await as('acme', () => search.search('parties', 'Ana'))).hits).toHaveLength(1)
    await app.shutdown()
  })

  it('a failed registration is retried on the next call', async () => {
    const driver = new RecordingDriver()
    const app = await createApp({ plugins: [searchPlugin({ driver, indexes, registerIndexes: 'per-tenant' })] }).boot()
    const search = app.container.get(SEARCH)
    driver.failNext = true
    await expect(as('acme', () => search.search('parties', 'x'))).rejects.toThrow('backend down')
    await as('acme', () => search.search('parties', 'x'))
    expect(driver.registrations).toEqual(['acme:parties', 'acme:busca'])
    await app.shutdown()
  })

  it("the default ('boot') registers once at boot, outside any tenant; registerIndexes() on demand", async () => {
    const driver = new RecordingDriver()
    const app = await createApp({ plugins: [searchPlugin({ driver, indexes })] }).boot()
    expect(driver.registrations).toEqual(['(none):parties', '(none):busca'])
    await as('acme', () => app.container.get(SEARCH).search('parties', 'x'))
    expect(driver.registrations).toHaveLength(2)
    await as('acme', () => app.container.get(SEARCH).registerIndexes())
    expect(driver.registrations.slice(2)).toEqual(['acme:parties', 'acme:busca'])
    await app.shutdown()
  })
})
