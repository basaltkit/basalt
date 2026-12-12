import { describe, expect, it } from 'vitest'
import { createApp } from '@basaltkit/core'
import { MemoryOutboxStore, Outbox, OUTBOX, outboxPlugin } from '../src/index.js'

/**
 * BK-U12 · A command or a test must be able to drain the outbox at a known
 * moment through the plugin's own relay, without repeating its `dispatch`.
 */
describe('Outbox.relay()', () => {
  it('delivers with the dispatch the plugin was given', async () => {
    const delivered: string[] = []
    const app = await createApp({
      plugins: [outboxPlugin({ dispatch: async (entry) => void delivered.push(entry.event) })],
    }).boot()
    const outbox = app.container.get(OUTBOX)
    await outbox.enqueue('invoice.issued', { id: 1 })
    const result = await outbox.relay()
    expect(result.published).toBe(1)
    expect(delivered).toEqual(['invoice.issued'])
    await app.shutdown()
  })

  it('an Outbox without dispatch refuses relay() and flush() with no argument', async () => {
    const outbox = new Outbox(new MemoryOutboxStore())
    await expect(outbox.relay()).rejects.toThrow(/no dispatch/)
    await expect(outbox.flush()).rejects.toThrow(/no dispatch/)
    // an explicit dispatch still works
    await outbox.enqueue('x', {})
    expect((await outbox.flush(async () => {})).published).toBe(1)
  })
})
