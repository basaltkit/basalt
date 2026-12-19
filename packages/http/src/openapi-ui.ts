import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { BasaltError } from '@basaltkit/core'
import { escapeHtml } from './html.js'
import type { HttpServer } from './server.js'

/** Where `openapiPlugin` serves a Swagger UI for its document (BK-003). */
export interface OpenApiUiOptions {
  /** Path of the UI page. Default `'/docs'`; its assets are served under it. */
  path?: string
  /**
   * The `swagger-ui-dist` folder to serve the assets from. Default: the
   * package as the app resolves it — install it (`pnpm add swagger-ui-dist`).
   * Basalt does not ship it, and never loads it from a CDN.
   */
  assetsDir?: string
  /** Page title. Default: the document's `info.title`. */
  title?: string
}

/** `openapiPlugin({ ui })` could not find `swagger-ui-dist`. */
export class OpenApiUiAssetsMissingError extends BasaltError {
  constructor(detail: string) {
    super(
      'OPENAPI_UI_ASSETS_MISSING',
      `openapiPlugin({ ui }) serves Swagger UI from the swagger-ui-dist package, and ${detail}. Install it (\`pnpm add swagger-ui-dist\`) or pass ui.assetsDir.`,
    )
  }
}

const ASSETS = {
  'swagger-ui.css': 'text/css; charset=utf-8',
  'swagger-ui-bundle.js': 'text/javascript; charset=utf-8',
} as const

/** Same-origin only, and no inline script: the page's one script is a file. */
const UI_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
].join('; ')

function resolveAssetsDir(assetsDir: string | undefined): string {
  if (assetsDir !== undefined) return assetsDir
  try {
    // From the app's own folder, so the app's install is the one found.
    const require = createRequire(join(process.cwd(), 'package.json'))
    return dirname(require.resolve('swagger-ui-dist/package.json'))
  } catch {
    throw new OpenApiUiAssetsMissingError('it is not installed')
  }
}

/**
 * Mounts the UI routes: `<path>` (the page), `<path>/init.js` (points it at
 * the document) and the two Swagger UI assets. Read once, at boot, so a
 * missing install fails the boot rather than the first visit.
 */
export function mountOpenApiUi(
  server: HttpServer,
  ui: OpenApiUiOptions,
  documentPath: string,
  title: string,
  meta: Record<string, unknown> | undefined,
): void {
  const path = (ui.path ?? '/docs').replace(/\/$/, '') || '/docs'
  if (!/^\/[A-Za-z0-9._~/-]*$/.test(path)) throw new TypeError(`openapiPlugin({ ui }): path must be an absolute path, got ${JSON.stringify(ui.path)}`)
  const dir = resolveAssetsDir(ui.assetsDir)
  const files = new Map<string, string>()
  for (const name of Object.keys(ASSETS)) {
    const file = join(dir, name)
    if (!existsSync(file)) throw new OpenApiUiAssetsMissingError(`${file} does not exist`)
    files.set(name, readFileSync(file, 'utf8'))
  }

  const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(ui.title ?? title)}</title>
<link rel="stylesheet" href="${path}/swagger-ui.css">
</head>
<body>
<div id="swagger-ui"></div>
<script src="${path}/swagger-ui-bundle.js"></script>
<script src="${path}/init.js"></script>
</body>
</html>
`
  const init = `window.ui = SwaggerUIBundle({ url: ${JSON.stringify(documentPath)}, dom_id: '#swagger-ui', deepLinking: true });\n`

  server.addRoute(
    'GET',
    path,
    ({ reply }) => {
      reply.header('Content-Type', 'text/html; charset=utf-8')
      reply.header('Content-Security-Policy', UI_CSP)
      return page
    },
    meta,
  )
  server.addRoute(
    'GET',
    `${path}/init.js`,
    ({ reply }) => {
      reply.header('Content-Type', 'text/javascript; charset=utf-8')
      return init
    },
    meta,
  )
  for (const [name, type] of Object.entries(ASSETS)) {
    const body = files.get(name) as string
    server.addRoute(
      'GET',
      `${path}/${name}`,
      ({ reply }) => {
        reply.header('Content-Type', type)
        reply.header('Cache-Control', 'public, max-age=86400')
        return body
      },
      meta,
    )
  }
}
