import type { IncomingMessage } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { Container, createToken, definePlugin, ensureMetadata } from '@basaltkit/core'
import {
  notFoundBodyFor,
  HttpServerCollector,
  HTTP_SERVER,
  runRoute,
  errorResponderFor,
  toErrorResponse,
  reportHttpError,
  requestIdOf,
  resolveErrorReporter,
  RequestDisposers,
  type RequestDisposer,
  type HttpErrorReporter,
  type HttpReply,
  type HttpRequest,
  type BasaltRoute,
  type RequestEnricher,
  type RouteGuard,
  isSseResponse,
  sseProducerOf,
  driveSse,
  SSE_HEADERS,
  assertRoutesGuarded,
  isUploadBody,
  isRawBody,
  rawBodyRouteMatcher,
  isStreamResponse,
  streamPayloadOf,
  nodeStreamFrom,
  openStreamPump,
  destroyStreamSource,
  type StreamPayload,
  DEFAULT_BODY_LIMIT,
  isJsonMediaType,
  mediaTypeOf,
  DEFAULT_TRUST_PROXY,
  type TrustProxy,
} from '@basaltkit/http'
import express, { type Express, type NextFunction, type Request, type Response } from 'express'

export const EXPRESS = createToken<Express>('express')

/**
 * Requests whose JSON body was empty. body-parser turns an empty JSON body
 * into `{}`; Fastify and Hono hand over `undefined` ("no body"), and so does
 * this adapter — a bodiless POST that still sends `content-type:
 * application/json` must not validate as an empty object on one adapter only.
 */
const EMPTY_JSON = new WeakSet<object>()

function toNeutralRequest(req: Request): HttpRequest {
  return {
    method: req.method,
    url: req.originalUrl,
    headers: req.headers,
    params: req.params as Record<string, string>,
    query: req.query,
    body: EMPTY_JSON.has(req) ? undefined : req.body,
    ...(req.ip ? { ip: req.ip } : {}),
    ...(req.route?.path ? { routePattern: String(req.route.path) } : {}),
    raw: req,
  }
}

/** Neutral reply backed by an Express `res`. */
class ExpressReply implements HttpReply {
  private _status = 200
  private _sent = false
  constructor(private readonly res: Response) {}

  get sent(): boolean {
    return this._sent
  }
  get statusCode(): number {
    return this._status
  }
  get raw(): unknown {
    return this.res
  }
  code(status: number): this {
    this._status = status
    return this
  }
  header(name: string, value: string): this {
    // Each Set-Cookie is its own header line: a second cookie must not replace
    // the first (Fastify appends them too).
    if (name.toLowerCase() === 'set-cookie') this.res.append('set-cookie', value)
    else this.res.setHeader(name, value)
    return this
  }
  send(payload: unknown): this {
    this._sent = true
    this.res.status(this._status)
    if (payload === undefined || payload === null) this.res.end()
    else if (typeof payload === 'string') {
      // Express's `res.send(string)` defaults to text/html — a handler echoing
      // its input would be a reflected XSS on this adapter alone. A string is
      // text, as on Fastify and Hono, unless the handler said otherwise.
      if (!this.res.getHeader('content-type')) this.res.setHeader('content-type', 'text/plain; charset=utf-8')
      this.res.send(payload)
    } else this.res.json(payload)
    return this
  }
}

type Register = (path: string, handler: (req: Request, res: Response, next: NextFunction) => unknown) => void

/**
 * The `type` tags body-parser puts on the errors it raises. Only these mark an
 * error as body-parser's own: any other library may set a string `type` too —
 * a payment SDK's `{ type: 'invalid_request_error', statusCode: 401 }` is a
 * failed upstream call, a server error, and must not become "400 Malformed
 * request body" on this adapter while Fastify and Hono answer 500.
 */
const BODY_PARSER_ERRORS = new Set([
  'charset.unsupported',
  'encoding.unsupported',
  'entity.parse.failed',
  'entity.too.large',
  'entity.verify.failed',
  'parameters.too.many',
  'request.aborted',
  'request.size.invalid',
  'stream.encoding.set',
  'stream.not.readable',
])

