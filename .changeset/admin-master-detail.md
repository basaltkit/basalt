---
'@basaltkit/admin': minor
'@basaltkit/admin-react': minor
'@basaltkit/admin-shadcn': minor
---

Master-detail, for example a team's members or a note's shares (LexFirma C1).

- `defineResource({ relations: { members: { resource, foreignKey, label } } })` declares a detail.
  - `resource.relations()`, `relation(name)` and `relationScope(name, parent)` read it.
  - `UnknownRelationError` is thrown for a name that is not declared.
- `scopedDataSource(source, { teamId })` narrows a data source to one parent:
  - `list` filters by the parent and drops any row outside it, even when the backend ignores the filter;
  - `create` sets the foreign key, and `update` keeps it;
  - `get`, `update` and `remove` treat another parent's row as missing.
- `ListParams.filters` holds exact-match filters, honoured by `memoryDataSource`.
- `RelatedList` (React and shadcn) shows one parent's detail with an add form. The foreign key is neither shown nor asked for.
- `DataTable` gets `hiddenColumns`, and `ResourceForm` gets `fixedValues`.
