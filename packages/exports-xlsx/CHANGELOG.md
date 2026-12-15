# @basaltkit/exports-xlsx

## 1.3.0

### Minor Changes

- 3f508bf: LexFirma round 4:
  - `graphDriver` asks `getAccessToken({ forceRefresh: true })` once after a 401 and retries the request. Only a second refusal throws `MailboxAuthRequiredError`.
  - `graphDriver` now writes spaces in `$filter` as `%20`.
  - `inboundWebhookRoutes({ challenge: { verifyToken } })` accepts a function, so each tenant can have its own token.
  - `readXlsx` reads cells with a time-only format (`h:mm`, `[h]:mm:ss`) as `HH:MM:SS` instead of a date.

## 1.2.0

### Minor Changes

- 596da41: Imports for onboarding: a mapping screen, Excel files, and a dry run before an idempotent write (LexFirma L07).
  
  - `inspectImport(def, input)` reads the header and a few rows → each header's suggested column, the required columns still unmapped, and a raw sample. `readImport(def, input, { mapping })` takes the user's choice (file header → column key, or `null` to ignore it).
  - `readImport` / `inspectImport` also take already-split records (`{ records }`); cells marked `typed` are read canonically (`.` decimals, ISO dates) whatever the locale.
  - `applyImport(result, { key, apply, existing?, dryRun?, stopOnError? })` writes rows through your upsert in file order with a per-line report: duplicate keys in the file are refused (`DUPLICATE_KEY`), a rejected row is `APPLY_FAILED` and the rest go on; `dryRun` writes nothing and counts creates vs updates.
  - `exports-xlsx`: `readXlsx(bytes, { sheet })` reads one sheet of an `.xlsx` into those records — shared/inline strings, numbers and dates (1900/1904 systems, built-in and custom date formats), formula results — with a dependency-free, zip-bomb-bounded ZIP reader (`ZipReader`).

### Patch Changes

- Updated dependencies [596da41]
  - @basaltkit/exports@1.4.0

## 1.1.0

### Minor Changes

- b2de3d9: `createXlsxFormatter({ sheetName, freezeHeader, dateFormat, widths, format })` (BK-081): Dates become real date cells (Excel serial + date number format), columns' `format` hints become per-column number formats via a new `xl/styles.xml`, widths become `<cols>`, the header row can be frozen and the sheet named (validated and XML-escaped). The default `xlsxFormatter` output is unchanged.

### Patch Changes

- Updated dependencies [b26c9b4]
- Updated dependencies [b2de3d9]
  - @basaltkit/exports@1.3.0

## 1.0.3

### Patch Changes

- b0cc59f: Close documentation drift where the docs promised more than the code delivered.
  
  - **exports:** new `exports.stream(definition, data, format, { chunkSize? })` renders CSV/TSV/JSON/NDJSON incrementally — rows are pulled one at a time from an array or `AsyncIterable` and the file is emitted as an `AsyncIterable<Buffer>` in ~64 KiB chunks (byte-identical to `run()`), so memory stays bounded for large datasets. Formatters opt in with the new optional `ExportFormatter.renderStream()`; buffer-only formatters (XLSX, PDF) are rejected with `ExportNotStreamableError` (`EXPORT_NOT_STREAMABLE`, 400). Adds `exports.streamableFormats()`. The README no longer claims that `run()` avoids loading everything into memory: it buffers by design.
  - **exports-xlsx:** README states that the XLSX formatter is buffer-only.
  - **backup:** README no longer calls dump artifacts "immutable" (they are plain `disk.put()` writes); documents how to get immutability with bucket versioning + S3 Object Lock as the application's responsibility.
  - **comments:** README mention-notification example uses the real `notifier.notify(recipient, definition, data)` API instead of a non-existent `notifications.to(...).send(...)`.
  - **search:** README documents every driver — including `@basaltkit/search-postgres` and `@basaltkit/search-elasticsearch`.
  - **core:** README explains that `runWithContext` must await lazy thenables (Prisma queries) inside an async callback, otherwise they execute outside the context (`PRISMA_TENANT_MISSING`).
  - **testing:** README documents `withTenant` and lists the fakes that are not provided yet.
