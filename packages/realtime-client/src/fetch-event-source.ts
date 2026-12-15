import type { EventSourceCtor, EventSourceLike } from './transport.js'

/** Request headers, or a function giving them — called on every (re)connect, so a refreshed token is used. */
export type SseHeaders = Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>)

export interface FetchEventSourceOptions {
  /** Headers sent with the stream request (e.g. `Authorization: Bearer …`). */
  headers?: SseHeaders
  /** The `fetch` to use. Default: the global one. */
  fetch?: typeof fetch
  /** Sent as `credentials` (cookies on a cross-origin stream). Default: the browser's (`same-origin`). */
  credentials?: 'omit' | 'same-origin' | 'include'
}

type Listener = (event: { data: string }) => void

/**
 * An {@link EventSourceCtor} over `fetch`, for what the browser's `EventSource`
 * cannot do: send headers. The native one takes a URL and nothing else, so an
 * app whose session is a `Bearer` token (not a cookie) had to write its own SSE
 * client. This one reads the same `text/event-stream` wire format (`event:`,
 * `data:`, comments, multi-line data) and behaves like an `EventSource` for
 * `createRealtimeClient` — `onopen`, `onerror`, `addEventListener(event)`.
 *
 * A non-2xx answer, a network error or the end of the stream calls `onerror`;
 * reconnecting is the realtime client's job (its backoff), not this one's.
 */
export function fetchEventSource(options: FetchEventSourceOptions = {}): EventSourceCtor {
  return class FetchEventSource implements EventSourceLike {
    onopen: (() => void) | null = null
    onerror: ((error: unknown) => void) | null = null
    private readonly listeners = new Map<string, Set<Listener>>()
    private readonly controller = new AbortController()
    private closed = false

    constructor(url: string) {
      // Started on the next tick, so the caller can attach onopen/onerror first.
      queueMicrotask(() => void this.run(url))
    }

    addEventListener(type: string, listener: Listener): void {
      let set = this.listeners.get(type)
      if (!set) this.listeners.set(type, (set = new Set()))
      set.add(listener)
    }

    close(): void {
      this.closed = true
      this.controller.abort()
    }

    private async run(url: string): Promise<void> {
      try {
        const fetchImpl = options.fetch ?? globalThis.fetch
        if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation; pass fetch.')
        const extra = typeof options.headers === 'function' ? await options.headers() : (options.headers ?? {})
        const response = await fetchImpl(url, {
          headers: { accept: 'text/event-stream', ...extra },
          signal: this.controller.signal,
          cache: 'no-store',
          ...(options.credentials ? { credentials: options.credentials } : {}),
        })
        if (!response.ok || !response.body) throw new Error(`SSE request failed with status ${response.status}`)
        if (this.closed) return
        this.onopen?.()
        await this.read(response.body)
        if (!this.closed) this.onerror?.(new Error('SSE stream ended'))
      } catch (error) {
        if (!this.closed) this.onerror?.(error)
      }
    }

    private async read(body: ReadableStream<Uint8Array>): Promise<void> {
      const reader = body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let event = ''
      let data: string[] = []
      const dispatch = () => {
        if (data.length > 0) {
          const payload = { data: data.join('\n') }
          for (const listener of this.listeners.get(event || 'message') ?? []) listener(payload)
        }
        event = ''
        data = []
      }
      for (;;) {
        const { done, value } = await reader.read()
        if (done || this.closed) return
        buffer += decoder.decode(value, { stream: true })
        // A CR at the end of a chunk may be the first half of a CRLF: keep it,
        // or the LF opening the next chunk reads as an empty line and
        // dispatches the event early.
        const held = buffer.endsWith('\r') ? '\r' : ''
        const lines = (held ? buffer.slice(0, -1) : buffer).split(/\r\n|\r|\n/)
        buffer = (lines.pop() ?? '') + held
        for (const line of lines) {
          if (line === '') {
            dispatch()
            continue
          }
          if (line.startsWith(':')) continue // comment / keep-alive
          const colon = line.indexOf(':')
          const field = colon === -1 ? line : line.slice(0, colon)
          let value = colon === -1 ? '' : line.slice(colon + 1)
          if (value.startsWith(' ')) value = value.slice(1)
          if (field === 'event') event = value
          else if (field === 'data') data.push(value)
        }
      }
    }
  }
}
