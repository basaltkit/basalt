---
'@basaltkit/realtime-client': minor
---

SSE with headers. `createRealtimeClient({ transport: 'sse', headers })` sends headers with the stream — a `Bearer` token, or a function called on every reconnect for a refreshed one — by reading the stream over `fetch`, since the browser's `EventSource` cannot send any. `fetch` and `credentials` are accepted too, and the reader is exported as `fetchEventSource()`, an `EventSourceCtor`.