- Updated dependencies [b0cc59f]
  - @basaltkit/exports@1.2.0

## 1.0.2

### Patch Changes

- 104cfb3: Cells containing XML control characters no longer produce a workbook Excel refuses to open.
  
  `escapeXml` handled `& < > " '` but passed `0x00`–`0x08`, `0x0B`, `0x0C` and `0x0E`–`0x1F` straight through. XML 1.0 forbids them outright, so a single one — easily present in user-supplied data — made the whole sheet unparseable. They are now written with OOXML's `_xHHHH_` escape, and a literal `_xHHHH_` in the data is escaped first so the encoding round-trips. Tab, newline and carriage return are legal XML and stay verbatim.
- 104cfb3: Package-manifest hygiene: a uniform `engines.node`, `sideEffects: false` everywhere, and one zod range.
  
  Three metadata inconsistencies the ecosystem review surfaced, fixed in one sweep — no runtime code changes.
  
  - **`engines.node` was declared on 11 of 85 packages.** Only the `*-sqlite` ones carried `>=22.5.0` (they need `node:sqlite`); the other 74 declared nothing, so `npm install` could not warn anyone on an unsupported runtime. Every package now declares `>=22.5.0` — the floor CI actually exercises, and the floor the sqlite packages already required.
  - **`sideEffects` was absent from all 85.** No package relies on import-time side effects (there is not a single bare `import '@basaltkit/…'` in the tree), so every one now declares `"sideEffects": false` and bundlers can drop unused imports from an app's build.
  - **zod range divergence.** 42 packages allowed `^3.24.0 || ^4.0.0`; `@basaltkit/ai` and `@basaltkit/create-app` pinned `^4.0.0` alone — the only external-dependency inconsistency in the monorepo, and enough to force a duplicate zod into an app that is still on 3.x. Both now use the shared range.
- Updated dependencies [104cfb3]
  - @basaltkit/exports@1.1.2

## 1.0.5

### Patch Changes

- Lockstep 1.0.5 release. No code changes in this package; it moves with the
  ecosystem-wide durable/Redis backend expansion (tenancy, events outbox,
  webhooks, rate-limiting, idempotency). Internal `@basaltkit/*` dependencies now
  use caret ranges (`workspace:^`).

## 1.0.0

### Major Changes

- **First stable release.** The public API is now covered by semantic versioning: breaking changes only in a new major, features in a minor, fixes in a patch. No functional change from 0.32.0 — this release marks the stability commitment across the `@basaltkit/*` ecosystem.

## 0.24.0

### Patch Changes

- @basaltkit/exports@0.24.0

## 0.23.0

### Patch Changes

- @basaltkit/exports@0.23.0

## 0.22.0

### Patch Changes

- @basaltkit/exports@0.22.0

## 0.21.0

### Patch Changes

- @basaltkit/exports@0.21.0

## 0.20.0

### Minor Changes

- 9415b25: New package: `@basaltkit/exports-xlsx` — an XLSX formatter for `@basaltkit/exports`.

  `xlsxFormatter` renders an export definition to a valid single-sheet `.xlsx` (Office Open XML SpreadsheetML) with **zero dependencies**: it ships a small STORE-method ZIP writer (with CRC32) and emits the OOXML parts by hand — headers, escaped inline strings, numeric cells, ISO dates. Register it with `exportsPlugin({ formatters: [xlsxFormatter] })` and use the `'xlsx'` format, or call `xlsxFormatter.render(headers, rows)` directly. The output passes `unzip -t` (correct CRCs) and opens in Excel/LibreOffice/Google Sheets. This is the concrete driver the `@basaltkit/exports` formatter seam was designed for. `zip()` is also exported for other OOXML/ZIP needs. Fully unit-tested, including round-tripping the archive through a minimal ZIP reader.

### Patch Changes

- @basaltkit/exports@0.20.0