/**
 * Maps an error raised outside the route pipeline (body-parser, a pre-hook,
 * an edge route) to the neutral envelope. Body-parser errors keep their 4xx
 * status with a fixed message; everything else goes through `toErrorResponse`,
 * so no stack, path or driver message ever reaches the client.
 */
function toMiddlewareErrorResponse(error: unknown, container?: Container): ReturnType<typeof toErrorResponse> {
  const status =
    (error as { status?: unknown; statusCode?: unknown } | null)?.status ??
    (error as { statusCode?: unknown } | null)?.statusCode
  const { type } = (error ?? {}) as { type?: unknown }
  const fromBodyParser = typeof type === 'string' && BODY_PARSER_ERRORS.has(type)
  // The router raises a 400 URIError for a path parameter that is not valid
  // percent-encoding (`/items/%E0%A4%A`): a client error, not a server bug.
  const fromRouter = error instanceof URIError
  if (typeof status === 'number' && status >= 400 && status < 500 && (fromBodyParser || fromRouter)) {
    if (status === 413) {
      return {
        status,
        body: {
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Request body is too large.',
          },
        },
      }
    }
    if (status === 415) {
      return {
        status,
        body: {
          error: {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: 'Unsupported request body encoding.',
          },
        },
      }
    }
    const message = fromRouter ? 'Malformed request path.' : 'Malformed request body.'
    return { status: 400, body: { error: { code: 'BAD_REQUEST', message } } }
  }
  return errorResponderFor(container)(error)
}

/**
 * Reports a failed request without ever letting the reporter itself break the
 * response: a throwing `onError` would otherwise reach Express's finalhandler
 * (an HTML page with the reporter's stack and message) or, on Express 4, an
 * unhandled rejection.
 */
/** `{ requestId }` for a report, when a route ran for this reply. */
function requestIdEntry(reply: object): { requestId?: string } {
  const requestId = requestIdOf(reply)
  return requestId ? { requestId } : {}
}

function reportSafely(onError: HttpErrorReporter | undefined, entry: Parameters<HttpErrorReporter>[0]): void {
  try {
    if (onError) onError(entry)
    else reportHttpError(entry)
  } catch {
    /* a broken reporter must not change what the client receives */
  }
}

/**
 * The untouched bytes of a request an Express body parser already read.
 *
 * `express.json()` is mounted on the whole app, so for a `rawBody()` route the
 * neutral "leave it unread" marker is not enough on its own: by the time the
 * route runs, body-parser may already have consumed the stream. Its `verify`
 * hook is the one place the original bytes still exist, and this is where they
 * are kept — in a WeakMap keyed by the request, so nothing is added to the
 * request object and the buffer dies with it.
 */
const CAPTURED = new WeakMap<object, Buffer>()

/**
 * A body-parser `verify` hook that keeps the untouched bytes for `rawBody()`
 * routes. `expressPlugin` installs it automatically on the parsers it mounts;
 * pass it yourself when you bring your own app with its own parsers:
 *
 * ```ts
 * app.use(express.json({ verify: captureRawBody }))
 * app.use(express.urlencoded({ extended: false, verify: captureRawBody }))
 * ```
 *
 * It only stores a reference to the buffer body-parser has already allocated,
 * so it costs nothing beyond keeping it alive for the length of the request.
 */
export function captureRawBody(req: unknown, _res: unknown, buf: Buffer): void {
  if (typeof req === 'object' && req !== null && Buffer.isBuffer(buf)) CAPTURED.set(req, buf)
}

/**
 * The bytes kept for this request, from our own `verify` hook or from the
 * `req.rawBody` convention an app may already be using. `undefined` when
 * nothing captured them.
 */
function capturedRawBody(req: Request): Buffer | undefined {
  const mine = CAPTURED.get(req)
  if (mine !== undefined) return mine
  const theirs = (req as Request & { rawBody?: unknown }).rawBody
  if (Buffer.isBuffer(theirs)) return theirs
  if (typeof theirs === 'string') return Buffer.from(theirs, 'utf8')
  return undefined
}

/** True once a body parser has consumed the stream — `req` can no longer be read. */
const bodyAlreadyRead = (req: Request): boolean =>
  (req as Request & { _body?: unknown })._body === true || req.readableEnded

