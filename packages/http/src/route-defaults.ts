import type { BasaltRoute } from './route.js'

/**
 * Meta an app adds to routes it did not write — the ones a package returns
 * (`authRoutes()`, `teamRoutes()`, `fileRoutes()`, …). Either one record for
 * every route, or a function deciding per route (`undefined` adds nothing).
 */
export type RouteMetaDefaults =
  | Record<string, unknown>
  | ((route: BasaltRoute) => Record<string, unknown> | undefined)

export interface WithRouteMetaOptions {
  /**
   * Replace keys the route already declares. Default `false`: the package's
   * own declaration wins, and the app's meta only fills what it left open.
   */
  override?: boolean
}

/**
 * Adds meta to a list of routes, as defaults.
 *
 * The point is the default: `withRouteMeta(authRoutes(), { tenant: false })`
 * places every auth route on the central plane EXCEPT one the package itself
 * declares otherwise. Mapping the array and spreading `meta` by hand — the
 * usual workaround — silently strips such a declaration the day the package
 * adds the route. A key the route declares is kept unless `{ override: true }`.
 *
 * Returns new route objects; the input is not mutated.
 */
export function withRouteMeta(
  routes: readonly BasaltRoute[],
  meta: RouteMetaDefaults | undefined,
  options: WithRouteMetaOptions = {},
): BasaltRoute[] {
  if (meta === undefined) return [...routes]
  return routes.map((route) => {
    const extra = typeof meta === 'function' ? meta(route) : meta
    if (extra === undefined) return route
    const own = route.meta ?? {}
    const merged = options.override === true ? { ...own, ...extra } : { ...extra, ...own }
    return { ...route, meta: merged }
  })
}
