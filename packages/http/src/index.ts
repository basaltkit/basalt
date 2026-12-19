export {
  route,
  type BasaltRoute,
  type RouteMeta,
  type HandlerArgs,
  type HttpMethod,
  type HttpRequest,
  type HttpReply,
} from './route.js'
export { withRouteMeta, type RouteMetaDefaults, type WithRouteMetaOptions } from './route-defaults.js'
export {
  EnrichersWithoutContainerError,
  GuardsWithoutContainerError,
  HttpError,
  RequestValidationError,
  NOT_FOUND_RESPONSE,
  type HttpErrorOptions,
  type ValidationIssue,
} from './errors.js'
export {
  sanitizeErrorDetails,
  MAX_ERROR_DETAILS_BYTES,
  MAX_ERROR_DETAILS_DEPTH,
  REDACTED_DETAIL,
  isSensitiveDetailsKey,
  redactSensitiveDetails,
  applyDetailsRedactor,
  internalDetailsOf,
  type ErrorDetails,
  type ErrorDetailsRedactor,
  type ErrorDetailsRedactionInfo,
} from './error-details.js'
export {
  runRoute,
  requestIdOf,
  toErrorResponse,
  RequestDisposers,
  type RequestEnricher,
  type RequestDisposer,
  type RouteGuard,
  type RoutePipeline,
  type ErrorResponse,
  type ErrorResponseOptions,
} from './pipeline.js'
export {
  HTTP_SERVER,
  HttpServerCollector,
  type HttpServer,
  type PreHook,
  type AfterHook,
  type SimpleHandler,
  type EdgeRoute,
} from './server.js'

// Framework-neutral edge plugins — run on any adapter (Fastify/Express/Hono).
export { healthPlugin, type HealthPluginOptions, type HealthCheck, type HealthReport } from './health.js'
export {
  securityPlugin,
  MemoryRateLimitStore,
  DEFAULT_CSP,
  DEFAULT_CACHE_CONTROL,
  DEFAULT_RATE_LIMIT_MAX_ENTRIES,
  type MemoryRateLimitStoreOptions,
  type SecurityPluginOptions,
  type RateLimitOptions,
  type RateLimitResult,
  type RateLimitStore,
  type RouteRateLimit,
  type RouteRateLimits,
  type PrefixRateLimit,
  type RateLimitKey,
  type CorsOptions,
  type SecurityHeadersOptions,
} from './security.js'
export {
  RedisRateLimitStore,
  type RedisLike,
  type RedisRateLimitStoreOptions,
} from './drivers/redis-rate-limit.js'
export {
  idempotencyPlugin,
  idempotencyHeaderOf,
  MemoryIdempotencyStore,
  DEFAULT_IDEMPOTENCY_CREDENTIAL_HEADERS,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  type IdempotencyPluginOptions,
  type IdempotencyStore,
  type IdempotencyRecord,
  type IdempotencyPending,
  type IdempotencyFingerprintInput,
  type MemoryIdempotencyStoreOptions,
} from './idempotency.js'
export {
  RedisIdempotencyStore,
  type RedisIdempotencyClient,
  type RedisIdempotencyStoreOptions,
} from './drivers/redis-idempotency.js'
export { metricsPlugin, METRICS, type MetricsPluginOptions } from './metrics.js'
export { tracingPlugin, TRACER, type TracingPluginOptions } from './tracing.js'
export { OpenApiUiAssetsMissingError, type OpenApiUiOptions } from './openapi-ui.js'
export {
  openapiPlugin,
  generateOpenApi,
  zodToJsonSchema,
  type OpenApiPluginOptions,
  type OpenApiInfo,
  type OpenApiTag,
  type GenerateOpenApiOptions,
  type OpenApiApiKeyOptions,
  type RouteLike,
} from './openapi.js'

export { computeEtag, ifNoneMatchSatisfied } from './etag.js'
export { DEFAULT_BODY_LIMIT, isJsonMediaType, mediaTypeOf } from './media-type.js'
export { DEFAULT_TRUST_PROXY, type TrustProxy } from './trust-proxy.js'

export {
  upload,
  isUploadBody,
  uploadOptionsOf,
  type UploadOptions,
  type UploadBody,
  type UploadedFile,
  type ResolvedUploadOptions,
} from './upload.js'
export { sanitizeFilename } from './multipart.js'

export {
  rawBody,
  isRawBody,
  rawBodyOptionsOf,
  rawBodyRouteMatcher,
  RawBodySession,
  DEFAULT_RAW_BODY_MAX_BYTES,
  type RawBodyOptions,
  type RawBodyRouteMatcherOptions,
  type RawBody,
  type ResolvedRawBodyOptions,
} from './raw-body.js'

export {
  sse,
  isSseResponse,
  sseProducerOf,
  encodeSseEvent,
  driveSse,
  SSE_HEADERS,
  type SseEvent,
  type SseStream,
  type SseOptions,
  type SseProducer,
  type SseResponse,
  type SseSink,
} from './sse.js'

export {
  stream,
  isStreamResponse,
  streamPayloadOf,
  contentDisposition,
  toNodeStream,
  destroyStreamSource,
  streamPump,
  openStreamPump,
  nodeStreamFrom,
  webStreamFrom,
  type StreamSource,
  type StreamOptions,
  type StreamPayload,
  type StreamResponse,
  type StreamPump,
} from './stream.js'

export { escapeHtml, scriptJson, pageCsp, cspHash, type PageCspOptions } from './html.js'
export {
  GUARDED_META_BUCKET,
  GUARDED_META_KEYS,
  RATE_LIMIT_META_KEY,
  UnguardedRouteMetaError,
  assertRoutesGuarded,
  META_VALIDATORS_BUCKET,
  InvalidRouteMetaError,
  assertRouteMetaValid,
  type RouteMetaValidator,
} from './guarded-meta.js'
export {
  ROUTE_VISIBILITY_BUCKET,
  isRouteVisible,
  type RouteVisibilityCheck,
} from './route-visibility.js'
export { redactUrl, REDACTED } from './redact-url.js'
export { InvalidRouteHeadersError } from './route-headers.js'
export {
  describeRoutes,
  findUnguardedRoutes,
  type RouteTableEntry,
  type RouteRow,
  type RouteRequirement,
  type FindUnguardedOptions,
  type UnguardedRoute,
} from './route-table.js'
export {
  reportHttpError,
  httpErrorReporter,
  resolveErrorReporter,
  HTTP_LOG_SINK,
  consoleSink,
  type HttpErrorReport,
  type HttpErrorReporter,
  type HttpLogSink,
} from './error-report.js'
export {
  httpErrorsPlugin,
  errorResponderFor,
  notFoundBodyFor,
  mapError,
  HTTP_ERROR_MAPPERS,
  type HttpErrorMapper,
  type HttpErrorsOptions,
  type ErrorMessages,
  type ErrorBody,
  type ErrorResponder,
} from './error-mapping.js'
export {
  inboundWebhookRoutes,
  hmacSignature,
  metaSignature,
  twilioSignature,
  MemoryInboundDedupeStore,
  InboundWebhookUnverifiedError,
  type InboundWebhookOptions,
  type InboundWebhookContext,
  type InboundWebhookRequest,
  type InboundWebhookVerifier,
  type InboundWebhookDedupeStore,
  type HmacSignatureOptions,
} from './inbound-webhook.js'
