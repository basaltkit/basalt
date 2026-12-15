---
'@basaltkit/express': patch
'@basaltkit/hono': patch
---

A handler that sets two `Set-Cookie` headers now sends both. Before, on Express and Hono the second replaced the first, while Fastify already appended them. A new parity test checks this on all three adapters.
