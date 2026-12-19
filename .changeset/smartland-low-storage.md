---
'@basaltkit/storage': minor
---

Public URLs (SmartLand BK-013): `disk.url(key)` returns the object's URL with the tenant scope included, from the disk's new `publicUrl` option (an absolute http(s) URL) or from an optional `url(key)` on the driver; otherwise it throws `PublicUrlUnsupportedError`. `disk.resolveKey(key)` returns the full scoped key the driver stores. `disk.supports('url')` tells whether `url()` works.
