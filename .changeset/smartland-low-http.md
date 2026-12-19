---
'@basaltkit/http': minor
---

`openapiPlugin({ ui: true })` serves a Swagger UI at `/docs` (or `ui: { path, assetsDir, title }`), SmartLand BK-003. The app serves the page and the assets from its own `swagger-ui-dist` install, with no CDN, under a strict CSP of the page's own (`script-src 'self'`, no inline script), so it renders under `securityPlugin`. The UI routes take the document's `meta`. A missing `swagger-ui-dist` fails the boot with `OpenApiUiAssetsMissingError`. Works on every adapter.