/**
 * Hands a `rawBody()` route its bytes, whichever way they survived.
 *
 * The parsers `expressPlugin` mounts step aside for these paths, so the
 * stream is normally still unread and streams straight into the pipeline's
 * capped reader — guards first, nothing parsed. When some other parser got
 * there first (an app that brought its own `express.json()`), the captured
 * buffer is used instead. When neither holds, nothing is set and the pipeline
 * fails closed with `RAW_BODY_UNAVAILABLE` rather than verifying a signature
 * against a message nobody sent.
 */
function attachRawBody(request: HttpRequest, req: Request): void {
  const captured = capturedRawBody(req)
  if (captured !== undefined) request.bodyBytes = captured
  else if (!bodyAlreadyRead(req)) request.bodyStream = req
}

/**
 * The sink for the disposers enrichers return. They run exactly once, when
 * BOTH the route pipeline (`runRoute`) has settled AND the Node response has
 * finished or closed — so a client that aborts while the handler is still
 * running never pulls a resource (a leased database client) out from under
 * it, and an event stream or a streamed body that outlives the
 * handler is still covered until its last byte or its abort. Listeners are
 * attached only when a disposer shows up, so routes without one pay nothing.
 */
function disposeAfterResponse(
  res: Response,
  onError: (error: unknown) => void,
): { onDispose: (disposer: RequestDisposer) => void; settled: () => void } {
  let disposers: RequestDisposers | undefined
  let handlerSettled = false
  let responseEnded = false
  const runIfDone = (): void => {
    if (disposers && handlerSettled && responseEnded) void disposers.run()
  }
  return {
    onDispose(disposer) {
      if (!disposers) {
        disposers = new RequestDisposers(onError)
        // Already over (the client left while an enricher was awaiting):
        // 'close' has fired and will not again.
        if (res.writableFinished || res.destroyed) responseEnded = true
        else {
          const ended = (): void => {
            responseEnded = true
            runIfDone()
          }
          res.once('finish', ended)
          res.once('close', ended)
        }
      }
      // After run(), add() disposes a late arrival at once. A FIRST
      // registration that arrives when both conditions already hold (a
      // handler's timer firing after the reply, a hook on the finished
      // request context) has no event left to wait for: run it now.
      disposers.add(disposer)
      runIfDone()
    },
    settled() {
      handlerSettled = true
      runIfDone()
    },
  }
}

function basaltHandler(
  definition: BasaltRoute,
  container: Container | undefined,
  enrichers: RequestEnricher[],
  guards: RouteGuard[],
  onError?: HttpErrorReporter,
) {
  return async (req: Request, res: Response): Promise<void> => {
    const reply = new ExpressReply(res)
    const disposal = disposeAfterResponse(res, (error) =>
      reportSafely(onError, {
        error,
        status: 500,
        code: 'REQUEST_DISPOSER_FAILED',
        method: req.method,
        url: req.originalUrl,
      }),
    )
    try {
      const request = toNeutralRequest(req)
      // An upload() route streams the raw body. `express.json()` and
      // `express.urlencoded()` skip multipart/form-data, so `req` is unread.
      if (isUploadBody(definition.body)) request.bodyStream = req
      else if (isRawBody(definition.body)) attachRawBody(request, req)
      const result = await runRoute(definition, request, reply, {
        ...(container ? { container } : {}),
        enrichers,
        guards,
        onDispose: disposal.onDispose,
      }).finally(disposal.settled)
      if (isSseResponse(result)) {
        res.writeHead(200, SSE_HEADERS)
        // Headers go out now, not with the first event: a stream that starts
        // quiet must still open (EventSource `open`) — as it does on Hono.
        res.flushHeaders()
        await driveSse(sseProducerOf(result), {
          write: (frame) => void res.write(frame),
          end: () => res.end(),
          onClose: (listener) => req.on('close', listener),
        })
        return
      }
      if (isStreamResponse(result)) {
        await sendStream(req, res, streamPayloadOf(result), onError)
        return
      }
      if (!reply.sent) reply.send(result)
    } catch (error) {
      const { status, body } = errorResponderFor(container)(error)
      // This adapter previously reported nothing at all — a 500 reached the
      // client and left no trace whatsoever on the server.
      reportSafely(onError, {
        error,
        status,
        code: body.error.code,
        method: req.method,
        url: req.originalUrl,
        ...requestIdEntry(reply),
      })
      if (!res.headersSent) res.status(status).json(body)
    }
  }
}

