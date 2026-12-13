# Review checklist for Basalt changes

Run through it for your own changes and when reviewing someone else's. Each
"no" is a finding; cite file:line.

## APIs and dependencies
- [ ] Every `@basaltkit/*` import exists in the installed `.d.ts` (no invented
      functions/options/meta keys/tokens; no `app.use`, `container.resolve`,
      `ctx().logger`, free `on()`).
- [ ] Imports only from packages declared in `package.json`; no deep imports
      into `dist/`.
- [ ] No hand-rolled duplicate of a framework feature (auth, RBAC, tenancy
      scoping, outbox, queue retries, rate limiting, audit, file uploads, env
      validation).
- [ ] New dependencies justified; `@basaltkit/*` majors consistent; one Zod copy.
- [ ] Dev tools (`@basaltkit/ai`, `generator`) not imported from `src/`.

## Structure
- [ ] Plugins: bindings in `register`, I/O/subscriptions in `boot`, cleanup in
      `shutdown`; correct `dependsOn` names; unique `app:` name.
- [ ] No scoped token resolved in a singleton factory; no `ctx()`/`db()` at
      module scope.
- [ ] Module boundaries: no imports of another module's repository/internal
      files; cross-module via service token, events or outbox.
- [ ] Composition stays in `src/app.ts` (`buildApp` returns unbooted app);
      env read only via `src/env.ts`.

## Security
- [ ] Every non-public route declares `meta.auth`; data-changing routes
      declare `meta.can` (and a resource requirement/policy for row-level
      rules).
- [ ] No `allowUnguardedMeta`, `onMissingTenant: 'bypass'`,
      `onRawInTenant: 'allow'`, `onMissingPolicy: 'rbac'`, `scope: null`,
      `superAdmin` widening, unless the user explicitly decided it.
- [ ] Multi-tenant: `tenantMembershipPlugin` registered; every tenant-owned
      query scoped (`requireTenantId`/`tenantScoped`/extended `db`); no
      `tenantId: ctx().tenant?.id`; central routes `tenant: false`/`'never'`;
      composite FKs with `tenantId`.
- [ ] `HttpError` details contain no secrets/internals (`internalDetails` for
      operator data); logs carry no tokens/PII.
- [ ] Secrets via `secret()` without production defaults.

## Data consistency
- [ ] Multi-write operations in one transaction; audit/outbox writes inside it
      pass `{ tx }`; events/jobs dispatched after commit.
- [ ] State transitions guarded in the same statement (`updateMany` with the
      precondition) or with an isolation level that prevents races.
- [ ] Each business fact audited once (transactional `record` with
      `auditPlugin({ events: [] })`, or event capture — not both).
- [ ] Policies decide who; state preconditions are service 409s.
- [ ] Job/outbox handlers idempotent; jobs that touch tenant data enter
      `tenancy.run`.
- [ ] Migrations created with `db:migrate` (never `db push`); framework models
      synced with `prisma:sync`.

## Tests and verification
- [ ] Tests cover success + 401 + 403 + 400 + cross-tenant isolation (+
      rollback for transactional code).
- [ ] `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm basalt ai:doctor`
      green — output actually observed, not assumed.
- [ ] Features that claim adapter neutrality tested on more than one adapter
      where relevant.
