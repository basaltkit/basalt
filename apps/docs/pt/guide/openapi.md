# OpenAPI

As tuas rotas já declaram a sua forma com Zod. `openapiPlugin` transforma isso
num documento OpenAPI 3.0 vivo — sem uma segunda fonte de verdade, sem anotações.

[[toc]]

```ts
// src/app.ts
import { z } from 'zod'
import { createApp } from '@basaltkit/core'
import { fastifyPlugin, FASTIFY, route, openapiPlugin } from '@basaltkit/fastify'

export const createUser = route({
  method: 'POST',
  url: '/users',
  body: z.object({ email: z.string().email(), name: z.string() }),
  response: { 201: z.object({ id: z.string() }) },
  meta: { auth: true },                       // → requisito de segurança bearerAuth
  handler: ({ body }) => ({ id: '1', ...body }),
})

const app = await createApp({
  plugins: [
    fastifyPlugin({ routes: [createUser] }),  // regista as rotas para OpenAPI
    openapiPlugin({ info: { title: 'Acme API', version: '1.0.0', description: 'The Acme public API' } }),
  ],
}).boot()

await app.container.get(FASTIFY).listen({ port: 3000 })
// serve GET /openapi.json  (passa `path` para mudar)
```

O `/openapi.json` é montado sem nada à frente — sem guards, sem tenancy — e
responde em qualquer host. Para manter o documento privado, dá meta à rota:
`openapiPlugin({ info, meta: { auth: true } })` passa-a pelos mesmos guards que
as tuas rotas, em todos os adaptadores.

O documento é gerado a partir das rotas registadas da app e dos seus schemas
`body` / `query` / `params` / `response` — por isso `openapiPlugin` precisa de
`fastifyPlugin` (que publica as rotas) presente. O `meta: { auth: true }` de uma
rota torna-se automaticamente num requisito de segurança `bearerAuth`, e o
`meta.scopes` num de API key — vê [Esquemas de segurança](#security-schemes-sessions-and-api-keys).

## Esquemas de segurança: sessões e API keys {#security-schemes-sessions-and-api-keys}

O `security` de cada operação é derivado do meta da rota:

| Meta da rota | `security` | Notas |
|---|---|---|
| `scopes: ['orders:read']` | `[{ apiKeyAuth: [] }]` | mais `x-required-scopes: ['orders:read']`; mesmo com `auth: true`, porque só uma API key com os scopes passa |
| `auth: true` | `[{ bearerAuth: [] }]` | mais `{ apiKeyAuth: [] }` como alternativa só com `apiKey.onAuthRoutes` e sem `meta.apiKey: false` |
| nenhum | nenhum (público) | |

`components.securitySchemes` lista só os esquemas que alguma operação usa:
`bearerAuth` (HTTP bearer, JWT) e `apiKeyAuth`, um esquema `apiKey` no header que
o `apiKeysPlugin` lê. A sua descrição diz que a chave também é aceite como
`Authorization: Bearer <key>`, que uma chave sem `*` só alcança as operações que
listam `x-required-scopes`, e lista todos os scopes que o documento usa.

**Porquê `x-required-scopes`.** O documento é OpenAPI 3.0.3, que só permite
scopes num requisito de segurança para esquemas OAuth2 e OpenID Connect; para um
esquema `apiKey` o array tem de ser vazio. Os scopes de que uma operação precisa
são por isso publicados na extensão `x-required-scopes` ao lado dela.

**A opção `apiKey`.** Por omissão o esquema usa o header `x-api-key` e só aparece
em rotas com `meta.scopes`. Passa o header quando o `apiKeysPlugin` usa um
personalizado, e `false` para deixar as API keys fora do documento (o
`x-required-scopes` continua a ser emitido):

```ts
apiKeysPlugin({ header: 'x-machine-key' })
openapiPlugin({ info, apiKey: { header: 'x-machine-key' } })
```

`onAuthRoutes: true` oferece também a chave como alternativa à sessão nas rotas
com `meta.auth`. Liga-o só quando isso é verdade para as tuas chaves: têm um
`userId`, o `apiKeysPlugin` recebeu `users` (para que uma chave resolva
`ctx().user`, que o `meta.auth` exige), e têm `*` ou o `apiKeysPlugin` define
`allowNarrowKeysOnUnscopedRoutes`. Caso contrário essas rotas respondem 401/403 a
uma chave e o documento afirmaria que a aceitam.

**Idempotency-Key.** Com o `idempotencyPlugin` registado, as operações cujo
método ele protege recebem o seu header (como configurado, por omissão
`Idempotency-Key`) como parâmetro de header opcional, com o comportamento de
replay, 409 e 422 descrito. Passa `idempotency: false` para o deixar de fora. O
`generate:docs` escreve o mesmo documento que o plugin serve.

## Renderizar uma UI

`ui: true` serve uma Swagger UI do documento em `/docs`, ou em `ui: { path }`:

```bash
pnpm add swagger-ui-dist
```

```ts
openapiPlugin({ info: { title: 'Orders API', version: '1.0.0' }, ui: true })
// GET /docs → Swagger UI sobre o /openapi.json
```

A página e os seus assets são servidos pela própria app, a partir da instalação
do `swagger-ui-dist` da app, sem CDN. A página tem um CSP estrito próprio
(`script-src 'self'`, sem script inline), por isso aparece mesmo com o CSP de
lock-down do `securityPlugin`, e o resto da API continua bloqueado. As rotas da
UI usam o mesmo `meta` que o documento: se `meta: { auth: true }` protege o
`/openapi.json`, protege também o `/docs`. Os assets são lidos uma vez, no
arranque. Sem o `swagger-ui-dist`, o arranque falha com
`OpenApiUiAssetsMissingError`, que indica o comando de instalação. Passa
`ui: { assetsDir }` para servir os ficheiros de outra pasta.

| Opção `ui` | Omissão | Descrição |
| --- | --- | --- |
| `path` | `'/docs'` | Caminho da página. Os assets são servidos debaixo dele. |
| `assetsDir` | o `swagger-ui-dist` da app | Pasta com o `swagger-ui.css` e o `swagger-ui-bundle.js`. |
| `title` | `info.title` | Título da página. |

O `/openapi.json` é um documento standard, por isso também se pode apontar
qualquer outro viewer (Redoc, Scalar) para ele.

## Gerar sem servir

`generateOpenApi(routes, info)` é uma função pura — usa-a para escrever a spec
para um ficheiro em CI, ou alimenta-a a um gerador de SDK de cliente.

```ts
import { generateOpenApi } from '@basaltkit/fastify'
import { writeFileSync } from 'node:fs'
import { createUser } from './app.js'

const doc = generateOpenApi([createUser], {
  title: 'Acme API',
  version: '1.0.0',
  description: 'The Acme public API',
})
writeFileSync('openapi.json', JSON.stringify(doc, null, 2))
```

O `zodToJsonSchema()` incluído cobre o subconjunto comum do Zod (objetos, strings
com formatos, números, enums, arrays, unions, optionals/defaults). Tipos
desconhecidos degradam para `{}` em vez de lançar, por isso a documentação nunca
quebra um boot.
