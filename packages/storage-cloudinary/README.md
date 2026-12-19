# @basaltkit/storage-cloudinary

[Cloudinary](https://cloudinary.com) driver for [`@basaltkit/storage`](https://github.com/basaltkit/basalt/tree/main/packages/storage): a Cloudinary account as a storage disk, over Cloudinary's Upload API (writes, deletes, private downloads) and Admin API (exists, stat, list), with `fetch` and no SDK.

> **Pre-release (0.x).** The wire format — the request signature, the upload and destroy parameters, the private download URL and the Admin API paths — follows Cloudinary's documentation and is tested against it, but the driver has not yet run against a live account. Try it on a non-production account first, and report what you find.

## Installation

```bash
pnpm add @basaltkit/storage @basaltkit/storage-cloudinary
```

## Usage

```ts
import { storagePlugin } from '@basaltkit/storage'
import { cloudinaryDisk } from '@basaltkit/storage-cloudinary'

storagePlugin({
  disks: {
    documents: {
      driver: cloudinaryDisk({
        cloudName: env.CLOUDINARY_CLOUD_NAME,
        apiKey: env.CLOUDINARY_API_KEY,
        apiSecret: env.CLOUDINARY_API_SECRET,
      }),
    },
  },
})
```

| Option | Default | What it does |
| --- | --- | --- |
| `cloudName`, `apiKey`, `apiSecret` | — | From the Cloudinary console. The secret only signs; it is never sent. |
| `access` | `'authenticated'` | `'authenticated'`: no asset is served without a signature; reads and `temporaryUrl()` use expiring private download URLs. `'public'`: `upload` assets, served to anyone with the URL; `disk.url()` works. |
| `resourceType` | `'raw'` | `'raw'` keeps any file and its key exactly as given. `'image'` / `'video'` let Cloudinary treat the asset as media — see [Keys and media assets](#keys-and-media-assets). |
| `signatureAlgorithm` | `'sha1'` | Match the account's setting (Settings → Security). |
| `fetch`, `now`, `apiBase`, `deliveryBase` | | Test seams. |

## Capabilities

What the driver does with each operation of the `StorageDriver` contract. `disk.supports(…)` reports the same.

| Operation | Cloudinary API | Notes |
| --- | --- | --- |
| `put` | Upload API (`POST /{type}/upload`, signed) | `overwrite` and `invalidate` are set: a put replaces the asset and purges the CDN copy. |
| `get`, `getStream` | Private download URL (authenticated) / delivery URL (public) | A 404 is `StorageFileNotFoundError`. |
| `exists`, `stat` | Admin API (`GET /resources/{type}/{access}/{key}`) | `stat` gives `size`, `etag`, `lastModified` (Cloudinary's `created_at`). The Admin API is **rate-limited per hour** — see below. |
| `list` | Admin API (`GET /resources/{type}/{access}?prefix=`) | Follows `next_cursor`, 500 per page. Rate-limited too. |
| `delete` | Upload API `destroy` (signed) | `true` when Cloudinary answers `ok`. |
| `temporaryUrl` | Private download URL with `expires_at` | `disposition: 'inline'` drops `attachment`. A foreign `endpoint` is refused (`STORAGE_TEMPORARY_URL_UNSUPPORTED`). |
| `url` | Delivery URL | `access: 'public'` only. |
| `copy` | — | Cloudinary renames, it does not copy. |
| `putStream` | — | Chunked upload is a separate protocol; not in this version. |
| `temporaryUploadUrl` | — | A direct upload to Cloudinary is a signed POST form, not the pre-signed PUT URL the contract promises. |

**Rate limits.** `exists`, `stat` and `list` go through the Admin API, which Cloudinary limits per hour by plan. Keep them off hot paths: track what you stored in your database instead of asking Cloudinary on every request.

## Keys and media assets

A key is a Cloudinary `public_id`, as given; the Disk puts the tenant scope in front of it (`tenants/acme/…`), which Cloudinary shows as folders. With `resourceType: 'raw'` the key includes its extension and the bytes come back unchanged. With `'image'` or `'video'`, Cloudinary may treat a trailing extension as the delivery format rather than part of the id; prefer keys without one for media. This is one of the points the live validation settles.
