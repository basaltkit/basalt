# @basaltkit/text-extract

## 0.1.0

### Minor Changes

- c3986a8: New package: `extractText()` gets plain text out of PDF, DOCX, ODT, RTF and text files, for search and indexing (LexFirma E21).
  
  - PDF is read with the optional `unpdf` peer, in a worker thread with time and memory ceilings.
  - DOCX and ODT are read with a built-in ZIP reader that caps the inflated size, which stops decompression bombs.
  - It never throws on an unreadable file. It returns a status: `extracted`, `no_text`, `unsupported`, `too_large` or `failed`.
