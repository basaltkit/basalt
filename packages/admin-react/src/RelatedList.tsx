import { useMemo, useState } from 'react'
import { scopedDataSource, type AdminDataSource, type Resource } from '@basaltkit/admin'
import { DataTable } from './DataTable.js'
import { ResourceForm } from './ResourceForm.js'
import { useList } from './useList.js'

export interface RelatedListProps {
  /** The master resource, which declares the relation. */
  resource: Resource
  /** The relation's name in `defineResource({ relations })`. */
  relation: string
  /** The master record; its id scopes the detail. */
  parent: Record<string, unknown>
  /** The child resource's data source. RelatedList scopes it to `parent` (see `scopedDataSource`). */
  source: AdminDataSource
  onRowClick?: (row: Record<string, unknown>) => void
  emptyLabel?: string
  addLabel?: string
  submitLabel?: string
  /** No add form. Default false. */
  readOnly?: boolean
}

/**
 * Master-detail: the rows of one relation for one master record — a team's
 * members — with a form that adds one. The foreign key is neither shown nor
 * asked for: it is the parent's id, set by the scoped data source.
 */
export function RelatedList({
  resource,
  relation,
  parent,
  source,
  onRowClick,
  emptyLabel = 'No records',
  addLabel = 'Add',
  submitLabel = 'Save',
  readOnly = false,
}: RelatedListProps) {
  const rel = resource.relation(relation)
  const scope = resource.relationScope(relation, parent)
  const scopeKey = JSON.stringify(scope)
  const scoped = useMemo(() => scopedDataSource(source, scope), [source, scopeKey])
  const { data, loading, error, reload } = useList(scoped)
  const [adding, setAdding] = useState(false)

  return (
    <section aria-label={rel.label} aria-busy={loading}>
      <h3>{rel.label}</h3>
      {error ? <p role="alert">{error instanceof Error ? error.message : String(error)}</p> : null}
      <DataTable
        resource={rel.resource}
        rows={data as Record<string, unknown>[]}
        hiddenColumns={[rel.foreignKey]}
        emptyLabel={emptyLabel}
        {...(onRowClick ? { onRowClick } : {})}
      />
      {readOnly ? null : adding ? (
        <ResourceForm
          resource={rel.resource}
          fixedValues={scope}
          submitLabel={submitLabel}
          onSubmit={async (input) => {
            await scoped.create(input)
            setAdding(false)
            await reload()
          }}
        />
      ) : (
        <button type="button" onClick={() => setAdding(true)}>
          {addLabel}
        </button>
      )}
    </section>
  )
}
