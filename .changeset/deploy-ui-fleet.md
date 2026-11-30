---
'@basaltkit/deploy-ui': minor
---

Fleets (RFC 0013): `fleets` in the targets file group targets of one app; the Fleet screen plans every server first (nothing is deployed unless every plan is clean, asks nothing and has its approval), then runs `run --detach` batch by batch, follows each run to its exit code and stops at the first failure. Renaming or removing a target keeps the fleets consistent.
