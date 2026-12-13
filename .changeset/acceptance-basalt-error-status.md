---
'@basaltkit/core': minor
---

`BasaltError` takes an optional `status` (`new BasaltError(code, message, { status: 404, details })`) and types it (`error.status?: number`). The HTTP adapters already mapped any `BasaltError` with a numeric `status` to that status and the standard error body; until now the status could only be set by declaring an untyped `readonly status` field on a subclass (still supported, and it wins over the option). Services can throw HTTP-mappable domain errors without `HttpError`.
