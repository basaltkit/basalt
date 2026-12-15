import { tableView, type Resource } from '@basaltkit/admin'
import { formatCell } from './format.js'

export interface DataTableProps {
  resource: Resource
  rows: Record<string, unknown>[]
  onRowClick?: (row: Record<string, unknown>) => void
  emptyLabel?: string
  /** Columns not to show — the foreign key in a detail table, where every row has the same. */
  hiddenColumns?: string[]
}

/** Renders a resource's rows as a table, columns and cell formatting derived from the schema. */
export function DataTable({ resource, rows, onRowClick, emptyLabel = 'No records', hiddenColumns }: DataTableProps) {
  const full = tableView(resource, rows)
  const view = hiddenColumns?.length ? { ...full, columns: full.columns.filter((c) => !hiddenColumns.includes(c.name)) } : full

  return (
    <table>
      <thead>
        <tr>
          {view.columns.map((column) => (
            <th key={column.name}>{column.label}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {view.rows.length === 0 ? (
          <tr>
            <td colSpan={view.columns.length}>{emptyLabel}</td>
          </tr>
        ) : (
          view.rows.map((row, index) => (
            <tr
              key={String(row[resource.idField] ?? index)}
              {...(onRowClick ? { onClick: () => onRowClick(row) } : {})}
            >
              {view.columns.map((column) => (
                <td key={column.name}>{formatCell(row[column.name], column)}</td>
              ))}
            </tr>
          ))
        )}
      </tbody>
    </table>
  )
}
