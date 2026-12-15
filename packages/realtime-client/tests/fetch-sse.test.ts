import { describe, expect, it, vi } from 'vitest'
import { createRealtimeClient, fetchEventSource } from '../src/index.js'

/** A fetch answering with these chunks as a text/event-stream body. */
function streamFetch(chunks: string[], status = 200) {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> })
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      },
    })
    return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

const tick = () => new Promise((r) => setTimeout(r, 10))

// LexFirma E8: an EventSource cannot send a Bearer token.
describe('fetchEventSource', () => {
  it('sends the headers and parses events, multi-line data, comments and split CRLF', async () => {
    const { fetchImpl, calls } = streamFetch([
      ': keep-alive\n\n',
      'event: update\ndata: {"a":1}\r',
      '\n\r\nevent: update\ndata: line1\n',
      'data: line2\n\n',
    ])
    const Ctor = fetchEventSource({ fetch: fetchImpl, headers: async () => ({ authorization: 'Bearer t1' }) })
    const source = new Ctor('/live')
    const got: string[] = []
    const onopen = vi.fn()
    const onerror = vi.fn()
    source.onopen = onopen
    source.onerror = onerror
    source.addEventListener('update', (e) => got.push(e.data))
    await tick()
    expect(calls[0]!.headers).toMatchObject({ authorization: 'Bearer t1', accept: 'text/event-stream' })
    expect(onopen).toHaveBeenCalledOnce()
    expect(got).toEqual(['{"a":1}', 'line1\nline2'])
    expect(onerror).toHaveBeenCalledOnce() // the stream ended
  })

  it('a non-2xx answer is an error, never an open', async () => {
    const { fetchImpl } = streamFetch([], 401)
    const source = new (fetchEventSource({ fetch: fetchImpl }))('/live')
    const onopen = vi.fn()
    const errors: unknown[] = []
    source.onopen = onopen
    source.onerror = (e) => void errors.push(e)
    await tick()
    expect(onopen).not.toHaveBeenCalled()
    expect(String(errors[0])).toMatch(/401/)
  })

  it('close() stops it without an error', async () => {
    const { fetchImpl } = streamFetch(['event: x\ndata: 1\n\n'])
    const source = new (fetchEventSource({ fetch: fetchImpl }))('/live')
    const onerror = vi.fn()
    source.onerror = onerror
    source.close()
    await tick()
    expect(onerror).not.toHaveBeenCalled()
  })
})

describe('createRealtimeClient({ transport: "sse", headers })', () => {
  it('reads channel messages over fetch with the token', async () => {
    const { fetchImpl, calls } = streamFetch(['event: created\ndata: {"channel":"firm","data":{"id":7}}\n\n'])
    const client = createRealtimeClient({
      url: '/realtime',
      transport: 'sse',
      headers: { authorization: 'Bearer abc' },
      fetch: fetchImpl,
      reconnect: false,
    })
    const got: unknown[] = []
    client.channel('firm').on('created', (d) => got.push(d))
    client.connect()
    await tick()
    expect(calls[0]!.headers['authorization']).toBe('Bearer abc')
    expect(got).toEqual([{ id: 7 }])
    client.close()
  })

  it('refuses EventSourceImpl together with headers', () => {
    expect(() =>
      createRealtimeClient({ url: '/x', transport: 'sse', headers: {}, EventSourceImpl: class {} as never }),
    ).toThrow(/not both/)
  })
})
