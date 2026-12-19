import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Disk, StorageFileNotFoundError } from '@basaltkit/storage'
import { cloudinaryDisk, cloudinarySignature, CloudinaryRequestError } from '../src/index.js'

/** BK-012 (SmartLand): Cloudinary as a storage disk. The wire is checked here; live validation is pending (README). */

interface Call { url: string; method: string; body?: FormData | URLSearchParams; headers?: Record<string, string> }

function fake(respond: (call: Call) => Response) {
  const calls: Call[] = []
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const call: Call = { url: String(input), method: init.method ?? 'GET', ...(init.body ? { body: init.body as FormData } : {}), ...(init.headers ? { headers: init.headers as Record<string, string> } : {}) }
    calls.push(call)
    return respond(call)
  }) as typeof globalThis.fetch
  return { calls, fetch }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const base = { cloudName: 'demo', apiKey: '1234', apiSecret: 'abcd', now: () => 1_700_000_000 }

describe('cloudinarySignature', () => {
  it("follows Cloudinary's documented recipe", () => {
    // The example in Cloudinary's "Generating authentication signatures" guide.
    const params = { eager: 'w_400,h_300,c_pad|w_260,h_200,c_crop', public_id: 'sample_image', timestamp: '1315060510' }
    expect(cloudinarySignature(params, 'abcd')).toBe('bfd09f95f331f558cbd1320e67aa8d488770583e')
    // file, cloud_name, resource_type and api_key are not signed; empty values are dropped.
    expect(cloudinarySignature({ ...params, file: 'x', cloud_name: 'demo', resource_type: 'raw', api_key: '1', notification_url: '' }, 'abcd')).toBe('bfd09f95f331f558cbd1320e67aa8d488770583e')
    const sha256 = createHash('sha256').update('eager=w_400,h_300,c_pad|w_260,h_200,c_crop&public_id=sample_image&timestamp=1315060510abcd').digest('hex')
    expect(cloudinarySignature(params, 'abcd', 'sha256')).toBe(sha256)
  })
})

