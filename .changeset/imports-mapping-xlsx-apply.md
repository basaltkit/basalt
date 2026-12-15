---
'@basaltkit/exports': minor
'@basaltkit/exports-xlsx': minor
---

Imports for onboarding: a mapping screen, Excel files, and a dry run before an idempotent write (LexFirma L07).

- `inspectImport(def, input)` reads the header and a few rows → each header's suggested column, the required columns still unmapped, and a raw sample. `readImport(def, input, { mapping })` takes the user's choice (file header → column key, or `null` to ignore it).
- `readImport` / `inspectImport` also take already-split records (`{ records }`); cells marked `typed` are read canonically (`.` decimals, ISO dates) whatever the locale.
- `applyImport(result, { key, apply, existing?, dryRun?, stopOnError? })` writes rows through your upsert in file order with a per-line report: duplicate keys in the file are refused (`DUPLICATE_KEY`), a rejected row is `APPLY_FAILED` and the rest go on; `dryRun` writes nothing and counts creates vs updates.
- `exports-xlsx`: `readXlsx(bytes, { sheet })` reads one sheet of an `.xlsx` into those records — shared/inline strings, numbers and dates (1900/1904 systems, built-in and custom date formats), formula results — with a dependency-free, zip-bomb-bounded ZIP reader (`ZipReader`).
