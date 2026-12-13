---
'@basaltkit/http': minor
'@basaltkit/fastify': minor
'@basaltkit/express': minor
'@basaltkit/hono': minor
'@basaltkit/logger': minor
---

Request-failure reports go to the app's logger and carry the request id, on every adapter.

- `HttpErrorReport.requestId`: a failure inside a route reports the request's `x-request-id` (inbound or generated), so the log line joins the client's report; `reportHttpError` writes it as a field. New `requestIdOf(reply)`.
- Default sink: `loggerPlugin` offers the app's `LOGGER` under the new `HTTP_LOG_SINK` metadata bucket (`'http:log-sink'`), and the adapters resolve their reporter at boot with the new `resolveErrorReporter(container, onError)`: an explicit `onError` still wins; otherwise 4xx (`warn`) and 5xx (`error`) reports land in the app's structured, redacted log instead of the console. Apps without `loggerPlugin` keep the previous fallback (Fastify's real logger, else the console).

Behaviour change: apps with `loggerPlugin` and no `onError` no longer print `[basalt:http] request …` lines to the console; those records now come through their logger, at its level.
