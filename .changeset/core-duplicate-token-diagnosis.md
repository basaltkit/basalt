---
'@basaltkit/core': patch
---

`UnknownTokenError` names a duplicate package copy (LexFirma B18). When no provider is registered for a token but one IS registered under another token with the same description — two copies of the package that creates it, typically after a dependency pulled another major — the message says so and points at `pnpm why`, instead of suggesting a missing plugin. Token identity is unchanged.
