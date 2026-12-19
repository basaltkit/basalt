import { describe, expect, it } from 'vitest'
import { MemoryTenantSource, Tenancy, TenantNotFoundError, TenantUpdateUnsupportedError } from '../src/index.js'

// BK-016 (SmartLand): a tenant created by `basalt tenant:create` had no dates.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

describe('tenant record dates (BK-016)', () => {
  it('create() stamps createdAt and updatedAt', async () => {
    const tenancy = new Tenancy(new MemoryTenantSource(), [])
    const created = await tenancy.create({ id: 'acme', name: 'Acme' })
    expect(created['createdAt']).toMatch(ISO)
    expect(created['updatedAt']).toBe(created['createdAt'])
    expect((await tenancy.find('acme'))?.['createdAt']).toBe(created['createdAt'])
  })

  it('keeps a createdAt the caller gave (an import)', async () => {
    const tenancy = new Tenancy(new MemoryTenantSource(), [])
    const created = await tenancy.create({ id: 'old', createdAt: '2020-01-01T00:00:00.000Z' })
    expect(created['createdAt']).toBe('2020-01-01T00:00:00.000Z')
    expect(created['updatedAt']).not.toBe('2020-01-01T00:00:00.000Z')
  })

  it('provisioning status writes move updatedAt, never createdAt', async () => {
    const tenancy = new Tenancy(new MemoryTenantSource(), [], undefined, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
    const ready = await tenancy.create({ id: 'acme' })
    expect(ready['status']).toBe('ready')
    expect(ready['createdAt']).toMatch(ISO)
    expect(String(ready['updatedAt']) >= String(ready['createdAt'])).toBe(true)
  })

  it('update() merges the patch, keeps id and createdAt, stamps updatedAt', async () => {
    const tenancy = new Tenancy(new MemoryTenantSource(), [])
    const created = await tenancy.create({ id: 'acme', name: 'Acme', plan: 'free' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const updated = await tenancy.update('acme', { plan: 'pro', createdAt: 'forged', status: 'suspended' })
    expect(updated).toMatchObject({ id: 'acme', name: 'Acme', plan: 'pro', status: 'suspended', createdAt: created['createdAt'] })
    expect(String(updated['updatedAt']) > String(created['updatedAt'])).toBe(true)
  })

  it('update() refuses an id change, an unknown status, a missing tenant, a source without save', async () => {
    const tenancy = new Tenancy(new MemoryTenantSource(), [])
    await tenancy.create({ id: 'acme' })
    await expect(tenancy.update('acme', { id: 'other' })).rejects.toThrow(TypeError)
    await expect(tenancy.update('acme', { status: 'active' })).rejects.toThrow(TypeError)
    await expect(tenancy.update('nobody', { name: 'x' })).rejects.toBeInstanceOf(TenantNotFoundError)
    const readOnly = new Tenancy({ find: async () => ({ id: 'acme' }) }, [])
    await expect(readOnly.update('acme', { name: 'x' })).rejects.toBeInstanceOf(TenantUpdateUnsupportedError)
  })
})
