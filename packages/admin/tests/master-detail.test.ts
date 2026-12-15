import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineResource, memoryDataSource, scopedDataSource, UnknownRelationError, type AdminDataSource } from '../src/index.js'

/** C1 (LexFirma): master-detail — a team's members, a note's shares. */

const members = defineResource({
  name: 'members',
  schema: z.object({ id: z.string(), teamId: z.string(), name: z.string() }),
  createSchema: z.object({ teamId: z.string(), name: z.string().min(1) }),
})
const teams = defineResource({
  name: 'teams',
  schema: z.object({ id: z.string(), name: z.string() }),
  relations: { members: { resource: members, foreignKey: 'teamId', label: 'Membros' } },
})

const seed = () =>
  memoryDataSource([
    { id: 'm1', teamId: 't1', name: 'Ana' },
    { id: 'm2', teamId: 't2', name: 'Bruno' },
    { id: 'm3', teamId: 't1', name: 'Carla' },
  ])

describe('relations', () => {
  it('resolves relations and the scope of one parent', () => {
    expect(teams.relations().map((r) => [r.name, r.label, r.foreignKey])).toEqual([['members', 'Membros', 'teamId']])
    expect(teams.relation('members').resource).toBe(members)
    expect(teams.relationScope('members', { id: 't1', name: 'Litigation' })).toEqual({ teamId: 't1' })
    expect(() => teams.relation('shares')).toThrow(UnknownRelationError)
    expect(() => teams.relationScope('members', { name: 'unsaved' })).toThrow(/no id/)
  })
})

describe('scopedDataSource', () => {
  it('lists, gets, updates and removes only inside the scope; create and update keep it', async () => {
    const source = seed()
    const t1 = scopedDataSource(source, { teamId: 't1' })
    expect((await t1.list()).map((m) => m.id)).toEqual(['m1', 'm3'])
    expect(await t1.get('m2')).toBeNull()
    expect(await t1.update('m2', { name: 'x' })).toBeNull()
    expect(await t1.remove('m2')).toBe(false)
    expect((await source.get('m2'))?.['name']).toBe('Bruno')

    const created = await t1.create({ name: 'Dora', teamId: 't2' })
    expect(created['teamId']).toBe('t1')
    const moved = await t1.update('m1', { teamId: 't2', name: 'Ana Maria' })
    expect(moved).toMatchObject({ teamId: 't1', name: 'Ana Maria' })
    expect(await t1.remove('m3')).toBe(true)
  })

  it('a backend that ignores filters still shows no other parent\'s rows', async () => {
    const inner = seed()
    const deaf: AdminDataSource = { ...inner, list: (params) => inner.list({ ...params, filters: {} }) }
    expect((await scopedDataSource(deaf, { teamId: 't2' }).list()).map((m) => m.id)).toEqual(['m2'])
  })

  it('refuses an empty scope', () => {
    expect(() => scopedDataSource(seed(), {})).toThrow(/empty/)
  })
})
