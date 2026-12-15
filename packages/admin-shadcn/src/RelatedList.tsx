import { useCallback, useEffect, useMemo, useState } from 'react'
import { scopedDataSource, type AdminDataSource, type Resource } from '@basaltkit/admin'
import { DataTable } from './DataTable.js'
import { ResourceForm } from './ResourceForm.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card.js'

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
 * shadcn-styled master-detail: the rows of one relation for one master
 * record, in a card, with a form that adds one. The foreign key is neither
 * shown nor asked for: it is the parent's id, set by the scoped data source.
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
  const [rows, setRows] = useState<Record<string, unknown>[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [adding, setAdding] = useState(false)

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      setRows((await scoped.list()) as Record<string, unknown>[])
      setError(null)
    } catch (caught) {
      setError(caught)
    } finally {
      setLoading(false)
    }
  }, [scoped])

  useEffect(() => {
    void reload()
  }, [reload])

  return (
    <Card aria-label={rel.label} aria-busy={loading}>
      <CardHeader>
        <CardTitle>{rel.label}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {error ? (
          <p role="alert" className="text-sm font-medium text-destructive">
            {error instanceof Error ? error.message : String(error)}
          </p>
        ) : null}
        <DataTable
          resource={rel.resource}
          rows={rows}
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
          <Button type="button" variant="outline" onClick={() => setAdding(true)}>
            {addLabel}
          </Button>
        )}
      </CardContent>
    </Card>
  )
}
