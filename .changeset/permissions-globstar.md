---
"@basaltkit/permissions": minor
---

**A final `**` covers any depth (BK-008).** `'platform:*'` only covers one more segment, so apps granted `'platform:*:*'` to reach `'platform:a:b'`. `'platform:**'` now covers one or more segments under `platform` (`platform:tenants`, `platform:tenants:suspend`), but not `platform` itself. It works in `permissionMatches` (including the browser entry `@basaltkit/permissions/match`), in grants and roles, and in delegations, which intersect it exactly. `**` is valid only as the last segment after at least one other; `'**'`, `'**:read'` and `'a:**:b'` are refused as malformed.
