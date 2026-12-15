---
'@basaltkit/http': minor
'@basaltkit/fastify': minor
'@basaltkit/express': minor
'@basaltkit/hono': minor
'@basaltkit/mcp': minor
'@basaltkit/prisma': minor
---

Errors can be mapped to responses, and the toolkit's messages translated. `httpErrorsPlugin({ map, messages })`: `map` turns an error with no status (a driver's, a library's) into a toolkit error, before the mappers packages add to the new `HTTP_ERROR_MAPPERS` bucket; `messages` rewrites the client-facing message of any code (`NOT_FOUND`, `HTTP_VALIDATION`, `AUTH_REQUIRED`, …) with a string or a function of the body. It applies on Fastify, Express and Hono alike — in a route, before it (a pre-hook), to the 404 of an unknown path — and to `@basaltkit/mcp` tool results; the reporter still gets the original error. `errorResponderFor(container)` is what the adapters call.

`prismaPlugin` registers `prismaErrorMapper` by default (`httpErrors: false` turns it off): a unique violation `P2002` answers 409 `DB_UNIQUE_VIOLATION` with `details.fields`, a foreign key `P2003` 409 `DB_FOREIGN_KEY_VIOLATION`, `P2025` 404 `DB_RECORD_NOT_FOUND`, an unreachable database 503 `DB_UNREACHABLE` — all previously 500. Other Prisma errors stay 500, and the driver's text never reaches the client.
