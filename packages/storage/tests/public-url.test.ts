import { describe, expect, it } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import { Disk, LocalStorageDriver, PublicUrlUnsupportedError, StorageTenantRequiredError, type StorageDriver } from '../src/index.js'

// BK-013 (SmartLand): the frontend needs an object's URL, and the app had to
// rebuild the tenant prefix by hand.
const driver = () => new LocalStorageDriver({ root: '/tmp/basalt-public-url-test' })
const inTenant = <T>(id: string, fn: () => T): T => runWithContext({ tenant: { id } } as never, fn)

describe('disk.url() and disk.resolveKey() (BK-013)', () => {
  it('resolveKey applies the tenant scope and validates the key', () => {
    const disk = new Disk('media', driver())
    expect(inTenant('acme', () => disk.resolveKey('products/a.png'))).toBe('tenants/acme/products/a.png')
    expect(() => inTenant('acme', () => disk.resolveKey('../b.png'))).toThrow()
    expect(() => disk.resolveKey('a.png')).toThrow(StorageTenantRequiredError)
  })

  it('url joins publicUrl with the scoped key, segments encoded', () => {
    const disk = new Disk('media', driver(), { publicUrl: 'https://cdn.example.com/media/' })
    expect(inTenant('acme', () => disk.url('products/a b#1.png'))).toBe('https://cdn.example.com/media/tenants/acme/products/a%20b%231.png')
    expect(disk.supports('url')).toBe(true)
  })

  it('falls back to the driver url, then refuses', () => {
    const withUrl = { ...driver(), name: 'cdn', url: (key: string) => `https://img.example/${key}` } as unknown as StorageDriver
    expect(new Disk('m', withUrl, { scope: null }).url('x.png')).toBe('https://img.example/x.png')
    const plain = new Disk('m', driver(), { scope: null })
    expect(plain.supports('url')).toBe(false)
    expect(() => plain.url('x.png')).toThrow(PublicUrlUnsupportedError)
  })

  it('refuses a publicUrl that is not an absolute http(s) URL without query or fragment', () => {
    for (const bad of ['cdn.example.com', 'ftp://x/', 'https://x/?a=1', 'https://x/#y']) {
      expect(() => new Disk('m', driver(), { publicUrl: bad })).toThrow(TypeError)
    }
  })
})
