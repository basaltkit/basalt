---
'@basaltkit/deploy': patch
---

Zero-downtime under compose: the first run no longer fails in preflight. Every `docker compose` command passed `-f <stateDir>/compose.zero.yml` as soon as `zeroDowntime` was on, but the release writes that file — so before the first zero-downtime release compose refused the missing file (and C1 then misread port 3001 as foreign). The override is now passed only once it exists.
