<p align="center">
  <a href="https://basaltkit-docs.pages.dev">
    <img src="https://basaltkit-docs.pages.dev/social-card.png" alt="Basalt" width="440">
  </a>
</p>

# @basaltkit/text-extract

Plain text out of **PDF, DOCX, ODT, RTF and text** files, for full-text search and indexing. It installs no system binaries.

## What this module solves

Searching inside the documents people upload means reading every one of them, in the background, on a server where Poppler or `unzip` may not be installed. This package does it in JavaScript:

- **PDF** is read with [`unpdf`](https://www.npmjs.com/package/unpdf) (bundled pdf.js), an optional peer.
  - It runs in a **worker thread**. Past the time ceiling the thread is terminated, not left running behind a `Promise.race`. It also has a heap ceiling.
  - Script evaluation from the file is off (CVE-2024-4367), and so are system fonts.
- **DOCX and ODT** are read with a built-in ZIP reader over `node:zlib`.
  - Only one entry is inflated: `word/document.xml` or `content.xml`.
  - Its inflated size is capped, so a 50 KB file that inflates to 4 GB is stopped.
- **RTF and text** (txt, md, csv): RTF is decoded by hand. Text is read as UTF-8, or Windows-1252 when it is not valid UTF-8.

There is no OCR. A scanned PDF or an image comes back `no_text`.

## Installation

```bash
pnpm add @basaltkit/text-extract
pnpm add unpdf   # only if you read PDFs
```

## Usage

```ts
import { extractText } from '@basaltkit/text-extract'

const { content } = await files.download(fileId)
const result = await extractText({ content, contentType: record.contentType, name: record.name })

if (result.status === 'extracted') {
  for (const part of result.parts) {
    // part.kind: 'page' (PDF page `number`) or 'chunk' (~3000 chars, cut between paragraphs)
    await search.index('documents', { id: `${fileId}:${part.number}`, title: record.name, text: part.text })
  }
}
```

`extractText` **never throws** on a file it cannot read. It returns a status, so a queue keeps going:

| `status` | Meaning |
|---|---|
| `extracted` | `parts` holds the text. `note` says if pages or characters were left unread. |
| `no_text` | Empty, a scanned PDF, or an image. Needs OCR. |
| `unsupported` | Unknown format, a password-protected PDF, or a PDF without `unpdf` installed. |
| `too_large` | Over `maxBytes`, over the inflated-size ceiling, or past `timeoutMs`. |
| `failed` | A corrupt file. `note` has the reason. |

## Limits

`extractText(file, limits)` takes these limits:

| Limit | Default |
|---|---|
| `maxBytes` | 25 MiB |
| `maxPages` | 2000 |
| `maxChars` | 3 000 000 (the inflated ZIP entry is capped at 8×) |
| `timeoutMs` | 60 000 |
| `maxMemoryMb` | 512 (heap of the PDF worker) |
| `chunkSize` | 3000 |

The converters are exported on their own too: `docxToText`, `odtToText`, `rtfToText` and `detectFormat`.

## License

MIT