describe('CloudinaryStorageDriver', () => {
  it('puts a signed, authenticated raw upload that overwrites and invalidates', async () => {
    const { calls, fetch } = fake(() => json({ public_id: 'docs/a.pdf' }))
    await cloudinaryDisk({ ...base, fetch }).put('docs/a.pdf', Buffer.from('%PDF'), { contentType: 'application/pdf' })
    expect(calls[0]!.url).toBe('https://api.cloudinary.com/v1_1/demo/raw/upload')
    const form = calls[0]!.body as FormData
    expect(Object.fromEntries([...form.entries()].filter(([k]) => k !== 'file'))).toEqual({
      public_id: 'docs/a.pdf', type: 'authenticated', overwrite: 'true', invalidate: 'true', timestamp: '1700000000', api_key: '1234',
      signature: cloudinarySignature({ public_id: 'docs/a.pdf', type: 'authenticated', overwrite: 'true', invalidate: 'true', timestamp: '1700000000' }, 'abcd'),
    })
    const file = form.get('file') as File
    expect(file.type).toBe('application/pdf')
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('%PDF')
    expect([...form.values()].join()).not.toContain('abcd') // the secret only signs
  })

  it('reads an authenticated asset through a signed, short-lived download URL', async () => {
    const { calls, fetch } = fake(() => new Response('bytes'))
    expect((await cloudinaryDisk({ ...base, fetch }).get('docs/a.pdf')).toString()).toBe('bytes')
    const url = new URL(calls[0]!.url)
    expect(url.origin + url.pathname).toBe('https://api.cloudinary.com/v1_1/demo/raw/download')
    expect(url.searchParams.get('expires_at')).toBe('1700000060')
    expect(url.searchParams.has('attachment')).toBe(false)
  })

  it('maps a 404 to StorageFileNotFoundError and other failures to CloudinaryRequestError, without the secret', async () => {
    const missing = fake(() => new Response('', { status: 404 }))
    await expect(cloudinaryDisk({ ...base, fetch: missing.fetch }).get('x')).rejects.toBeInstanceOf(StorageFileNotFoundError)
    const broken = fake(() => json({ error: { message: 'Invalid Signature abc' } }, 401))
    const error = await cloudinaryDisk({ ...base, fetch: broken.fetch }).put('x', 'y').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CloudinaryRequestError)
    expect((error as Error).message).toBe('Cloudinary upload failed (HTTP 401): Invalid Signature abc')
  })

  it('exists/stat use the Admin API with basic auth; delete reports whether something was removed', async () => {
    const { calls, fetch } = fake((call) => {
      if (call.url.includes('/resources/raw/authenticated/docs/a%20b.pdf')) return json({ bytes: 42, etag: 'e1', created_at: '2026-01-02T03:04:05Z' })
      if (call.url.endsWith('/destroy')) return json({ result: (call.body as URLSearchParams).get('public_id') === 'docs/a b.pdf' ? 'ok' : 'not found' })
      return new Response('', { status: 404 })
    })
    const disk = cloudinaryDisk({ ...base, fetch })
    expect(await disk.exists('docs/a b.pdf')).toBe(true)
    expect(await disk.exists('docs/none')).toBe(false)
    expect(await disk.stat('docs/a b.pdf')).toEqual({ size: 42, etag: 'e1', lastModified: new Date('2026-01-02T03:04:05Z') })
    await expect(disk.stat('docs/none')).rejects.toBeInstanceOf(StorageFileNotFoundError)
    expect(calls[0]!.headers).toEqual({ authorization: `Basic ${Buffer.from('1234:abcd').toString('base64')}` })
    expect(await disk.delete('docs/a b.pdf')).toBe(true)
    expect(await disk.delete('docs/other')).toBe(false)
    const destroy = calls.find((c) => c.url.endsWith('/destroy'))!.body as URLSearchParams
    expect(destroy.get('type')).toBe('authenticated')
    expect(destroy.get('signature')).toBe(cloudinarySignature({ public_id: 'docs/a b.pdf', type: 'authenticated', invalidate: 'true', timestamp: '1700000000' }, 'abcd'))
  })

  it('lists every page under a prefix', async () => {
    const { calls, fetch } = fake((call) =>
      new URL(call.url).searchParams.get('next_cursor') === 'p2'
        ? json({ resources: [{ public_id: 'tenants/acme/c' }] })
        : json({ resources: [{ public_id: 'tenants/acme/a' }, { public_id: 'tenants/acme/b' }], next_cursor: 'p2' }),
    )
    expect(await cloudinaryDisk({ ...base, fetch }).list('tenants/acme/')).toEqual(['tenants/acme/a', 'tenants/acme/b', 'tenants/acme/c'])
    expect(calls).toHaveLength(2)
    expect(new URL(calls[0]!.url).searchParams.get('prefix')).toBe('tenants/acme/')
  })

  it('temporaryUrl signs an expiring private download; a foreign endpoint is refused', async () => {
    const disk = cloudinaryDisk(base)
    const url = new URL(await disk.temporaryUrl('docs/a.pdf', 90_500))
    expect(url.searchParams.get('expires_at')).toBe(String(1_700_000_000 + 91))
    expect(url.searchParams.get('attachment')).toBe('true')
    const params = Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'signature' && k !== 'api_key'))
    expect(url.searchParams.get('signature')).toBe(cloudinarySignature(params, 'abcd'))
    expect(new URL(await disk.temporaryUrl('docs/a.pdf', 1000, { disposition: 'inline' })).searchParams.has('attachment')).toBe(false)
    await expect(disk.temporaryUrl('docs/a.pdf', 1000, { endpoint: 'https://cdn.example.com' })).rejects.toMatchObject({ code: 'STORAGE_TEMPORARY_URL_UNSUPPORTED' })
  })

  it("public access: upload type, delivery URLs, url() — and the Disk reports what Cloudinary can't do", async () => {
    const { calls, fetch } = fake(() => new Response('img'))
    const driver = cloudinaryDisk({ ...base, fetch, access: 'public', resourceType: 'image' })
    expect(driver.url!('products/a b.jpg')).toBe('https://res.cloudinary.com/demo/image/upload/products/a%20b.jpg')
    await driver.get('products/a.jpg')
    expect(calls[0]!.url).toBe('https://res.cloudinary.com/demo/image/upload/products/a.jpg')
    expect(cloudinaryDisk(base).url).toBeUndefined()

    const disk = new Disk('media', cloudinaryDisk(base))
    expect(disk.supports('temporaryUrl')).toBe(true)
    expect(disk.supports('stat')).toBe(true)
    expect(disk.supports('copy')).toBe(false)
    expect(disk.supports('putStream')).toBe(false)
    expect(disk.supports('temporaryUploadUrl')).toBe(false)
    expect(disk.supports('url')).toBe(false)
    expect(new Disk('public', driver).supports('url')).toBe(true)
  })

  it('refuses a malformed configuration up front', () => {
    expect(() => cloudinaryDisk({ ...base, cloudName: '../x' })).toThrow(/not a cloud name/)
    expect(() => cloudinaryDisk({ ...base, apiSecret: '' })).toThrow(/required/)
  })
})
