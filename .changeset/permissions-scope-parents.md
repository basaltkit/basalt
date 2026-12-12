---
'@basaltkit/permissions': minor
---

Hierarchical scopes (BK-U16). `GateOptions.scopeParents: (scope) => ancestors` makes a grant held on a scope hold below it (a faculty's coordinator on its departments). `can()`/`authorize()`/`meta.can` walk the ancestors of the request scope; new `gate.canIn(user, permission, scope)` / `gate.authorizeIn()` check in an explicit scope; `describeAccess(user, { scope })` reports what holds there. Answers are cached per request, validated (at most 32, global scopes dropped), and writes are never widened. Policy actions may now contain `:` — `curriculum:plan:approve` reaches the `'plan:approve'` check of `definePolicy('curriculum', …)` (previously such permissions never reached a policy).
