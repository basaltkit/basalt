import { definePlugin, ensureMetadata, type Container } from '@basaltkit/core'
import { toErrorResponse, type ErrorResponse, type ErrorResponseOptions } from './pipeline.js'
import { NOT_FOUND_RESPONSE } from './errors.js'

/**
 * Turns an error the toolkit does not know into one it does — typically a
 * driver error (a Prisma `P2002`) into an `HttpError(409, …)`. Return the
 * replacement, or `undefined` to leave the error to the next mapper and, in
 * the end, to `toErrorResponse`. A mapper that throws is skipped.
 *
 * Mapping changes only what the CLIENT receives: the error reporter (`onError`)
 * still gets the original error, with its stack, under the mapped status.
 */
export type HttpErrorMapper = (error: unknown) => unknown

/** The public part of an error response: what a message translator sees. */
export type ErrorBody = ErrorResponse['body']['error']

/**
 * The client-facing message per error code — a fixed string, or a function of
 * the response body (a validation error's `part`, its `issues`). Codes not
 * listed keep their message. Use it to localize the toolkit's own messages
 * (`HTTP_VALIDATION`, `NOT_FOUND`, `AUTH_REQUIRED`, …).
 */
export type ErrorMessages = Record<string, string | ((error: ErrorBody) => string)>

/** Metadata bucket packages add their mappers to (e.g. `@basaltkit/prisma`). */
export const HTTP_ERROR_MAPPERS = 'http:error-mappers'
/** Metadata bucket {@link httpErrorsPlugin} writes the app's own options to. */
const HTTP_ERRORS_OPTIONS = 'http:errors-options'

export interface HttpErrorsOptions {
  /**
   * The app's mappers. They run before any package's (`HTTP_ERROR_MAPPERS`),
   * in order; the first to return a value wins.
   */
  map?: HttpErrorMapper | HttpErrorMapper[]
  /** Client-facing messages by error code — see {@link ErrorMessages}. */
  messages?: ErrorMessages
}

/**
 * How the app maps errors to responses, on every adapter (Fastify, Express,
 * Hono) and the MCP tool bridge alike:
 *
 * ```ts
 * httpErrorsPlugin({
 *   map: (e) => (e instanceof OutOfStockError ? new HttpError(409, 'OUT_OF_STOCK', e.message) : undefined),
 *   messages: {
 *     NOT_FOUND: 'Rota não encontrada.',
 *     HTTP_VALIDATION: (e) => `Dados inválidos (${e['part']}).`,
 *   },
 * })
 * ```
 */
export function httpErrorsPlugin(options: HttpErrorsOptions) {
  return definePlugin({
    name: 'basalt:http-errors',
    register({ container }) {
      ensureMetadata(container).add(HTTP_ERRORS_OPTIONS, options)
    },
  })
}

/** Maps a thrown error to its response, applying the app's mappers and messages. */
export type ErrorResponder = (error: unknown, options?: ErrorResponseOptions) => ErrorResponse

/**
 * The {@link ErrorResponder} of an app: `toErrorResponse`, preceded by the
 * mappers ({@link httpErrorsPlugin} first, then `HTTP_ERROR_MAPPERS`) and
 * followed by the message table. Without a container, or with nothing
 * registered, it is exactly `toErrorResponse`.
 *
 * Read from the container's metadata at each call — errors are not a hot
 * path, and an adapter can then call it from code built before every plugin
 * registered.
 */
export function errorResponderFor(container: Container | undefined): ErrorResponder {
  if (!container) return toErrorResponse
  const metadata = ensureMetadata(container)
  const appOptions = metadata.get<HttpErrorsOptions>(HTTP_ERRORS_OPTIONS)
  const mappers: HttpErrorMapper[] = [
    ...appOptions.flatMap((o) => (o.map === undefined ? [] : Array.isArray(o.map) ? o.map : [o.map])),
    ...metadata.get<HttpErrorMapper>(HTTP_ERROR_MAPPERS),
  ]
  const messages: ErrorMessages = Object.assign({}, ...appOptions.map((o) => o.messages ?? {}))
  const hasMessages = Object.keys(messages).length > 0
  if (mappers.length === 0 && !hasMessages) return toErrorResponse
  return (error, options) => {
    const response = toErrorResponse(mapError(error, mappers), options)
    return hasMessages ? translate(response, messages) : response
  }
}

/** The first mapper's replacement, or the error itself. */
export function mapError(error: unknown, mappers: readonly HttpErrorMapper[]): unknown {
  for (const mapper of mappers) {
    let mapped: unknown
    try {
      mapped = mapper(error)
    } catch {
      continue // a broken mapper must not turn one error into another 500
    }
    if (mapped !== undefined) return mapped
  }
  return error
}

function translate(response: ErrorResponse, messages: ErrorMessages): ErrorResponse {
  const entry = messages[response.body.error.code]
  if (entry === undefined) return response
  let message: string
  try {
    message = typeof entry === 'function' ? entry(response.body.error) : entry
  } catch {
    return response
  }
  if (typeof message !== 'string') return response
  return { status: response.status, body: { error: { ...response.body.error, message } } }
}

/**
 * The body an adapter answers an unmatched path with: `NOT_FOUND_RESPONSE`,
 * with its message translated when the app's `messages` has `NOT_FOUND`.
 */
export function notFoundBodyFor(container: Container | undefined): ErrorResponse['body'] {
  if (!container) return NOT_FOUND_RESPONSE
  const appOptions = ensureMetadata(container).get<HttpErrorsOptions>(HTTP_ERRORS_OPTIONS)
  if (appOptions.length === 0) return NOT_FOUND_RESPONSE
  const messages: ErrorMessages = Object.assign({}, ...appOptions.map((o) => o.messages ?? {}))
  return translate({ status: 404, body: { error: { ...NOT_FOUND_RESPONSE.error } } }, messages).body
}