/**
 * A stream ending because the other side went away, not because the payload
 * failed — a client that closed the tab is not a server error worth alerting on.
 */
const clientGone = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ERR_STREAM_DESTROYED' || code === 'EPIPE' || code === 'ECONNRESET'
}

/**
 * Sends a `stream()` response over Express.
 *
 * The first chunk is pulled before anything is written, so a source that fails
 * immediately still becomes a normal JSON error response instead of a dead
 * socket. Headers then go through `setHeader`, flushed by the first byte, and
 * `pipeline()` carries the backpressure, destroys the source when the client
 * disconnects, and — once bytes are on the wire — destroys the response rather
 * than appending anything to a body that is already partly sent.
 */
async function sendStream(
  req: Request,
  res: Response,
  payload: StreamPayload,
  onError?: HttpErrorReporter,
): Promise<void> {
  if (req.method === 'HEAD') {
    destroyStreamSource(payload.source)
    res.writeHead(payload.status, payload.headers)
    res.end()
    return
  }
  // Throws before any header is written when the source fails at once — the
  // handler's catch then answers with the neutral JSON envelope.
  const { pump, first } = await openStreamPump(payload.source)
  const body = nodeStreamFrom(pump, first)
  res.statusCode = payload.status
  for (const [name, value] of Object.entries(payload.headers)) res.setHeader(name, value)
  try {
    await pipeline(body, res)
  } catch (error) {
    const gone = clientGone(error)
    if (!res.headersSent && !gone) {
      // Nothing reached the client: drop the streaming headers so the normal
      // error path can answer with JSON.
      for (const name of Object.keys(payload.headers)) res.removeHeader(name)
      throw error
    }
    // Bytes are on the wire (or the client already left): destroying the
    // response is the only honest ending — never an error payload appended to
    // a partly sent body.
    if (!res.destroyed) res.destroy()
    if (!gone) {
      reportSafely(onError, {
        error,
        status: 500,
        code: 'STREAM_FAILED',
        method: req.method,
        url: req.originalUrl,
      })
    }
  }
}

/** Mounts Basalt routes on an Express app (usable without the plugin). */
export function registerRoutes(
  app: Express,
  routes: BasaltRoute[],
  container?: Container,
  enrichers: RequestEnricher[] = [],
  guards: RouteGuard[] = [],
  onError?: HttpErrorReporter,
): void {
  const router = app as unknown as Record<string, Register>
  for (const definition of routes) {
    router[definition.method.toLowerCase()]!(
      definition.url,
      basaltHandler(definition, container, enrichers, guards, onError),
    )
  }
}

export interface ExpressPluginOptions {
  routes?: BasaltRoute[]
  /**
   * Waives the boot-time check that every route declaring security meta
   * (`auth`, `can`, `teamRole`) has a registered guard enforcing it. Pass
   * `true` to waive everything (e.g. authentication handled at an outer
   * edge/gateway), or an array of specific keys. Default: fail loud at boot.
   * It never waives the route-meta validators plugins register
   * (`META_VALIDATORS_BUCKET`, e.g. teamsPlugin refusing an unknown
   * `meta.teamRole`) — those also run at boot and fail it.
   */
  allowUnguardedMeta?: boolean | string[]
  /** Bring your own Express app; otherwise one is created with `express.json()`. */
  app?: Express
  /**
   * Which proxies to believe about the client address (`req.ip`): see
   * `TrustProxy` in @basaltkit/http — the same values on every adapter. Set as
   * Express's `trust proxy`. Default `'loopback'` on the app this plugin
   * creates; an app you bring keeps its own setting unless you pass this.
   */
  trustProxy?: TrustProxy
  /**
   * Maximum size, in bytes, of a JSON or form body the adapter parses; a
   * larger one is answered 413. Default: 1 MiB (`DEFAULT_BODY_LIMIT`), the
   * same as Fastify and Hono — body-parser's own default is 100 KiB.
   * `upload()` and `rawBody()` routes carry their own limits.
   */
  bodyLimit?: number
  /**
   * Serve the neutral JSON body (`NOT_FOUND_RESPONSE` from @basaltkit/http)
   * for unmatched routes, identical across all adapters, instead of Express's
   * HTML default. Default: true. Pass false to keep Express's own handling
   * (e.g. when the app mounts its own catch-all after boot).
   */
  /**
   * Where failed requests are reported. Default: 5xx via `console.error` (with
   * the stack) and 4xx via `console.warn`, prefixed `[basalt:http]`. Pass your
   * own to route them into a real logger, or `() => {}` to silence them.
   */
  onError?: HttpErrorReporter
  notFound?: boolean
  /**
   * Mount a final error middleware that turns errors raised outside a route
   * (malformed/oversized bodies, a failing pre-hook) into the neutral JSON
   * envelope instead of Express's default HTML page, which includes the stack
   * trace unless `NODE_ENV=production`. Default: true. Pass false only if you
   * mount your own `(err, req, res, next)` handler after boot.
   */
  errorHandler?: boolean
}

