import { describe, expect, it } from 'vitest'
import { runWithContext } from '@basaltkit/core'
import { applyScimPatch, equalityOf, matchesScimFilter, MemoryScimDirectory, parseScimFilter, readPatchBody, ScimError, SCIM_SCHEMAS } from '../src/index.js'

const ana = {
  id: 'u1',
  userName: 'Ana@Firm.ao',
  externalId: 'AAD-1',
  active: true,
  name: { givenName: 'Ana', familyName: 'Lopes' },
  emails: [
    { value: 'ana@firm.ao', type: 'work', primary: true },
    { value: 'ana@home.ao', type: 'home' },
  ],
  [SCIM_SCHEMAS.enterpriseUser]: { employeeNumber: '42', department: 'Contencioso' },
}

describe('parseScimFilter / matchesScimFilter', () => {
  const match = (f: string) => matchesScimFilter(ana, parseScimFilter(f))

  it('matches what identity providers send', () => {
    expect(match('userName eq "ana@firm.ao"')).toBe(true) // userName is not case-exact
    expect(match('externalId eq "aad-1"')).toBe(false) // externalId is
    expect(match('urn:ietf:params:scim:schemas:core:2.0:User:userName eq "ana@firm.ao"')).toBe(true)
    expect(match('emails[type eq "work" and value co "@firm"]')).toBe(true)
    expect(match('emails.value ew "@home.ao"')).toBe(true)
    expect(match(`${SCIM_SCHEMAS.enterpriseUser}:department sw "conten"`)).toBe(true)
    expect(match('name.familyName eq "Lopes" and (active eq false or title pr)')).toBe(false)
    expect(match('not (active eq false)')).toBe(true)
    expect(match('title pr')).toBe(false)
  })

  it('refuses a bad filter with 400 invalidFilter', () => {
    for (const bad of ['', 'userName', 'userName eq', 'userName zz "x"', 'userName eq "x" and', '(userName eq "x"', 'a eq "x" b']) {
      try {
        parseScimFilter(bad)
        expect.unreachable(bad)
      } catch (error) {
        expect(error).toBeInstanceOf(ScimError)
        expect((error as ScimError).scimType).toBe('invalidFilter')
      }
    }
  })

  it('equalityOf picks the indexed lookups', () => {
    expect(equalityOf(parseScimFilter('userName eq "x"'), ['userName', 'externalId'])).toEqual({ attribute: 'userName', value: 'x' })
    expect(equalityOf(parseScimFilter('USERNAME eq "x"'), ['userName'])).toEqual({ attribute: 'userName', value: 'x' })
    expect(equalityOf(parseScimFilter('displayName eq "x"'), ['userName'])).toBeUndefined()
  })
})

describe('applyScimPatch', () => {
  const ops = (Operations: unknown[]) => readPatchBody({ schemas: [SCIM_SCHEMAS.patchOp], Operations })

  it('Entra ID: capitalised ops, "False" strings, value filter on a missing element', () => {
    const patched = applyScimPatch(ana, ops([
      { op: 'Replace', path: 'active', value: 'False' },
      { op: 'Replace', path: 'emails[type eq "other"].value', value: 'ana@other.ao' },
      { op: 'Add', path: 'name.givenName', value: 'Ana Maria' },
      { op: 'Replace', path: `${SCIM_SCHEMAS.enterpriseUser}:department`, value: 'Fiscal' },
    ]))
    expect(patched.active).toBe(false)
    expect(patched.emails).toContainEqual({ type: 'other', value: 'ana@other.ao' })
    expect(patched.name).toEqual({ givenName: 'Ana Maria', familyName: 'Lopes' })
    expect(patched[SCIM_SCHEMAS.enterpriseUser]).toEqual({ employeeNumber: '42', department: 'Fiscal' })
    expect(ana.active).toBe(true) // the original is untouched
  })

  it('Okta: no path, an object of attributes', () => {
    const patched = applyScimPatch(ana, ops([{ op: 'replace', value: { active: false, displayName: 'Ana L.', id: 'hijack' } }]))
    expect(patched).toMatchObject({ active: false, displayName: 'Ana L.', id: 'u1' }) // id is read-only
  })

  it('removes by filter and group members by value', () => {
    expect(applyScimPatch(ana, ops([{ op: 'remove', path: 'emails[type eq "home"]' }])).emails).toHaveLength(1)
    const group = { id: 'g1', displayName: 'Sócios', members: [{ value: 'u1' }, { value: 'u2' }, { value: 'u3' }] }
    expect(applyScimPatch(group, ops([{ op: 'Remove', path: 'members', value: [{ value: 'u2' }] }])).members).toEqual([{ value: 'u1' }, { value: 'u3' }])
    expect(applyScimPatch(group, ops([{ op: 'remove', path: 'members[value eq "u3"]' }])).members).toEqual([{ value: 'u1' }, { value: 'u2' }])
    expect(applyScimPatch(group, ops([{ op: 'add', path: 'members', value: [{ value: 'u4' }, { value: 'u1' }] }])).members).toHaveLength(4)
  })

  it('refuses a body that is not a PatchOp', () => {
    expect(() => readPatchBody({ Operations: [] })).toThrow(ScimError)
    expect(() => readPatchBody({ schemas: [SCIM_SCHEMAS.patchOp], Operations: [{ op: 'move' }] })).toThrow(/Unknown operation/)
    expect(() => applyScimPatch(ana, ops([{ op: 'remove' }]))).toThrow(/needs a path/)
  })
})

describe('MemoryScimDirectory', () => {
  it('keeps each tenant apart and refuses a duplicate userName', async () => {
    const directory = new MemoryScimDirectory()
    const acme = (fn: () => Promise<unknown>) => runWithContext({ tenant: { id: 'acme' } } as never, fn)
    const globex = (fn: () => Promise<unknown>) => runWithContext({ tenant: { id: 'globex' } } as never, fn)
    await acme(() => directory.createUser({ userName: 'ana@firm.ao', active: true }))
    await globex(() => directory.createUser({ userName: 'ana@firm.ao', active: true }))
    await expect(acme(() => directory.createUser({ userName: 'ANA@firm.ao', active: true }))).rejects.toMatchObject({ status: 409, scimType: 'uniqueness' })
    const page = (await acme(() => directory.listUsers({ startIndex: 1, count: 10 }))) as { totalResults: number }
    expect(page.totalResults).toBe(1)
  })
})
