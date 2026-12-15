import { describe, expect, it } from 'vitest'
import { applyImport, defineImport, inspectImport, readImport } from '../src/index.js'

/** LexFirma L07: a mapping screen, spreadsheet records, dry-run and idempotent apply. */
const clients = defineImport<{ nif: string; name: string; fee: number | null; since: Date | null }>({
  name: 'clients',
  delimiter: ';',
  locale: { decimal: ',', date: 'dd/mm/yyyy' },
  columns: [
    { key: 'nif', headers: ['NIF'], required: true },
    { key: 'name', headers: ['Nome'], required: true },
    { key: 'fee', headers: ['Avença'], parse: 'decimal' },
    { key: 'since', headers: ['Cliente desde'], parse: 'date' },
  ],
})

describe('inspectImport + mapping', () => {
  it('suggests a mapping, names the unmapped required columns and previews rows', async () => {
    const file = 'Contribuinte;Designação;Avença;Notas\n5000;ACME;1.250,50;x\n5001;Beta;;y\n'
    const inspected = await inspectImport(clients, file, { sampleRows: 1 })
    expect(inspected.headers).toEqual([
      { header: 'Contribuinte', suggested: null },
      { header: 'Designação', suggested: null },
      { header: 'Avença', suggested: 'fee' },
      { header: 'Notas', suggested: null },
    ])
    expect(inspected.missing).toEqual(['nif', 'name'])
    expect(inspected.sample).toEqual([['5000', 'ACME', '1.250,50', 'x']])

    const mapping = { Contribuinte: 'nif', 'designacao': 'name', Notas: null } as const
    const { rows, errors, warnings } = await readImport(clients, file, { mapping })
    expect(errors).toEqual([])
    expect(warnings).toEqual([]) // "Notas" was ignored on purpose
    expect(rows.map((r) => r.value)).toEqual([
      { nif: '5000', name: 'ACME', fee: 1250.5, since: null },
      { nif: '5001', name: 'Beta', fee: null, since: null },
    ])
  })

  it('refuses a mapping to a column the definition does not have', async () => {
    await expect(readImport(clients, 'NIF;Nome\n', { mapping: { X: 'nope' as never } })).rejects.toThrow(/unknown column "nope"/)
  })

  it('reports an empty file', async () => {
    expect((await inspectImport(clients, '')).error?.code).toBe('EMPTY_FILE')
  })
})

describe('readImport from records (a spreadsheet)', () => {
  it('reads typed cells canonically whatever the locale, and caps rows', async () => {
    const records = [
      { line: 1, cells: ['NIF', 'Nome', 'Avença', 'Cliente desde'] },
      { line: 2, cells: ['5000', 'ACME', '1250.5', '2026-01-31'], typed: [false, false, true, true] },
      { line: 3, cells: ['5001', 'Beta', '99,9', '31/01/2026'] },
    ]
    const { rows, errors } = await readImport(clients, { records })
    expect(errors).toEqual([])
    expect(rows[0]!.value).toMatchObject({ fee: 1250.5, since: new Date(Date.UTC(2026, 0, 31)) })
    expect(rows[1]!.value).toMatchObject({ fee: 99.9, since: new Date(Date.UTC(2026, 0, 31)) })

    const capped = await readImport({ ...clients, maxRows: 1 }, { records })
    expect(capped.errors[0]!.code).toBe('TOO_MANY_ROWS')
  })
})

describe('applyImport', () => {
  const file = 'NIF;Nome\n5000;ACME\n5001;Beta\n5000;ACME bis\n5002;Gamma\n'
  const store = new Map<string, string>([['5001', 'Beta']])
  const options = {
    key: (row: { nif: string }) => row.nif,
    existing: (keys: string[]) => keys.filter((k) => store.has(k)),
    apply: (row: { nif: string; name: string }) => {
      if (row.name === 'Gamma') throw new Error('Gamma is blocked')
      const before = store.get(row.nif)
      store.set(row.nif, row.name)
      return before === undefined ? 'created' : before === row.name ? 'unchanged' : 'updated'
    },
  } as const

  it('a dry run plans without writing and refuses duplicate keys', async () => {
    const result = await readImport(clients, file)
    const report = await applyImport(result, { ...options, dryRun: true })
    expect(report).toEqual({
      dryRun: true,
      created: 2,
      updated: 1,
      unchanged: 0,
      failed: [{ line: 4, code: 'DUPLICATE_KEY', message: 'Same key "5000" as line 2.' }],
    })
    expect(store.size).toBe(1)
  })

  it('applies, reports a rejected row, and a second run changes nothing', async () => {
    const result = await readImport(clients, file)
    const first = await applyImport(result, options)
    expect(first).toMatchObject({ created: 1, unchanged: 1, updated: 0 })
    expect(first.failed.map((f) => f.code)).toEqual(['DUPLICATE_KEY', 'APPLY_FAILED'])
    const second = await applyImport(result, options)
    expect(second).toMatchObject({ created: 0, unchanged: 2, updated: 0 })
  })

  it('stopOnError stops at the first rejected row', async () => {
    const result = await readImport(clients, 'NIF;Nome\n1;Gamma\n2;Delta\n')
    const report = await applyImport(result, { ...options, stopOnError: true })
    expect(report.stoppedAt).toBe(2)
    expect(store.has('2')).toBe(false)
  })
})
