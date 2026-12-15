import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { z } from 'zod'
import { defineResource, memoryDataSource } from '@basaltkit/admin'
import { DataTable, RelatedList, ResourceForm } from '../src/index.js'

afterEach(cleanup)

/** C1 (LexFirma): master-detail. */

const members = defineResource({
  name: 'members',
  schema: z.object({ id: z.string(), teamId: z.string(), name: z.string() }),
  createSchema: z.object({ teamId: z.string(), name: z.string().min(1) }),
  columns: ['teamId', 'name'],
})
const teams = defineResource({
  name: 'teams',
  schema: z.object({ id: z.string(), name: z.string() }),
  relations: { members: { resource: members, foreignKey: 'teamId', label: 'Membros' } },
})

describe('RelatedList', () => {
  it("shows only the parent's rows, without the foreign key, and adds one under the parent", async () => {
    const source = memoryDataSource([
      { id: 'm1', teamId: 't1', name: 'Ana' },
      { id: 'm2', teamId: 't2', name: 'Bruno' },
    ])
    render(<RelatedList resource={teams} relation="members" parent={{ id: 't1', name: 'Litigation' }} source={source} addLabel="Adicionar" submitLabel="Gravar" />)
    const section = screen.getByLabelText('Membros')
    await waitFor(() => expect(within(section).getByText('Ana')).toBeTruthy())
    expect(within(section).queryByText('Bruno')).toBeNull()
    expect(within(section).queryByText('Team Id')).toBeNull()

    fireEvent.click(screen.getByText('Adicionar'))
    expect(screen.queryByLabelText('Team Id')).toBeNull()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Carla' } })
    fireEvent.click(screen.getByText('Gravar'))
    await waitFor(() => expect(within(section).getByText('Carla')).toBeTruthy())
    expect((await source.list({ filters: { teamId: 't1' } })).map((m) => m['name'])).toEqual(['Ana', 'Carla'])
  })

  it('readOnly has no add button', async () => {
    render(<RelatedList resource={teams} relation="members" parent={{ id: 't1' }} source={memoryDataSource([])} readOnly emptyLabel="Sem membros" />)
    await waitFor(() => expect(screen.getByText('Sem membros')).toBeTruthy())
    expect(screen.queryByText('Add')).toBeNull()
  })
})

describe('DataTable hiddenColumns · ResourceForm fixedValues', () => {
  it('hides the columns and submits the fixed values without asking for them', async () => {
    render(<DataTable resource={members} rows={[{ id: 'm1', teamId: 't1', name: 'Ana' }]} hiddenColumns={['teamId']} />)
    expect(screen.queryByText('Team Id')).toBeNull()
    cleanup()
    let submitted: Record<string, unknown> | undefined
    render(<ResourceForm resource={members} fixedValues={{ teamId: 't9' }} onSubmit={(d) => { submitted = d }} />)
    expect(screen.queryByLabelText('Team Id')).toBeNull()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Eva' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => expect(submitted).toEqual({ teamId: 't9', name: 'Eva' }))
  })
})
