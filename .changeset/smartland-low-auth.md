---
'@basaltkit/auth': minor
---

Session profiles (SmartLand BK-002): `sessionProfiles: { mobile: { accessTtl, refreshTtl } }` names token lifetimes that a password login picks, with `auth.login(email, password, { profile })` or `authRoutes({ sessionProfile: (request) => name })`. The profile is recorded in the refresh-token family, so rotations keep the login's lifetimes, and no store schema changes. An unknown profile is refused with `UnknownSessionProfileError` (400) before the password is checked; a bad profile name or duration fails at boot.
