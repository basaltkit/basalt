import { createToken, definePlugin, ensureMetadata } from '@basaltkit/core'
import { HttpError, type RequestEnricher, type RouteGuard } from '@basaltkit/fastify'

export interface ReadOnlyMode {
  enabled(): boolean
  set(on: boolean): void
}

export const READ_ONLY_MODE = createToken<ReadOnlyMode>('app.read-only-mode')

declare module '@basaltkit/core' {
  interface RequestContext {
    readOnly?: boolean
  }
}

/**
 * Rejects writes (anything but GET/HEAD/OPTIONS) with 503 while read-only mode
 * is on. Routes opt out with `meta: { readOnlyExempt: true }` (e.g. login).
 *
 * Enrichers BUILD context, guards DECIDE: both are contributed to the shared
 * metadata buckets in `register`, so they run on every adapter.
 */
export const readOnlyModePlugin = (options: { initial?: boolean } = {}) =>
  definePlugin({
    name: 'app:read-only-mode',
    register({ container }) {
      let on = options.initial ?? false
      container.singleton(READ_ONLY_MODE, () => ({ enabled: () => on, set: (value: boolean) => void (on = value) }))

      const metadata = ensureMetadata(container)
      const enricher: RequestEnricher = ({ context, container: scope }) => {
        context.readOnly = scope.get(READ_ONLY_MODE).enabled()
      }
      const guard: RouteGuard = ({ route, context }) => {
        if (!context.readOnly || route.meta?.['readOnlyExempt'] === true) return
        if (['GET', 'HEAD', 'OPTIONS'].includes(route.method)) return
        throw new HttpError(503, 'READ_ONLY_MODE', 'The service is in read-only mode.')
      }
      metadata.add('http:enrichers', enricher)
      metadata.add('http:guards', guard)
    },
  })
