---
'@basaltkit/auth': minor
'@basaltkit/auth-prisma': minor
---

Auth events in the operation's transaction (BK-U23). `authPlugin({ transaction })` and `apiKeysPlugin({ transaction })` take a runner (`(fn) => prisma.$transaction((tx) => txs.run(tx, fn))`) that wraps the writes of each successful operation together with the hook that reports it: register, login, social login, account link and adoption, logout, email verification, password reset, MFA enable/disable, API key issue/update/rotate/revoke. With `auditPlugin({ chaining: 'deferred', ambientTransaction })` the captured `auth:*` entry commits or rolls back with the change. Failure events stay outside, so a refused attempt is still recorded; passwords are hashed before the transaction opens. `@basaltkit/auth-prisma`: every store and `prismaAuthStores` also accept a client resolver (`() => txs.getStore() ?? prisma`), read at each call. Without the option nothing changes.
