---
'@basaltkit/hono': patch
---

Faster request handling. Measured against the previous version on @hono/node-server: GET +48%, POST with a JSON body +104%, and p99 latency halved on POST.

- **Reading the body on @hono/node-server.** The body now comes straight from the Node request, without building a web `Request` and stream first.
  - The byte limit still counts the bytes actually received, so a chunked body over `bodyLimit` is still a 413.
  - Other runtimes (Bun, Deno, Workers, `app.request()`) keep the previous path, and so does a request whose body a middleware already touched.
- **`request.url`** is cut out of the URL string instead of being parsed with `new URL()`. The value is unchanged: path plus query string.
- **Apps with no `http.use()` pre-hooks** no longer build the neutral request twice.
- **Responses** are built without copying their headers. Content types and every header, multiple `set-cookie` included, are unchanged.