/**
 * Runs Basalt on Express. The same routes, enrichers, guards and edge plugins
 * you register for Fastify work unchanged — resolve `EXPRESS` for the app to
 * `listen()`.
 */
export function expressPlugin(options: ExpressPluginOptions = {}) {
  const collector = new HttpServerCollector()
  return definePlugin({
    name: 'basalt:express',
    register({ container }) {
      container.singleton(EXPRESS, () => {
        const created = options.app === undefined
        const app = options.app ?? express()
        // `?a=1&a=2` → `{ a: ['1', '2'] }` and `?c[d]=4` → `{ 'c[d]': '4' }`,
        // as on Fastify and Hono. Express 5's default already; Express 4
        // defaults to `qs` (nested objects), so it is pinned on the app this
        // plugin creates. An app you bring keeps its own setting.
        if (created) app.set('query parser', 'simple')
        if (options.trustProxy !== undefined || created) app.set('trust proxy', options.trustProxy ?? DEFAULT_TRUST_PROXY)
        // Routing matches Fastify and Hono: `/Admin` and `/admin/` are not
        // `/admin`. Express defaults to both being the same route — which a
        // path-based pre-hook (`url.startsWith('/admin')`) would not see.
        if (created) {
          app.set('case sensitive routing', true)
          app.set('strict routing', true)
        }
        const routes = options.routes ?? []
        const limit = options.bodyLimit ?? DEFAULT_BODY_LIMIT
        // Only when a rawBody() route exists: otherwise nothing is kept past
        // parsing and no path is matched per request.
        const raw = routes.some((definition) => isRawBody(definition.body))
        // Express routes case-insensitively unless told otherwise; the matcher
        // must agree, or `/HOOK` reaches the rawBody() route pre-parsed.
        const isRawBodyPath = rawBodyRouteMatcher(routes, {
          caseInsensitive: app.get('case sensitive routing') !== true,
        })
        const skip = (req: IncomingMessage): boolean => raw && isRawBodyPath(req.method ?? 'GET', req.url ?? '/')
        const verify = (req: IncomingMessage, res: unknown, buf: Buffer): void => {
          if (raw) captureRawBody(req, res, buf)
        }
        app.use(
          express.json({
            limit,
            // Exactly `application/json` or a `+json` type, parameters ignored —
            // the same rule on every adapter. `text/plain; application/json`
            // (CORS-safelisted, no preflight) is not JSON.
            type: (req) => isJsonMediaType(req.headers['content-type']) && !skip(req),
            verify: (req, res, buf) => {
              if (buf.length === 0) EMPTY_JSON.add(req)
              verify(req, res, buf)
            },
          }),
        )
        // HTML forms and the SAML ACS binding post application/x-www-form-urlencoded.
        app.use(
          express.urlencoded({
            extended: false,
            limit,
            type: (req) => mediaTypeOf(req.headers['content-type']) === 'application/x-www-form-urlencoded' && !skip(req),
            verify,
          }),
        )
        return app
      })
      container.singleton(HTTP_SERVER, () => collector)
    },
    boot({ container, hooks }) {
      // The caller's onError, else the app's logger (HTTP_LOG_SINK), else the console.
      const onError = resolveErrorReporter(container, options.onError)
      const app = container.get(EXPRESS)
      const routes = options.routes ?? []
      const metadata = ensureMetadata(container)
      const enrichers = metadata.get<RequestEnricher>('http:enrichers')
      const guards = metadata.get<RouteGuard>('http:guards')
      // Fail loud BEFORE traffic if a route declares security meta (auth/can/
      // teamRole) that no registered guard enforces — it would serve open —
      // or meta a plugin's validator refuses (e.g. an unknown teamRole).
      assertRoutesGuarded(routes, container, options.allowUnguardedMeta)
      const router = app as unknown as Record<string, Register>

      // Mount everything once edge plugins have registered their hooks/routes,
      // in the order Express needs: after-hooks → pre-hooks → routes.
      hooks.on('app:booted', () => {
        if (collector.afterHooks.length) {
          app.use((req: Request, res: Response, next: NextFunction) => {
            const start = Date.now()
            // 'finish' alone never fires for a response the client abandoned
            // (a closed tab mid-stream): the after-hooks — metrics' in-flight
            // gauge, a tracing span — would never see that request end.
            // 'close' follows 'finish' on a completed response, so run once.
            let done = false
            const after = () => {
              if (done) return
              done = true
              // The response is already gone: a failing after-hook is reported,
              // never left as an unhandled rejection.
              collector
                .runAfter(toNeutralRequest(req), new ExpressReply(res), res.statusCode, Date.now() - start)
                .catch((error: unknown) =>
                  reportSafely(onError, {
                    error,
                    status: 500,
                    code: 'AFTER_HOOK_FAILED',
                    method: req.method,
                    url: req.originalUrl,
                  }),
                )
            }
            res.on('finish', after)
            res.on('close', after)
            next()
          })
        }
        const preHooked = new WeakSet<Request>()
        app.use(async (req: Request, res: Response, next: NextFunction) => {
          preHooked.add(req)
          try {
            const reply = new ExpressReply(res)
            if (await collector.runPre(toNeutralRequest(req), reply)) return
          } catch (error) {
            // Express 4 does not catch a rejected async middleware.
            return next(error)
          }
          next()
        })
        registerRoutes(app, routes, container, enrichers, guards, onError)
        // Edge routes that declared meta (`addRoute(…, meta)`) are ordinary
        // routes: checked, piped through enrichers and guards, and listed.
        const declared = collector.declaredRoutes()
        if (declared.length > 0) {
          assertRoutesGuarded(declared, container, options.allowUnguardedMeta)
          registerRoutes(app, declared, container, enrichers, guards, onError)
          for (const definition of declared) {
            metadata.add('http:routes', { method: definition.method, url: definition.url, meta: definition.meta ?? {} })
          }
        }
        for (const { method, url, handler } of collector.bareRoutes()) {
          router[method.toLowerCase()]!(url, async (req: Request, res: Response, next: NextFunction) => {
            try {
              const reply = new ExpressReply(res)
              const result = await handler({
                request: toNeutralRequest(req),
                reply,
              })
              if (!reply.sent) reply.send(result)
            } catch (error) {
              next(error)
            }
          })
        }
        // Mounted last, so anything unmatched gets the neutral JSON 404
        // instead of Express's HTML default.
        if (options.notFound !== false) {
          app.use((_req: Request, res: Response) => {
            if (!res.headersSent) res.status(404).json(notFoundBodyFor(container))
          })
        }
        if (options.errorHandler !== false) {
          app.use(async (error: unknown, req: Request, res: Response, next: NextFunction) => {
            if (res.headersSent) return next(error)
            const { status, body } = toMiddlewareErrorResponse(error, container)
            reportSafely(onError, {
              error,
              status,
              code: body.error.code,
              method: req.method,
              url: req.originalUrl,
            })
            // A body-parser failure happens before the pre-hooks ran: run them
            // (with no body) so the error carries the same security/CORS
            // headers and still counts against the rate limit.
            if (!preHooked.has(req)) {
              preHooked.add(req)
              try {
                req.body = undefined
                if (await collector.runPre(toNeutralRequest(req), new ExpressReply(res))) return
              } catch {
                /* already failing — answer with the original error */
              }
            }
            if (!res.headersSent) res.status(status).json(body)
          })
        }
      })

      for (const definition of routes) {
        metadata.add('http:routes', {
          method: definition.method,
          url: definition.url,
          meta: definition.meta ?? {},
          body: definition.body,
          query: definition.query,
          params: definition.params,
          response: definition.response,
        })
      }
    },
  })
}
