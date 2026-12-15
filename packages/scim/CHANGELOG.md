# @basaltkit/scim

## 0.1.0

### Minor Changes

- 596da41: New package: SCIM 2.0 provisioning (LexFirma L06). `scimPlugin({ directory })` + `scimRoutes()` serve `/Users`, `/Groups`, `/ServiceProviderConfig`, `/ResourceTypes` and `/Schemas` for an identity provider (Entra ID, Okta, Google) to create, update and deactivate the people of a tenant: filters (`parseScimFilter`, `matchesScimFilter`, `equalityOf`), PATCH as identity providers send it (`applyScimPatch`), paging capped at `maxResults`, `application/scim+json`, SCIM error bodies. Guarded by default by an API key with the `scim:provision` scope; passwords are never stored. Your storage behind a five-method `ScimDirectory` (`MemoryScimDirectory` for tests). Hooks `scim:user_created|updated|deleted` (with `deactivated`) and `scim:group_*`. Same routes on Fastify, Express and Hono.
