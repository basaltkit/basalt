# Autenticação

`@basaltkit/auth` fornece autenticação completa do lado do servidor com os dados na
**tua** base de dados — sem dependência de fornecedor. Hashing de passwords, JWT com
rotação de refresh, sessões, MFA (TOTP), passkeys, login social, API keys e rotas
prontas a usar. Responde a *quem está a chamar*; deliberadamente não responde a *o
que essa pessoa pode fazer* — isso é [autorização](/pt/guide/authorization) — e é
desacoplado da framework HTTP, pelo que a mesma ligação funciona em Fastify, Express
e Hono (vê [Adaptadores](/pt/guide/adapters)).

[[toc]]

## Modelo mental

Cinco peças, e só ligas as duas primeiras à mão:

| Peça | Registada por | O que faz |
| --- | --- | --- |
| **Enricher** | `authPlugin` | Lê `Authorization: Bearer <jwt>` ou `x-session-id` e define `ctx().user`. **Sem** credenciais → o pedido fica anónimo, sem erro. Um token *explicitamente* inválido ou expirado → `401` |
| **Guard** | `authPlugin` | Uma rota que declara `meta: { auth: true }` exige `ctx().user` — anónimo → `401 AUTH_REQUIRED` |
| **Enricher + guard** | `apiKeysPlugin` | Autentica bearers com prefixo `mk_` / `x-api-key` para `ctx().apiKey`, e impõe `meta.scopes` |
| **Serviço `Auth`** | `authPlugin`, token `AUTH` | Tudo o que as rotas chamam: registo, login, refresh, sessões, verificação, reposição, MFA. Alcança-o com `app.container.get(AUTH)` |
| **Rotas** | `authRoutes()` · `mfaRoutes()` · `apiKeyRoutes()` · `oauthRoutes()` | Invólucros finos e substituíveis sobre o serviço |

Duas durações de token sustentam a sessão: um **access token** curto (JWT, 15m)
enviado em cada pedido, e um **refresh token** longo (30d) trocado por um novo par.
O refresh é rotativo com deteção de reutilização — repetir um token já consumido
revoga a família inteira.

Para aplicações de browser, o `POST /auth/login` também cria uma sessão no
servidor e devolve um cabeçalho `Set-Cookie`. O cookie `basalt_session` é
`HttpOnly`, `SameSite=Lax`, limitado a `/` e marcado como `Secure` em produção —
o que, como em todo o Basalt, significa tudo excepto um `NODE_ENV=development`
ou `test` explícito (um `NODE_ENV` não definido conta como produção).
Pedidos same-origin do browser enviam-no automaticamente, sem expor o JWT ao
JavaScript. Mantém os access e refresh tokens fora de `localStorage`.

::: tip O `meta.auth` é um pedido de proteção, e é verificado no arranque
O `authPlugin` reivindica a chave de meta `auth`. Uma rota que declara `meta.auth`
sem o `authPlugin` registado serviria desprotegida, por isso cada adaptador recusa
arrancar com `UnguardedRouteMetaError` (`HTTP_UNGUARDED_ROUTE_META`) — detalhado em
*Proteger rotas* mais abaixo.
:::

## Configuração

O arranque mais rápido usa os stores em memória — perfeitos para experimentar, mas
tudo desaparece ao reiniciar. Regista o plugin e as rotas prontas a usar:

```ts
import { createApp } from '@basaltkit/core'
import { fastifyPlugin, FASTIFY } from '@basaltkit/fastify'
import { authPlugin, authRoutes, MemoryUserSource } from '@basaltkit/auth'

const app = await createApp({
  plugins: [
    authPlugin({
      users: new MemoryUserSource(), // em produção: implementa UserSource sobre a tua BD
      secret: process.env.AUTH_SECRET!, // assina os JWTs (HS256) — mantém-no secreto
      accessTtl: '15m', // access token de curta duração (predefinição)
      refreshTtl: '30d', // refresh token de longa duração (predefinição)
    }),
    fastifyPlugin({ routes: authRoutes() }),
  ],
}).boot()

await app.container.get(FASTIFY).listen({ port: 3000 })
```

::: warning Aviso
O `secret` é a chave do cofre. Usa um valor longo e aleatório (`openssl rand -base64 48`),
carrega-o a partir de uma variável de ambiente e nunca o faças commit. Se for exposto,
qualquer um pode forjar tokens. Serve sempre a autenticação sobre HTTPS.
:::

## Stores duráveis (produção)

`authPlugin` aceita um store para cada peça móvel — troca os padrões `Memory*`
por um backend durável e os utilizadores mantêm-se autenticados, as API keys continuam
a funcionar e os tokens de password-reset sobrevivem a um redeploy. Dois backends oficiais
vêm prontos a usar.

### SQLite — `@basaltkit/auth-sqlite`

Zero dependências externas, construído sobre o `node:sqlite` do Node (Node 22.5+; no 22.x
corre com `--experimental-sqlite`, estável e sem flag no Node 24):

```ts
import { authPlugin, apiKeysPlugin } from '@basaltkit/auth'
import { sqliteAuthStores } from '@basaltkit/auth-sqlite'

const s = sqliteAuthStores('./data/auth.db') // ':memory:' por padrão; abre + migra

const app = await createApp({
  plugins: [
    authPlugin({
      secret: process.env.AUTH_SECRET!,
      users: s.users,
      sessions: s.sessions,
      refreshTokens: s.refreshTokens,
      tokens: s.tokens, // verificação de email + reposição de password
      mfa: s.mfa,
      accountLinks: s.accountLinks, // subject do fornecedor OAuth/OIDC → conta
    }),
    apiKeysPlugin({ store: s.apiKeys, users: s.users }),
    fastifyPlugin({ routes: authRoutes() }),
  ],
}).boot()
```

`sqliteAuthStores()` também aceita um `DatabaseSync` que já tenhas aberto, para que a
autenticação possa partilhar uma ligação com o resto da tua app. Os stores individuais
(`SqliteUserSource`, `SqliteSessionStore`, …) também são exportados se quiseres misturar
backends. O `s.passkeys` é um `PasskeyStore` durável para `webauthnPlugin({ credentials })`.

Uma base de dados criada antes de os emails serem canonicalizados pode ter linhas
que só diferem em maiúsculas/minúsculas; a pesquisa desse email lança
`AUTH_EMAIL_AMBIGUOUS` em vez de escolher uma. O `normalizeAuthUserEmails(s.db)`
passa a minúsculas as linhas sem gémea, reporta as gémeas para as fundires
(`{ normalized, conflicts }`, `dryRun: true` para pré-visualizar) e, quando já não
houver nenhuma, cria o índice único insensível a maiúsculas.

### Prisma — `@basaltkit/auth-prisma`

Para PostgreSQL/MySQL. Copia os modelos `Auth*` de
`@basaltkit/auth-prisma/schema.prisma` para o teu `schema.prisma`, corre
`prisma migrate dev && prisma generate` e depois:

```ts
import { authPlugin, apiKeysPlugin } from '@basaltkit/auth'
import { prismaAuthStores } from '@basaltkit/auth-prisma'
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })

const prisma = new PrismaClient({ adapter })
const s = prismaAuthStores(prisma) // passa o client diretamente, sem cast

authPlugin({
  secret: process.env.AUTH_SECRET!,
  users: s.users,
  sessions: s.sessions,
  refreshTokens: s.refreshTokens,
  tokens: s.tokens,
  mfa: s.mfa,
  accountLinks: s.accountLinks, // precisa do modelo AuthAccountLink
})
apiKeysPlugin({ store: s.apiKeys, users: s.users })
webauthnPlugin({ config, verifier, credentials: s.passkeys }) // precisa do modelo AuthPasskey
```

::: warning Atualizar para o auth-prisma 3.0
O 3.0 guarda o [ciclo de vida das API keys](#apikeys-rotation): `AuthApiKey`
(`auth_api_keys`) ganha `serviceId`, `previousHash` (único),
`previousHashExpiresAt`, `rotatedAt`, `allowedIps` e `meta`. O Prisma seleciona
todas as colunas de um modelo, por isso, assim que o cliente é regenerado,
**todas** as consultas de API keys falham até a base de dados ter as colunas.
Copia o modelo de `@basaltkit/auth-prisma/schema.prisma` (ou
`schema.mysql.prisma` em MySQL) à mão (o `basalt prisma:sync` só acrescenta
modelos em falta, nunca campos novos a um modelo existente), corre
`prisma generate` e depois `prisma migrate dev --name add_api_key_lifecycle` —
com schema-per-tenant, em todos os schemas de tenant (`basalt tenant:migrate`).
O aviso sobre a restrição única em `previousHash` é seguro: a coluna é nova, por
isso todas as linhas têm `NULL`. Numa shell não interativa (CI, um contentor) o
`migrate dev` recusa-se a correr; escreve o SQL com `prisma migrate diff
--from-config-datasource --to-schema prisma/schema.prisma --script` (ou
`API_KEY_LIFECYCLE_MIGRATION_SQL`) num novo
`prisma/migrations/<timestamp>_add_api_key_lifecycle/migration.sql` e aplica-o
com `prisma migrate deploy`. Requer o `@basaltkit/auth` 5. Todas as colunas novas são
anuláveis ou têm por padrão uma lista vazia, por isso as chaves existentes
continuam a funcionar. Enquanto as colunas não existirem, os pedidos com API key
falham com `AUTH_API_KEY_SCHEMA_OUTDATED`, cuja mensagem traz os `ALTER TABLE`
exatos para PostgreSQL e MySQL (também exportados como
`API_KEY_LIFECYCLE_MIGRATION_SQL`). O `auth-sqlite` acrescenta as colunas sozinho.
:::

::: warning Atualizar para o auth-prisma 2.0
O 2.0 acrescenta dois modelos: `AuthAccountLink` (`auth_account_links`, as ligações
de contas OAuth/OIDC) e `AuthPasskey` (`auth_passkeys`, credenciais WebAuthn).
Copia-os de `@basaltkit/auth-prisma/schema.prisma` (ou corre `basalt prisma:sync`)
e depois `prisma migrate dev --name auth_account_links_passkeys` — com
schema-per-tenant, em todos os schemas de tenant. Um client gerado sem eles continua
a compilar; o `s.accountLinks` / `s.passkeys` lançam `AUTH_PRISMA_MODEL_MISSING` no
primeiro uso. As chaves primárias são hashes SHA-256, por isso todas as colunas
indexadas cabem no `VARCHAR(191)` do MySQL; em MySQL copia-os antes de
`@basaltkit/auth-prisma/schema.mysql.prisma`, onde as colunas longas não
indexadas (`subject`, `credentialId`, `publicKey`) são `@db.Text`, e passa
`prismaAuthStores(prisma, { columnLimits: 'mysql' })` — ver
[MySQL](./persistence#mysql).

As pesquisas por email são insensíveis a maiúsculas em PostgreSQL e **recusam a
ambiguidade**: duas linhas legadas que só diferem em maiúsculas fazem o
`findByEmail` lançar `AUTH_EMAIL_AMBIGUOUS`, e o `create` recusa uma variante de
maiúsculas de uma linha existente (`AUTH_EMAIL_TAKEN`). Corre
`normalizeAuthUserEmails(prisma)` uma vez depois de atualizar: passa a minúsculas as
linhas sem gémea e devolve as gémeas (`{ normalized, conflicts }`, `dryRun: true`
para pré-visualizar) para as fundires.
:::

::: warning Atualizar para o auth-prisma 1.5
O 1.5.0 acrescentou uma coluna `expiresAt` anulável ao `AuthApiKey`
(`auth_api_keys`) para a expiração das API keys. Regenerar o client não chega:
acrescenta uma migração (`prisma migrate dev --name add_api_key_expires_at`), que
em PostgreSQL é `ALTER TABLE "auth_api_keys" ADD COLUMN "expiresAt" TIMESTAMP(3);`.
Com schema-per-tenant, aplica-a em **todos** os schemas de tenant — acrescenta-a
às tuas migrações de tenant e corre `basalt tenant:migrate`. Até lá, os pedidos
com API key falham com `AUTH_API_KEY_SCHEMA_OUTDATED`. O `auth-sqlite` acrescenta
a coluna sozinho.
:::

::: tip Dica
Traz o teu próprio UserSource. Não tens base de dados? Implementa o contrato `UserSource`
tu mesmo — quatro métodos sobre as tuas tabelas. `update` é opcional mas **obrigatório**
para verificação de email e reposição de password (`AUTH_UPDATE_UNSUPPORTED` se faltar):

```ts
import type { UserSource, AuthUser, UserPatch } from '@basaltkit/auth'

const users: UserSource = {
  async findByEmail(email) { /* SELECT … WHERE email = ? */ return null },
  async findById(id) { /* SELECT … WHERE id = ? */ return null },
  async create(data) { // data = { email, passwordHash, emailVerified? } — hash já calculado; persiste o emailVerified (omissão false)
    return { id: crypto.randomUUID(), ...data } as AuthUser
  },
  async update(id, patch: UserPatch) { /* UPDATE … */ return null },
  // Opcional: pesquisa de contactos em lote — ver abaixo.
  async findByIds(ids) { /* SELECT id, email, email_verified WHERE id IN (…) */ return [] },
}
```
:::

### Pesquisa de contactos em lote (`findByIds`)

O `findById` responde por um id de cada vez, o que empurra tudo o que precisa dos
**contactos de um grupo** ("enviar email a todos os admins deste tenant") ou para
N idas à base de dados ou — pior — para ler as tabelas de auth directamente no
código da aplicação, acoplando o produto ao schema de auth.

O `findByIds` é o equivalente em lote (opcional) e tem um contrato
deliberadamente mais estreito do que o do `findById`:

- devolve **`PublicUser`**, nunca `AuthUser` — uma pesquisa de directório não tem
  nada que transportar uma hash de password, e os drivers incluídos nem sequer
  fazem `SELECT` das colunas de credenciais;
- uma entrada por id **encontrado**, **pela ordem de `ids`**; os ids sem conta são
  omitidos, por isso o resultado pode ser mais curto do que a entrada;
- ids repetidos colapsam numa única entrada e uma lista vazia devolve `[]` sem
  tocar na base de dados.

```ts
await users.findByIds?.(['u1', 'u2', 'ghost'])
// → [{ id: 'u1', email: 'ada@acme.test', emailVerified: true }, { id: 'u2', … }]
```

O `MemoryUserSource` e os dois drivers incluídos implementam-no; os de SQL enviam
um `WHERE id IN (…)` por bloco de 500 ids, para que um tenant grande não exceda o
limite de parâmetros do driver (`idChunkSize` afina esse valor).

Quem o consome trata-o como uma optimização, nunca como um requisito: o
[`@basaltkit/teams`](/pt/guide/teams#notificar-toda-a-gente-com-um-papel) usa o
caminho em lote quando a tua fonte tem `findByIds` e recorre a um `findById` por
membro quando não tem — passa o mesmo `UserSource` a `teamsPlugin({ users })` e
`teams.roleRecipients('acme', 'admin')` devolve os contactos dos admins.

## Rotas prontas a usar

Regista as rotas incorporadas — cada uma é uma rota simples que podes substituir ou omitir:

```ts
import { authRoutes, mfaRoutes, apiKeyRoutes } from '@basaltkit/auth'
import { fastifyPlugin } from '@basaltkit/fastify'

fastifyPlugin({ routes: [...appRoutes, ...authRoutes(), ...mfaRoutes(), ...apiKeyRoutes()] })
```

`authRoutes()` expõe:

| Endpoint | Body | Notas |
| --- | --- | --- |
| `POST /auth/register` | `{ email, password }` | Sempre `202 { ok: true }` — à prova de enumeração (ver abaixo). Com `register: 'closed'`, `404`; ver [Política de registo](#registration-policy) |
| `POST /auth/login` | `{ email, password, mfaCode? }` | → `{ user, accessToken, refreshToken }` |
| `POST /auth/login/mfa` | `{ challenge, code }` | o segundo passo de um login SSO de uma conta com MFA ([detalhes](#sso-mfa)) |
| `POST /auth/login/redeem` | `{ code }` | troca o `#login_code` de uso único de um login SSO (`delivery: 'code'`), a partir do browser que tem o cookie → `{ user, accessToken, refreshToken }` ([detalhes](#sso-domains-handoff)) |
| `POST /auth/refresh` | `{ refreshToken }` | novo par de tokens; mata a família em caso de reutilização |
| `POST /auth/logout` | `{ refreshToken? }` (corpo opcional) | `204`; revoga a família de refresh quando é dado, e termina a sessão do cookie / `x-session-id` e expira o cookie. Uma SPA só com cookie não envia corpo. Um logout cross-site só com cookie é recusado (`403 AUTH_CSRF_REJECTED`) |
| `GET /auth/me` | — | `meta.auth` — requer `Authorization: Bearer <jwt>` |
| `POST /auth/verify/request` · `POST /auth/verify` | `{ email }` · `{ token }` | verificação de email |
| `POST /auth/password/forgot` · `POST /auth/password/reset` | `{ email }` · `{ token, password }` | reposição de password |

Uma `password` nova (registo, reposição) é validada com `min(8)`, ou com a política
de `authRoutes({ password })`, e o `email` como endereço de email em todas as rotas que
os recebem — uma password mais curta é um erro de validação `400`, não uma conta fraca.
**O login nunca aplica a política**: uma conta cuja password é anterior a uma política
mais exigente continua a entrar, e um estranho não fica a saber nada da política por
um login falhado. Os inputs também têm limite de tamanho antes de qualquer trabalho: emails
até 254 caracteres, passwords até 1024 (seja qual for a política de `password` que
passes), tokens até 512 — um corpo sobredimensionado é um `400`, nunca um hash.

Os emails são **identidades insensíveis a maiúsculas**: o `Auth` apara e converte
para minúsculas cada email antes de o procurar ou de criar uma conta, por isso
`Bob@acme.test` e `bob@acme.test` são a mesma conta. Os stores incluídos também
encontram, sem distinguir maiúsculas, as linhas escritas antes disso.

As rotas não autenticadas que fazem hash, enviam email ou aceitam tentativas —
`register`, `login`, `verify/request`, `password/forgot` e `password/reset` —
declaram `meta.rateLimit: { limit: 10, windowMs: 60_000 }` (por ip de cliente e
rota), imposto quando o rate limiter do `securityPlugin` está ligado. Altera-o ou
remove-o com `authRoutes({ rateLimit: { limit, windowMs } })` /
`authRoutes({ rateLimit: false })`. Sem `securityPlugin({ rateLimit })` nada o
aplica, e o adapter imprime um `console.warn` no arranque com o nome destas rotas
(o arranque não é recusado) — regista o limiter, ou silencia o aviso com
`allowUnguardedMeta: ['rateLimit']` no adapter.

Um início de sessão (`POST /auth/login`, `/auth/login/mfa`, `/auth/login/redeem`)
devolve os tokens **e** abre uma sessão no servidor com o seu cookie. Um cliente que
só usa os tokens bearer (uma SPA que envia `Authorization`) nunca apresenta esse
cookie, e a sessão ficaria no store até expirar: `authRoutes({ session: false })`
entrega só os tokens — sem sessão, sem cookie.

**Escolher as rotas e o caminho.** `authRoutes({ only })` mantém só alguns grupos:
`register`, `login` (`/login`, `/login/mfa`, `/login/redeem`), `session`
(`/refresh`, `/logout`, `/me`), `verify` e `password`. Uma app com o seu próprio login
mantém `only: ['verify', 'password']`, sem filtrar a lista pelo URL (o que manteria
sem aviso uma rota que o pacote acrescente mais tarde). `basePath` serve-as noutro
sítio que não `/auth`: `authRoutes({ basePath: '/api/auth' })` dá
`POST /api/auth/login`, e `mfaRoutes({ basePath: '/api/auth' })` faz o mesmo com as
rotas de MFA.

Independentemente disso, o `Auth` envia no
máximo 3 emails de reposição e 3 de verificação por conta a cada 15 minutos
(`emailRequestThrottle`): pedidos a mais continuam a responder `200` mas não criam
token, por isso os endpoints não servem para inundar um utilizador de emails nem
para ir invalidando o link que acabou de receber.

::: tip Nada aqui revela se uma conta existe
O `POST /auth/register` responde o mesmo `202 { ok: true }` para um registo novo e
para um email já existente, e faz *trabalho equivalente* (continua a fazer o hash da
password) para que o tempo de resposta também coincida. A colisão é sinalizada fora
de banda através do hook `auth:register_existing_email` — envia um email à morada a
dizer "já tens conta, entra ou repõe a password" em vez de deixar escapar a
existência na resposta HTTP. Define `enumerationSafeRegister: false` para voltar ao
comportamento antigo de `409 AUTH_EMAIL_TAKEN`; o `auth.register()` de nível mais
baixo lança sempre num duplicado, independentemente disso.

As rotas `verify/request` e `password/forgot` respondem `200` pela mesma razão; os
seus tokens são enviados por email através dos hooks `auth:verify_requested` /
`auth:password_reset_requested`, nunca devolvidos por HTTP. Uma reposição de password
concluída revoga todas as sessões e refresh tokens.
:::

### Política de registo {#registration-policy}

O `POST /auth/register` serve todos os planos. Num host de tenant isso normalmente
não deve significar "qualquer pessoa que escreva o endereço da empresa fica com
conta lá": o padrão multi-tenant canónico torna o registo num host de tenant
**só por convite**. Diz quem se pode registar com `authRoutes({ register })`, ou
uma vez para todos os caminhos self-service com `authPlugin({ registerPolicy })`:

```ts
import { authPlugin, authRoutes } from '@basaltkit/auth'

// Uma vez: aplica-se à rota de registo E a um primeiro login social / SSO.
authPlugin({ users, secret, registerPolicy: ({ email, tenantId }) => tenantId === undefined || allowList.has(email) })
// …ou por rota:
authRoutes({ register: 'closed' }) // 404 estático AUTH_REGISTRATION_CLOSED
```

| `register` | Comportamento |
| --- | --- |
| omitido (omissão) | A `registerPolicy` do `authPlugin()`, ou aberto quando não há nenhuma |
| `'open'` | Qualquer pessoa, mesmo quando o `authPlugin()` tem uma `registerPolicy` |
| `'closed'` | `404 AUTH_REGISTRATION_CLOSED` para **todos** os pedidos. O corpo não é lido, logo a resposta não diz nada sobre nenhum endereço |
| `(input) => boolean` | Consultada com o `email` canónico e o `tenantId` do pedido (`ctx().tenant?.id`, `undefined` no apex) |

Um predicado que recusa responde o **mesmo `202 { ok: true }`** que um registo bem
sucedido, não cria nada, faz o mesmo trabalho de hash e emite
`auth:register_refused` (`{ email, tenantId?, source: 'register' }`) para o teu
registo de auditoria ou um email fora de banda. Um `404` para "não convidado" ao
lado de um `202` para "convidado" transformaria a rota num oráculo de quem a
empresa convidou. Uma política que lança falha o pedido (fail closed).

A `registerPolicy` do `authPlugin()` também controla o ramo de **criação** de um
login social / SSO (`Auth.socialLogin`). Esse fluxo já está autenticado pelo
fornecedor, por isso a recusa é explícita: `RegistrationClosedError`
(`404 AUTH_REGISTRATION_CLOSED`) mais `auth:register_refused` com
`source: 'social'`. Logins em contas existentes e o `auth.register()` de
confiança nunca são controlados.

Para o habitual "só por convite nos hosts de tenant", o `@basaltkit/teams` traz a
política: `teamsInviteGate(teams)` admite o apex e, num tenant, apenas um endereço
com um convite pendente e não expirado para esse tenant. Ver
[Equipas: registo só por convite](/pt/guide/teams#invite-only-registration).

### O fluxo register → login → refresh (HTTP)

```bash
# 1. Registo
curl -X POST http://localhost:3000/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","password":"secretpassword1"}'

# 2. Login → { user, accessToken, refreshToken }
curl -X POST http://localhost:3000/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","password":"secretpassword1"}'

# 3. Chama uma rota protegida com o access token
curl http://localhost:3000/auth/me -H 'authorization: Bearer <accessToken>'

# 4. Quando o access token expira (15m), troca o refresh token por um novo par
curl -X POST http://localhost:3000/auth/refresh \
  -H 'content-type: application/json' -d '{"refreshToken":"<refreshToken>"}'
```

### O mesmo fluxo em código (a classe `Auth`)

Cada rota é um invólucro fino sobre o serviço `Auth` — alcança-o a partir do
container com o token `AUTH`, ou constrói um diretamente:

```ts
import { AUTH } from '@basaltkit/auth'
const auth = app.container.get(AUTH)

const user = await auth.register('ada@example.com', 'secretpassword1')
const { user: u, tokens } = await auth.login('ada@example.com', 'secretpassword1')
// tokens = { accessToken, refreshToken }
const next = await auth.refresh(tokens.refreshToken) // → novo { accessToken, refreshToken }
await auth.revoke(next.refreshToken) // logout para clientes baseados em tokens
```

### Criar contas a partir de fluxos de confiança {#trusted-account-creation}

O `auth.register()` é a forma de confiança, no servidor, de criar uma conta
(seeding, um back-office, um fluxo de registo que provou o endereço antes de criar
a conta). Nunca faças tu o hash de uma password e insiras a linha. Quando o fluxo já
provou o endereço (o link "abrir empresa" foi clicado a partir dessa caixa de
correio), cria a conta já verificada:

```ts
const owner = await auth.register(email, password, { emailVerified: true })
```

A flag é persistida com a linha (`UserSource.create({ email, passwordHash,
emailVerified })`), por isso o `auth:registered` já traz `emailVerified: true` e um
hook de correio decide sozinho: não verificada, envia o link de verificação;
verificada, não envia. Um login social verificado pelo fornecedor cria a sua conta
da mesma forma.

O `POST /auth/register` público nunca cria uma conta verificada: um campo
`emailVerified` no corpo é ignorado. Um `UserSource` próprio escrito antes de o
`create()` aceitar a flag é corrigido através do `update()`. Uma fonte que não
consegue nenhuma das duas (sem `update()`, um `create()` que ignora a flag) não
consegue guardar a verificação. O `register(…, { emailVerified: true })` exige
`update()` — o mesmo requisito da verificação de email — e sem ele falha com
`UserUpdateUnsupportedError` **antes** de escrever o que quer que seja, por isso
uma nova tentativa recebe o mesmo erro e nunca `EmailTakenError`; um login social cria a conta não verificada, liga-a e autentica o
utilizador — nunca falha a meio, o que deixaria uma conta que todos os logins
seguintes desse fornecedor recusam. Persiste o `emailVerified` no `create()` (ou
implementa o `update()`) para teres contas verificadas.

## Rotação de refresh com deteção de reutilização

Cada refresh consome o token e emite um novo na mesma família. Se um
token já consumido reaparecer — um indicador de roubo — toda a família é revogada:

```ts
const { tokens } = await auth.login(email, password)
const next = await auth.refresh(tokens.refreshToken) // token antigo agora morto

// reproduzir o token antigo lança RefreshReusedError (401 AUTH_REFRESH_REUSED)
// e mata a família inteira — o utilizador tem de voltar a autenticar-se
await auth.refresh(tokens.refreshToken)
```

O consumo é um **compare-and-swap**, não um ler-depois-escrever: o `markUsed`
marca o token como usado só se ele ainda estiver por usar e reporta se foi
*esta* chamada a fazê-lo. Dois refreshes concorrentes do mesmo token — o cliente
legítimo e um ladrão a correr com ele — resolvem-se em no máximo um vencedor e um
`RefreshReusedError`; sem o CAS ambos teriam sucesso e a deteção de reutilização
nunca dispararia. O perdedor revoga a família; se isso acontecer antes de o vencedor
guardar o token rodado, o vencedor também é recusado, pelo que nenhum token
sobrevive à sua família revogada. O mesmo CAS aplica-se aos tokens de uso único de
verificação e reposição. Um refresh token cujo utilizador já não existe é recusado.

O `auth.revokeAllTokens(userId)` é um "terminar sessão em todo o lado" completo:
revoga todos os refresh tokens e sessões de servidor do utilizador e, com um store
`tokenVersions`, todos os access tokens em circulação. Um access token revogado recebe
a mesma resposta que qualquer outra credencial morta: `401 AUTH_TOKEN_INVALID`, nunca
o `400` de um link de email expirado.

::: tip Escrever o teu próprio store
`AuthTokenStore.markUsed` e `RefreshTokenStore.markUsed` devolvem
`Promise<boolean | void>`. Torna o update condicional (`WHERE token = ? AND
used_at IS NULL`) e devolve se alterou alguma linha. Devolver `void` mantém o
comportamento antigo de ler-depois-escrever — continua a compilar e a correr,
mas sem a proteção contra a race.
:::

As passwords são hasheadas com **scrypt** (memory-hard, zero dependências); um
driver argon2id pode ser trocado através do contrato `PasswordHasher`
(`hasher: new MyArgon2Hasher()`). O custo é lido de cada hash guardado, por isso
tem tecto: um hash que declare mais do que N=2^20, r=32, p=16 (ou 512 MiB) nunca
verifica, e uma linha adulterada não consegue prender o CPU em cada tentativa de login.

### Perfis de sessão: durações diferentes por cliente {#session-profiles}

Uma app móvel costuma manter a sessão mais tempo do que um separador do browser. O
`sessionProfiles` dá nome a durações de tokens, e um login por password escolhe uma:

```ts
authPlugin({
  userSource,
  secret: env.JWT_SECRET,
  sessionProfiles: { mobile: { accessTtl: '1h', refreshTtl: '90d' } },
})

// as rotas prontas escolhem o perfil a partir do pedido
authRoutes({ sessionProfile: (request) => (request.headers['x-client-type'] === 'mobile' ? 'mobile' : undefined) })

// ou em código
await auth.login(email, password, { profile: 'mobile' })
```

Um login sem perfil usa o `accessTtl` e o `refreshTtl`, e um perfil que omite um
deles usa o valor geral. O perfil fica registado na família do refresh token, por
isso cada rotação mantém as durações do login que abriu a sessão; o cliente não
pode mudar de perfil no refresh. Um nome de perfil que não está configurado é
recusado com `UnknownSessionProfileError` (400), antes de a password ser
verificada. Os nomes de perfil seguem `^[a-z][a-z0-9_-]{0,31}$`, e um nome ou uma
duração inválidos falham no arranque. Os perfis aplicam-se só a logins por password.

## Claims personalizadas no token {#token-claims}

Um access token leva `sub`, e `tv` / `amr` quando se aplicam. `tokenClaims`
acrescenta claims tuas a **todos** os access tokens que o `Auth` assina — login,
conclusão do MFA (login ou login social com código), login social / SSO, e cada
refresh — e `verifyClaims` (no `authPlugin`) verifica-as em cada pedido que um
bearer token autentica:

```ts
authPlugin({
  users,
  secret: process.env.AUTH_SECRET!,
  // (user, { reason: 'login' | 'social' | 'refresh', amr?, request? }) => claims
  tokenClaims: async (user) => ({ org: await orgOf(user.id) }),
  // (claims, context) => boolean — false → 401 AUTH_TOKEN_CLAIMS_REJECTED
  verifyClaims: (claims, context) => claims.org === context.org?.id,
})
```

- **O refresh volta a derivá-las.** `tokenClaims` é chamada de novo em cada
  refresh (`reason: 'refresh'`, com o `amr` do login), por isso um token rodado
  leva as mesmas claims enquanto os dados de entrada forem os mesmos — e o valor
  atual quando mudaram. A chamada acontece antes de o refresh token ser
  consumido: um erro faz falhar o refresh mas deixa o token utilizável.
- **Os nomes reservados são recusados.** Devolver `sub`, `tv`, `amr`, `iat`,
  `exp`, `nbf`, `iss`, `aud` ou `jti` (`RESERVED_TOKEN_CLAIMS`) faz falhar a
  entrada com `500 AUTH_TOKEN_CLAIM_RESERVED` — uma claim personalizada nunca
  sobrepõe o sujeito, a expiração ou os dados de revogação. Uma `tokenClaims`
  que lança também faz falhar a entrada (fail closed).
- **`verifyClaims` corre antes da procura do utilizador**, depois de passarem a
  assinatura, a expiração e a versão do token. `false` responde
  `401 AUTH_TOKEN_CLAIMS_REJECTED` (`TokenClaimsRejectedError`), seja qual for o
  utilizador que o `sub` encontraria. Só vê access tokens bearer: sessões e API
  keys não têm claims.
- **As claims são legíveis pelo cliente.** Um JWT é assinado, não cifrado — põe
  lá identificadores, nunca segredos.

Ambas são, por omissão, nada: sem elas, os tokens e a verificação ficam
exatamente como antes.

### Ligar os tokens ao tenant {#tenant-bound-tokens}

Com schema-per-tenant e um único segredo de assinatura, a única coisa que impede
um token emitido no tenant A de entrar no tenant B é o seu `sub` não existir no
`auth_users` de B. Quando existe — uma importação de dados, uma linha escrita à
mão, ids de uma sequência — o token de A recebe `200` nas rotas de B e o `can:`
resolve os papéis **de B** para esse id. `tenantBoundTokens()` fecha essa
brecha:

```ts
import { authPlugin, tenantBoundTokens } from '@basaltkit/auth'

plugins: [
  tenancyPlugin({ /* … */ }),          // primeiro: o tenant tem de estar resolvido
  authPlugin({ users, secret, ...tenantBoundTokens() }),
]
```

- todos os access tokens levam `tid` — o id do tenant onde foram emitidos
  (`ctx().tenant.id`), ou `null` no plano central;
- um bearer token só é aceite onde `tid` é igual ao tenant resolvido para o
  pedido. Noutro tenant, no apex, ou sem `tid` (emitido antes de a ligação estar
  ativa) é `401 AUTH_TOKEN_CLAIMS_REJECTED`.

Devolve `{ tokenClaims, verifyClaims }` e compõe com as tuas:
`tenantBoundTokens({ claim: 'tenant', tokenClaims, verifyClaims })` (a tua
verificação corre depois de a do tenant passar). O auth lê `ctx().tenant`
estruturalmente e não depende de `@basaltkit/tenancy`. Ativá-lo recusa os access
tokens já em circulação (não têm `tid`); os clientes recuperam no refresh
seguinte, que já sai ligado. Tokens emitidos fora de um pedido (um script, um
job) ficam com o tenant do `tenancy.run` à volta.

### Contas desactivadas: `canSignIn` {#can-sign-in}

Uma conta suspensa, de um aluno já formado ou bloqueada deve deixar de
funcionar logo, não quando os tokens expirarem. Dá ao `authPlugin` uma política
`canSignIn`:

```ts
authPlugin({
  users,
  secret: env.JWT_SECRET,
  canSignIn: (user) => user.status === 'active',
})
```

É perguntada em todas as entradas: login com password, login social e SSO,
refresh, `createSession()`, e em cada pedido que traga um bearer token ou uma
sessão. Uma conta recusada recebe `AUTH_ACCOUNT_DISABLED`
(`AccountDisabledError`): `403` no login, no login social e no `createSession()`,
onde a entrada é recusada; `401` num bearer token, numa sessão ou num refresh
token que o cliente já tem, para que o cliente o trate como sessão terminada e
volte ao login em vez de mostrar "sem permissão". Um refresh recusado também revoga a família do token,
para que o refresh token antigo não possa ser reutilizado mais tarde. A política
lê o `PublicUser` que o teu store devolve: guarda no store o campo que ela
verifica, para que uma alteração se veja no pedido seguinte. O
`auth.canSignIn(user)` e o `auth.assertCanSignIn(user)` correm a mesma
verificação a partir do teu código.

### Exigir SSO: `signInMethod` {#sign-in-method}

O `canSignIn` responde *se* uma conta pode ser usada; o `signInMethod` responde
*como* pode entrar. É perguntado uma vez, no login, depois de as credenciais
estarem certas — por isso um escritório que ligou o SSO pode recusar passwords:

```ts
authPlugin({
  users,
  secret: env.JWT_SECRET,
  signInMethod: async (user, { method }) =>
    method !== 'password' || !(await firms.requiresSso(user.email)),
})
```

O `method` é `'password'` (`auth.login`), `'social'` (OAuth/OIDC, com o nome do
`provider`) ou `'saml'`. Uma recusa é `403 AUTH_METHOD_NOT_ALLOWED`
(`SignInMethodNotAllowedError`, `details: { method }`) e o hook
`auth:method_refused`. Um login com passkey acaba na tua própria chamada a
`createSession()` — verifica a política aí se permitires passkeys.

### Códigos de uso único para quem não é utilizador: `OneTimeCodes` {#one-time-codes}

Um signatário, um convidado ou um cliente que não é utilizador pode ainda assim
provar que tem um telemóvel ou uma caixa de correio. O `OneTimeCodes` emite
códigos numéricos e verifica-os — a entrega é tua (mailer, `smsChannel`):

```ts
const codes = new OneTimeCodes({ store, secret: env.OTP_SECRET }) // store: OneTimeCodeStore
const code = await codes.issue(`portal:${client.id}`)             // substitui o código pendente
await codes.verify(`portal:${client.id}`, input)                  // true uma vez
```

Só se guarda um hash com chave; um código expira (`ttl`, 10 min por defeito),
funciona uma vez (duas respostas certas em corrida: só uma ganha) e é queimado
após `maxAttempts` tentativas erradas (5 por defeito). Um `store` partilhado
precisa de um `secret` partilhado — o `attempt()` dele tem de ser atómico e o
`delete()` tem de dizer se havia código.

## Proteger rotas e ler o utilizador

`authPlugin` regista um **enricher** (lê `Authorization: Bearer <jwt>`, o cookie
de sessão ou `x-session-id` e define `ctx().user`) e um **guard**. Declara `meta.auth` numa
rota; o guard devolve `401 AUTH_REQUIRED` para pedidos anónimos. `ctx().user`
é um `PublicUser` — nunca inclui o hash da password:

```ts
import { ctx } from '@basaltkit/core'
import { route } from '@basaltkit/fastify'

route({
  method: 'GET',
  url: '/me',
  meta: { auth: true }, // anónimo → 401 AUTH_REQUIRED
  async handler() {
    const user = ctx().user // { id, email, emailVerified, … }
    return { hello: user?.email }
  },
})
```

A sessão de browser pode ser configurada através de `sessionCookie`:

```ts
authPlugin({
  users,
  secret: process.env.AUTH_SECRET!,
  sessionCookie: {
    name: 'app_session',
    path: '/app',
    sameSite: 'Strict',
    secure: true,
  },
})
```

Um pedido sem credenciais permanece anónimo (sem erro); um token explicitamente
inválido ou expirado devolve `401 AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED`.

### Sessões por cookie e CSRF {#cookie-sessions-and-csrf}

O cookie de sessão é *ambiente* — o browser anexa-o a pedidos que outros sites
desencadeiam. Por isso, um pedido cuja única credencial é esse cookie, com um
método que não seja `GET`/`HEAD`/`OPTIONS`, **não é autenticado** quando o browser o
marca com `Sec-Fetch-Site: cross-site` ou `same-site` (um subdomínio irmão, que o
`SameSite=Lax` não trava), ou quando o seu `Origin` não é nem o host do próprio
pedido nem uma origem de confiança. Uma rota com `meta.auth` responde então
`403 AUTH_CSRF_REJECTED`. Bearer tokens, `x-session-id` e API keys não são
credenciais ambiente e não são afetados; pedidos sem metadados de browser (curl,
servidores) passam. Permite um front-end servido de outra origem, ou desativa:

```ts
authPlugin({ users, secret, csrf: { trustedOrigins: ['https://app.example.com'] } })
authPlugin({ users, secret, csrf: false }) // não recomendado
```

### Duração da sessão: timeout de inatividade e cookies `__Host-` {#session-hardening}

`sessionTtl` (por omissão `30d`) é uma duração **absoluta**: uma sessão ativa
termina nesse momento na mesma. `sessionIdleTtl` acrescenta um timeout de
**inatividade** — uma sessão sem uso durante mais tempo é recusada (o pedido fica
anónimo, por isso uma rota `meta.auth` responde `401`) e apagada:

```ts
authPlugin({
  users,
  secret: process.env.AUTH_SECRET!,
  sessions: s.sessions,
  sessionTtl: '12h',      // absoluta
  sessionIdleTtl: '30m',  // inatividade
  sessionCookie: { name: '__Host-session' },
})
```

A atividade é registada com o `touch()` do store, no máximo uma vez por
`min(60s, sessionIdleTtl / 4)`, por isso o limite efetivo de inatividade pode
exceder a configuração nessa medida. O store tem de implementar `touch`: o store
em memória e o `@basaltkit/auth-sqlite` implementam; o `@basaltkit/auth-prisma`
implementa com `prismaAuthStores(prisma, { trackSessionActivity: true })` depois
de acrescentares a coluna `lastSeenAt`. Um store sem `touch` faz o `authPlugin`
falhar no arranque em vez de não aplicar o timeout em silêncio.

Quando ativas a opção, uma sessão sem `lastSeenAt` (gravada antes de o store o
registar) começa a contar a inatividade no próximo uso. Uma sessão que já o tem
é medida a partir dele — e, com a opção desligada, nada o atualizou, por isso
ainda guarda a hora de criação. Conta que as sessões mais antigas do que
`sessionIdleTtl` terminem uma vez, no pedido seguinte, quando ativares a opção.

Um cookie chamado `__Host-…` ou `__Secure-…` tem de cumprir as regras de prefixo
do browser, senão o browser descarta-o em silêncio e cada login «tem sucesso»
sem sessão. O Basalt aplica-as: os dois prefixos implicam `Secure` quando
`secure` não está definido — em qualquer ambiente, por isso também funciona em
`http://localhost` — e `__Host-` implica `Path=/` (o Basalt nunca define
`Domain`). Fora de produção, esse `Secure` implícito regista um aviso único no
arranque: os cookie jars dos clientes de teste (supertest, tough-cookie) não
devolvem um cookie `Secure` sobre `http` simples, por isso usa um nome sem
prefixo fora de produção (`name: isProd ? '__Host-sid' : 'sid'`) ou define
`secure: true` explicitamente, o que silencia o aviso.

Um `secure: false` contraditório (incluindo `secure: process.env.NODE_ENV ===
'production'` em dev e testes), ou um cookie `__Host-` com outro `path`, recusa
o arranque com `AUTH_SESSION_COOKIE_INVALID` (`SessionCookieConfigError`, desde
o `@basaltkit/auth` 5): o browser descartaria esse cookie, e cada login falharia
em silêncio. Muda antes o nome conforme o ambiente —
`name: isProd ? '__Host-sid' : 'sid'` — e retira o `secure`/`path`. `__Host-` é a escolha mais forte para um
cookie de sessão: um subdomínio irmão não o consegue definir nem sombrear.

Os prefixos são reconhecidos sem distinguir maiúsculas, como nos browsers
actuais (`__host-sid` é um cookie `__Host-`). Os avisos são independentes e cada
um aparece uma vez por objecto `sessionCookie`. Um cookie sem prefixo com `sameSite: 'None'`
e sem `Secure` (o valor por omissão fora de produção) também gera um aviso,
porque os browsers descartam `SameSite=None` sem `Secure`; é emitido sem
alterações.

### Rotas de conta: `meta.account` e `meta.mfa` {#account-routes}

Todas as rotas de `authRoutes()`, de `mfaRoutes()` e as duas de `oauthRoutes()`
declaram `meta.account: true` — dizem respeito à identidade de quem chama, não
aos dados de um tenant, por isso o `tenantMembershipPlugin` do
`@basaltkit/teams` deixa passar um não-membro (entrar no subdomínio de uma
empresa antes de aceitar o convite dela). `account` é uma chave neutra: marca
também as tuas rotas de perfil/definições com ela. Declaram ainda
`meta.mfa: false` (exceto `POST /auth/mfa/disable`), o que as mantém acessíveis
com [`requireMfa`](#requiring-mfa-by-policy). `ACCOUNT_META` exporta o par.

### O `meta.auth` é verificado no arranque

Declarar `meta.auth` é um *pedido* de proteção; quem o impõe é o guard que o
`authPlugin` regista. Uma rota que pede proteção que ninguém impõe serviria
desprotegida e responderia `200` — por isso cada adaptador corre a verificação de
meta protegida ao registar as rotas e **recusa arrancar**:

```
UnguardedRouteMetaError: Refusing to boot: 1 route(s) declare security meta that
NO registered guard enforces — they would serve unprotected:
  - GET /me declares meta.auth
```

O erro carrega `code: 'HTTP_UNGUARDED_ROUTE_META'` e nomeia todos os infratores. A
correção é normalmente registar o plugin que impõe: `auth` → `authPlugin`,
`can` → `permissionsPlugin`, `teamRole` → `teamsPlugin`. Quando a proteção acontece
genuinamente numa fronteira exterior (um gateway de API que já autentica), desliga a
verificação explicitamente no adaptador:

```ts
fastifyPlugin({ routes, allowUnguardedMeta: ['auth'] }) // ou `true` para todas as chaves
```

O `meta: { auth: false }` é uma desativação explícita, não um pedido de proteção, e
nunca é assinalado. A mesma opção existe no `expressPlugin` e no `honoPlugin` — vê
[Adaptadores](/pt/guide/adapters) — e a separação guard/meta está explicada em
[Autorização](/pt/guide/authorization).

## Autenticação multifator (TOTP)

Regista `mfaRoutes()` para enroll / activate / status / disable (todas requerem
login). **TOTP** é o código de 6 dígitos de apps como o Google Authenticator.

```ts
fastifyPlugin({ routes: [...authRoutes(), ...mfaRoutes()] })
```

O fluxo enroll → activate → recovery:

```ts
const auth = app.container.get(AUTH)

// 1. Enroll: gera um secret pendente + um URI de QR para renderizar
const { secret, otpauthUri } = await auth.enrollMfa(user.id)
//    otpauthUri → renderiza como um código QR; secret → alternativa de introdução manual

// 2. Activate com um código da app autenticadora → recovery codes (mostrados UMA vez)
const { recoveryCodes } = await auth.activateMfa(user.id, '123456')
//    recoveryCodes: 10 códigos de uso único guardados como hashes SHA-256

// 3. Status / disable
await auth.mfaStatus(user.id)          // { enabled, pending }
await auth.disableMfa(user.id, '123456') // requer um código atual ou de recovery válido
```

Por HTTP o mesmo fluxo é `POST /auth/mfa/enroll` → `POST /auth/mfa/activate`
`{ code }` → `GET /auth/mfa/status` / `POST /auth/mfa/disable` `{ code }`.

Uma vez o MFA ativo, `login` requer um código — passa-o como o terceiro argumento
opcional (ou o campo `mfaCode` no `POST /auth/login`):

```ts
await auth.login(email, password)            // → MfaRequiredError (401 AUTH_MFA_REQUIRED)
await auth.login(email, password, '123456')  // → { user, tokens }
```

Uma password correta com um código em falta **conta** para o throttle de login (por
conta e por IP): o `AUTH_MFA_REQUIRED` revela que a password estava certa, por isso é
orçamentado como uma tentativa (vê [Bloqueio por força bruta](#bloqueio-por-forca-bruta));
o login bem-sucedido com o código limpa o contador da conta. Um código errado lança
`MfaInvalidCodeError` e também conta para o throttle. Tanto um código TOTP como
um código de recovery são aceites (os códigos de recovery são consumidos ao usar). A
implementação de TOTP não tem dependências e é verificada contra os vetores de teste
da RFC 6238.

O `enrollMfa` numa conta com MFA já ativo lança `MfaAlreadyEnabledError`
(`409 AUTH_MFA_ALREADY_ENABLED`) — uma nova inscrição desligaria o segundo fator sem
código; desativa-o primeiro com um código. As rotas de MFA só aceitam sessão
(`meta.apiKey: false`): uma API key nunca pode inscrever nem desativar MFA.

### Cifrar os segredos TOTP em repouso {#mfa-encryption}

Com `mfaEncryption`, os segredos TOTP são guardados como envelopes
`bka2.<keyId>.…`: AES-256-GCM com uma chave derivada por HKDF-SHA256, **ligada ao
utilizador** (um segredo copiado para a linha de outro utilizador não decifra aí). O
`keys` é um anel — a primeira chave sela os segredos novos, as outras continuam
legíveis — por isso rodar é acrescentar uma chave à frente e recifrar com calma:

```ts
authPlugin({
  users, secret: env.APP_SECRET,
  mfaEncryption: { keys: [{ id: '2026-09', key: env.MFA_KEY }, { id: '2025-01', key: env.MFA_KEY_OLD }] },
})
for (const userId of usersWithMfa) await auth.reencryptMfaSecret(userId) // 'resealed' | 'current' | 'none'
```

Um valor guardado que não seja um destes envelopes é **recusado**
(`AUTH_SECRET_UNREADABLE`): quem tem acesso de escrita à tabela não consegue trocar um
segredo cifrado por um em texto simples que conhece. As chaves têm de ter pelo menos
32 bytes; `mfaEncryptionKey: key` é um atalho para um anel de uma chave com id
`default`.

**Migrar do formato `v1:` ou de linhas em texto simples** (antes do
`@basaltkit/auth` 4.0): lê-as através de uma adesão explícita e temporária, recifra
todas as linhas e depois remove-a:

```ts
mfaEncryption: {
  keys: [{ id: '2026-09', key: env.MFA_KEY }],
  legacy: { v1Keys: [env.OLD_MFA_ENCRYPTION_KEY], plaintext: true }, // só durante a migração
}
```

O `SecretBox` (o mesmo envelope, com o teu próprio `purpose`/`subject`) é exportado
para outros segredos que guardes em repouso.

### Exigir MFA por política {#requiring-mfa-by-policy}

`requireMfa` torna o segundo fator obrigatório — para todos, ou por
utilizador / pedido com uma função de política:

```ts
authPlugin({ users, secret, requireMfa: true })
authPlugin({ users, secret, requireMfa: (user, context) => user.email.endsWith('@acme.test') })
```

Tokens e sessões registam como o utilizador entrou (`amr`): `['pwd']`, ou
`['pwd', 'mfa']` quando um código foi verificado no login (`['fed', …]` no
login social). O access token leva-o na claim `amr`, cada refresh desse login
mantém-no, e o cookie de sessão leva-o assinado com HMAC pelo `secret` (sem
alterar o esquema dos stores); o enricher expõe-no em `ctx().amr`. Um pedido
autenticado sem `mfa` no `amr` é recusado:

- `403 AUTH_MFA_ENROLLMENT_REQUIRED` — a conta ainda não tem MFA: inscreve-a
  (`/auth/mfa/enroll` + `/activate`) e entra de novo com um código;
- `403 AUTH_MFA_REQUIRED` — o MFA está ativo mas esta credencial foi obtida sem
  ele (p. ex. emitida antes da inscrição): entra de novo com um código.

As rotas com `meta.mfa: false` estão isentas (todo o `authRoutes()` — login,
`/auth/me`, logout… — e enroll / activate / status do MFA). Pedidos com API key
não estão sujeitos à política; criar uma chave exige uma sessão com MFA sob
ela. Independentemente da política, `meta: { auth: true, mfa: true }` exige
MFA numa única rota (step-up para uma ação sensível). Desligado por omissão.

As listagens seguem a mesma regra: o [`tools/list` do MCP](/pt/guide/mcp#what-tools-list-shows)
esconde as rotas com `meta.mfa: true` (e, com `requireMfa: true`, todas as rotas
autenticadas não isentas) a uma sessão sem `mfa` no `ctx().amr`. Essa
verificação só lê o `ctx()`. Uma `requireMfa` **função** nunca é chamada numa
listagem, por isso com uma política em função as rotas continuam listadas e o
guard decide na chamada.

::: tip Escrever o teu próprio `MfaStore`
Implementa os opcionais `consumeTotpStep(userId, step)` e
`consumeRecoveryCode(userId, hash)` como atualizações condicionais que devolvem se
foi *esta* chamada a consumir o código (os stores de memória, SQLite e Prisma
fazem-no). Sem eles, o `Auth` recorre a ler-depois-escrever, e dois pedidos em
paralelo com o mesmo código capturado podem passar ambos.
:::

## Passkeys (WebAuthn)

As passkeys deixam os utilizadores entrar com Face ID, Touch ID ou uma chave de
segurança física — sem password para phishing ou fugas. O Basalt conduz toda a
cerimónia (challenges, opções do browser, storage de credenciais, challenges de uso
único, o contador de deteção de clone) e delega só a criptografia a um pequeno
verifier que implementas sobre [`@simplewebauthn/server`](https://simplewebauthn.dev),
por isso a framework não carrega dependência WebAuthn.

```ts
import { webauthnPlugin, type WebAuthnVerifier } from '@basaltkit/auth'
import { verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server'

const verifier: WebAuthnVerifier = {
  async verifyRegistration(i) {
    const v = await verifyRegistrationResponse({
      response: i.response as never,
      expectedChallenge: i.expectedChallenge,
      expectedOrigin: i.expectedOrigin,
      expectedRPID: i.expectedRpId,
      requireUserVerification: i.requireUserVerification,
    })
    if (!v.verified || !v.registrationInfo) return { verified: false }
    const c = v.registrationInfo.credential
    return { verified: true, credential: {
      id: c.id, publicKey: Buffer.from(c.publicKey).toString('base64url'), counter: c.counter,
    } }
  },
  async verifyAuthentication(i) {
    const v = await verifyAuthenticationResponse({
      response: i.response as never,
      expectedChallenge: i.expectedChallenge,
      expectedOrigin: i.expectedOrigin,
      expectedRPID: i.expectedRpId,
      requireUserVerification: i.requireUserVerification,
      credential: {
        id: i.credential.id,
        publicKey: Buffer.from(i.credential.publicKey, 'base64url'),
        counter: i.credential.counter,
      },
    })
    return { verified: v.verified, newCounter: v.authenticationInfo?.newCounter ?? i.credential.counter }
  },
}

app.use(webauthnPlugin({
  config: { rpId: 'example.com', rpName: 'Example', origin: 'https://example.com' },
  verifier,
}))
```

### Os quatro passos

Resolve o serviço a partir do token `WEBAUTHN` e conduz a partir das tuas rotas. O
`sessionKey` liga um challenge à sessão atual — o id do utilizador quando autenticado,
ou um id de sessão para login sem sessão iniciada.

```ts
import { WEBAUTHN } from '@basaltkit/auth'
const passkeys = container.get(WEBAUTHN)

// 1. Registo — um utilizador autenticado adiciona uma passkey
const regOptions = await passkeys.startRegistration(sessionKey, { id: user.id, name: user.email })
// → @simplewebauthn/browser startRegistration(regOptions), depois faz POST do resultado:
await passkeys.finishRegistration(sessionKey, user.id, browserResponse, 'MacBook')

// 2. Entrar — sem username: omite o userId
await passkeys.startAuthentication(sessionKey)
const { userId } = await passkeys.finishAuthentication(sessionKey, browserResponse)
// → emite a tua sessão / JWT para userId
```

O `finishAuthentication` procura a credencial pelo id, verifica-a, confirma que o
contador de assinatura **aumentou** (um clone lança `PasskeyClonedError`; um
contador não inteiro é recusado), e guarda o novo contador. Quando
`startAuthentication(sessionKey, userId)` indica um utilizador — step-up ou
re-autenticação — só uma passkey **desse utilizador** satisfaz o desafio (a de outra
conta lança `WEBAUTHN_SUBJECT_MISMATCH`).

Usa `passkeys.list(userId)` / `passkeys.remove(userId, credentialId)` para um ecrã de
"gerir dispositivos". O `remove` só apaga uma passkey que pertença a `userId` — um id
desconhecido ou alheio lança `PASSKEY_NOT_FOUND` — por isso passa o id do utilizador
autenticado, nunca um vindo do pedido. A omissão `userVerification: 'preferred'`
deixa assinar um autenticador sem PIN/biometria (só posse): usa `'required'` quando
a passkey é o único fator.

::: warning Security
O challenge é vinculado ao utilizador que passas ao `startRegistration`; o
`finishRegistration` lança `WEBAUTHN_SUBJECT_MISMATCH` se o `userId` for diferente,
por isso uma passkey nunca pode ser vinculada à conta de outra pessoa — tira sempre o
`userId` da sessão autenticada, nunca do input do pedido. Em produção, troca os
`PasskeyStore` / `WebAuthnChallengeStore` em memória por versões duráveis
(`s.passkeys` do `auth-sqlite` / `auth-prisma`).

A deteção de clones é atómica: o novo contador de assinaturas é escrito com
`PasskeyStore.compareAndSetCounter(id, expected, next, lastUsedAt)`, uma atualização
condicional que só tem êxito se o contador guardado ainda for aquele contra o qual a
asserção foi verificada. Duas asserções concorrentes com o mesmo contador (um
autenticador clonado usado ao lado do genuíno) não podem passar ambas — a que perde
recebe `PASSKEY_CLONED`. Um store próprio tem de o implementar; um sem ele é recusado
na construção (`PASSKEY_STORE_OUTDATED`).
:::

## Login social (OAuth)

Entra com Google ou GitHub via o fluxo *authorization-code* do OAuth 2.0 — sem
SDK. O fluxo fica ligado ao browser que o iniciou: `GET /auth/oauth/:provider`
define um cookie de curta duração `HttpOnly`, `SameSite=Lax` (`__Host-basalt_oauth`
em produção) com um valor aleatório de ligação; o `state` assinado com HMAC leva o
seu hash, o verificador **PKCE** (S256) e o `nonce` OIDC derivam dele, e o callback
recusa um `state` que chegue sem o cookie correspondente. Cada `state` é de uso
único. Assim, o URL de callback de um atacante aberto no browser de uma vítima
(login CSRF) ou um authorization code injetado são rejeitados.

```ts
import {
  authPlugin, oauthPlugin, oauthRoutes, authRoutes, googleProvider, githubProvider,
} from '@basaltkit/auth'

createApp({
  plugins: [
    authPlugin({ users, secret: env.APP_SECRET }),
    oauthPlugin({
      secret: env.APP_SECRET, // assina o state
      providers: [
        googleProvider({ clientId: env.GOOGLE_ID, clientSecret: env.GOOGLE_SECRET }),
        githubProvider({ clientId: env.GITHUB_ID, clientSecret: env.GITHUB_SECRET }),
      ],
    }),
  ],
})

// regista as rotas
fastifyPlugin({ routes: [...authRoutes(), ...oauthRoutes({ callbackBaseUrl: 'https://app.example.com' })] })
```

São adicionadas duas rotas por provider:

- `GET /auth/oauth/:provider` → redireciona para o provider. Regista
  `${callbackBaseUrl}/auth/oauth/:provider/callback` como o redirect URI do provider.
- `GET /auth/oauth/:provider/callback` → verifica o state contra o cookie de
  ligação (e limpa-o), troca o code com o verificador PKCE e faz o login do
  utilizador. A resposta é JSON `{ user, accessToken, refreshToken }`;
  passa `successRedirect` para devolver o browser à tua SPA com os tokens no
  fragmento do URL.

As contas novas são criadas **sem password** (autenticam via provider até definires
uma password); um email verificado pelo provider ativa o `emailVerified`. O
`Auth.socialLogin(email, { emailVerified, identity: { provider, subject } })` é a
primitiva subjacente se ligares um provider próprio (ou chamares tu mesmo
`oauth.authorize()` / `oauth.callback({ …, binding })`).

**As contas são ligadas pelo subject do fornecedor.** O primeiro login de uma conta
do fornecedor regista uma ligação — nome do fornecedor + o seu `subject` (`sub`)
estável → conta local — no store `accountLinks` (`authPlugin({ accountLinks })`; o
`auth-sqlite` / `auth-prisma` trazem um, a omissão é em memória). A partir daí:

- decide a ligação, não o email: se o utilizador mudar o email no IdP, continua a
  chegar à mesma conta;
- um subject **diferente** do mesmo fornecedor que afirme o email dessa conta é
  recusado com `AccountLinkConflictError` (`409 AUTH_ACCOUNT_LINK_CONFLICT`) — uma
  segunda conta do IdP não pode ocupar o lugar da primeira. Para um IdP que reemite
  subjects (uma migração de diretório), adere com
  `oauthPlugin({ …, subjectConflict: 'link' })`.

Emite `auth:account_linked` quando uma ligação é registada.

::: warning Um primeiro login só liga a uma conta existente por um email verificado
Ligar uma conta do fornecedor a uma conta **existente** exige que o provider garanta o email
(`emailVerified: true`); caso contrário o `socialLogin` lança
`SocialLinkRefusedError` (`403 AUTH_SOCIAL_LINK_REFUSED`) e o utilizador tem de
entrar com a password. O driver do GitHub trata o email de recurso de `/user` como
não verificado. Quando a conta existente nunca verificou o próprio email (alguém pode
ter registado o endereço primeiro), a password, as sessões, os refresh tokens e o MFA
dessa conta são revogados antes de o dono verificado entrar
(`auth:social_account_adopted`) — juntamente com as ligações de contas que esse
registante tenha feito.

Uma conta existente com **MFA ativo** não entra só pelo provider: o `socialLogin`
lança `MfaRequiredError` a menos que passes `mfaCode`. Se o teu IdP impõe o seu
próprio segundo fator, declara-o explicitamente com `oauthPlugin({ …, mfa: 'provider' })`
(ou `socialLogin(email, { …, mfa: 'provider' })`): não se pede código e a sessão
conta como de dois fatores (`amr: ['fed', 'mfa']`), por isso os guards
`requireMfa` e as verificações de step-up aceitam-na. `mfa: 'skip'` também não
pede código, mas a sessão fica `['fed']` — não é aceite como segundo fator.
:::

### SSO empresarial (OIDC)

Qualquer IdP OpenID Connect — Okta, Azure AD / Entra ID, Auth0, Google Workspace,
Keycloak — encaixa como provider. Passa os três endpoints, ou deixa o
`discoverOidcProvider` lê-los do `.well-known/openid-configuration` do IdP:

```ts
import { oidcProvider, discoverOidcProvider, oauthPlugin } from '@basaltkit/auth'

// endpoints explícitos…
oidcProvider({ name: 'okta', authorizeUrl, tokenUrl, userInfoUrl, clientId, clientSecret })

// …ou por descoberta (await no arranque)
const okta = await discoverOidcProvider({ name: 'okta', issuer: 'https://acme.okta.com', clientId, clientSecret })
oauthPlugin({ secret: env.APP_SECRET, providers: [okta] })
```

A descoberta confirma que o `issuer` do documento é igual ao configurado e que
todos os endpoints são `https:` (`http:` simples só para um host de loopback).

**Restringe cada IdP aos seus domínios de email.** O admin do IdP de um cliente
decide que emails esse IdP afirma como verificados, e um email verificado liga-se à
conta existente que o tem — por isso, sem restrição, o IdP da Acme poderia afirmar
`ceo@globex.com` e entrar na conta do CEO da Globex. Dá a cada fornecedor
empresarial os seus `allowedEmailDomains`; um login de qualquer outro domínio falha
com `AUTH_OAUTH_EXCHANGE_FAILED` antes de se procurar a conta:

```ts
const acme = await discoverOidcProvider({ name: 'acme', issuer, clientId, clientSecret, allowedEmailDomains: ['acme.com'] })
const globex = oidcProvider({ name: 'globex', /* … */ allowedEmailDomains: ['globex.com'] })
oauthPlugin({ secret: env.APP_SECRET, providers: [googleProvider(keys), acme, globex] })
```

Com **mais do que um fornecedor**, cada entrada `oidcProvider` /
`discoverOidcProvider` tem de declarar `allowedEmailDomains` ou
`allowAnyEmailDomain: true` (só para um IdP que controlas totalmente), ou o serviço
recusa arrancar com `AUTH_OAUTH_PROVIDER_CONFIG`. O Google e o GitHub só afirmam
emails que eles próprios verificaram e não são afetados; um `OAuthProvider` próprio
adere com `enterprise: true`. O **primeiro** login de uma conta do IdP liga-a pelo
email verificado — é a allowlist que delimita que contas cada IdP pode ligar; depois
disso decide o `subject` do fornecedor (ver acima).

As respostas do fornecedor são validadas: um perfil sem `sub`/`email` em string (ou
com um email que não seja um endereço com um único `@`) faz falhar o login; um fluxo
`openid` tem de devolver um `id_token` cujos `nonce`, `aud` (o teu client id), `exp`
e — quando o fornecedor declara um `issuer` — `iss` coincidam; cada chamada ao
fornecedor tem prazo (`timeoutMs`, omissão 10 s).

Para IdPs **SAML 2.0** legados (ADFS, Shibboleth, ou um IdP configurado para SAML),
usa o pacote companheiro **`@basaltkit/auth-saml`** — SSO iniciado pelo SP construído
sobre a biblioteca de XML-DSig auditada `@node-saml/node-saml`, que encaixa no mesmo
`Auth.socialLogin`:

```ts
import { samlPlugin, samlRoutes } from '@basaltkit/auth-saml'

samlPlugin({ providers: [{ name: 'okta', entryPoint, idpCert, issuer, callbackUrl }] })
// rotas: GET /auth/saml/:provider/login · POST …/acs · GET …/metadata
```

Cada login fica **ligado ao browser que o iniciou** (proteção contra login CSRF):
o `samlRoutes` define um cookie HttpOnly `__Host-basalt_saml` no login e envia o seu
SHA-256 como `RelayState`, e o ACS recusa uma resposta cujo `RelayState` não
corresponda ao cookie enviado com ela — assim um atacante não consegue obter um
`SAMLResponse` válido para a sua própria conta e submetê-lo automaticamente a
partir do browser de uma vítima. O IdP regressa com um POST cross-site, por isso o
cookie é `SameSite=None; Secure` (`samlRoutes({ bindingCookie: { secure } })`; os
browsers tratam `http://localhost` como seguro). Rotas próprias usam
`saml.authorize(name)` → `{ url, binding }` e `saml.consume(name, body, { binding })`;
`bindToBrowser: false` desliga a proteção, e o SSO iniciado pelo IdP (abaixo) não
pode ser ligado. Qualquer erro lançado pelo node-saml (XML malformado, assinatura
errada, assertion cifrada…) é um `400 AUTH_SAML_RESPONSE_INVALID`, nunca um 500.

As assertions têm de ser assinadas (`wantAssertionsSigned`) **e** ligadas a um
login que esta app iniciou: o `validateInResponseTo` tem omissão `'always'`, por
isso todas as respostas têm de trazer um `InResponseTo` que corresponda a um
AuthnRequest pendente e ainda não consumido. Respostas não solicitadas (iniciadas
pelo IdP) são recusadas, a menos que optes por `validateInResponseTo: 'ifPresent'`;
nesse caso cada id de assertion consumido fica também numa `assertionReplayCache`
de uso único, para que um `SAMLResponse` capturado não possa ser reenviado antes
do seu `NotOnOrAfter`.

**Só são aceites algoritmos de assinatura fortes.** Cada `SignatureMethod` e
`DigestMethod` da resposta — o envelope e a assinatura da assertion aninhada — tem
de ser RSA/ECDSA-SHA256/384/512 sobre digests SHA-256/384/512; qualquer outro
(SHA-1 incluído) ou um DOCTYPE dá `400 AUTH_SAML_RESPONSE_INVALID`. Define
`allowSha1: true` num IdP legado que não consiga assinar com SHA-256, ou substitui
as listas por provider com `signatureAlgorithms` / `digestAlgorithms` (URIs de algoritmo).

**Cada IdP só pode afirmar os seus próprios domínios de email.** Em SaaS B2B o
administrador do IdP de cada cliente controla o que esse IdP assina, por isso dá a
cada provider uma lista `allowedEmailDomains` — uma assertion para qualquer outro
domínio é rejeitada. Com mais de um provider isto é **obrigatório** no arranque
(`AUTH_SAML_PROVIDER_CONFIG`); usa `allowAnyEmailDomain: true` apenas num IdP que
controlas totalmente. O pacote recusa também arrancar com `@node-saml/node-saml`
< 5.1.0 (CVEs de bypass de assinatura).

**Logout único (SLO).** Um provider com `logoutUrl` (o URL de SLO do IdP),
`logoutCallbackUrl` (o `…/auth/saml/:provider/slo` desta app) e `privateKey`
(para assinar as mensagens de logout desta app) ganha mais duas rotas:
- `POST /auth/saml/:provider/logout` termina aqui todas as sessões da conta autenticada e manda o browser ao IdP com um LogoutRequest assinado. Uma SPA chama-a com `fetch`, que não segue um 302 para outra origem: com `Accept: application/json` (e sem `text/html`) responde `200 { url }`, e a página navega para lá.
- `GET|POST /auth/saml/:provider/slo` recebe as mensagens do IdP:
  - um **LogoutRequest** (alguém saiu no IdP ou noutra app) termina todas as sessões e refresh tokens da conta que nomeia, e devolve o browser com o LogoutResponse;
  - o **LogoutResponse** do IdP ao nosso pedido vai para `samlRoutes({ logoutRedirect })`, ou responde 204.

Todas as mensagens de logout têm de vir assinadas. No binding Redirect, o
node-saml sozinho aceita uma mensagem sem assinatura; este pacote recusa-a. A
verificação `allowedEmailDomains` aplica-se como no login.

```ts
samlPlugin({
  providers: [
    { name: 'acme', /* … */ allowedEmailDomains: ['acme.com'] },
    { name: 'globex', /* … */ allowedEmailDomains: ['globex.com', 'globex.co.uk'] },
  ],
})
```

| Opção | Tipo | Omissão | Propósito |
| --- | --- | --- | --- |
| `providers` | `SamlProvider[]` | — (obrigatória) | IdPs: `name`, `entryPoint`, `idpCert`, `issuer`, `callbackUrl`, `emailAttribute` opcional (passa a ser a única fonte — sem fallback), `allowedEmailDomains` (obrigatório com vários IdPs), `allowAnyEmailDomain`, `wantAuthnResponseSigned` (omissão `true`; `false` para IdPs que só assinam a assertion, p. ex. AD FS / Entra ID), `acceptedClockSkewMs` (omissão 0, máx. 5 min), `signatureAlgorithms` / `digestAlgorithms` (URIs de algoritmo XML-DSig aceites; omissão RSA/ECDSA-SHA256/384/512, SHA-256/384/512), `allowSha1` (opt-in legado) |
| `bindToBrowser` | `boolean` | `true` | Liga cada login iniciado pelo SP ao browser que o iniciou (login CSRF) |
| `validateInResponseTo` | `'never' \| 'ifPresent' \| 'always'` | `'always'` | Proteção contra replay — liga a resposta a um AuthnRequest emitido por este SP; `'ifPresent'` ativa o SSO iniciado pelo IdP |
| `cacheProvider` | `SamlCacheProvider` | cache em processo do node-saml | Onde vivem os ids de AuthnRequest pendentes — **obrigatório em deployments com várias réplicas** |
| `assertionReplayCache` | `SamlAssertionReplayCache` | em processo | Armazenamento de uso único dos ids de assertion consumidos (`consume(key, ttlMs) → boolean`) — partilha-o entre réplicas se ativares o SSO iniciado pelo IdP |
| `createClient` | `(provider) => SamlClient` | node-saml | Fábrica do cliente subjacente (testes) |
| `host` | `string` | — | Host usado ao construir o AuthnRequest |

::: warning SAML com várias réplicas precisa de um `cacheProvider` partilhado
Os ids de pedido usam por omissão uma cache **em processo**. Com várias réplicas
sem sessões pegajosas, um login iniciado numa réplica e a regressar noutra falha
com `AUTH_SAML_RESPONSE_INVALID`. Passa um `cacheProvider` partilhado (Redis, a
tua base de dados). Optar por sair com `validateInResponseTo: 'never'` deixa só a
`assertionReplayCache` por réplica como proteção contra replay — passa uma partilhada.
:::

### SSO configurado por tenant {#sso-per-tenant}

Num SaaS B2B cada cliente traz o seu IdP: o Entra ID da Acme, o Okta da Globex.
Passa `providers` como função e ela é chamada para o tenant do pedido atual
(com `ctx()` disponível), e o resultado fica em cache durante `providersTtlMs`
(60 s por defeito):

```ts
oauthPlugin({
  secret: env.APP_SECRET,
  providers: async ({ tenantId }) => {
    const sso = tenantId ? await db.ssoSettings.findUnique({ where: { tenantId } }) : null
    return sso ? [oidcProvider({ ...sso.oidc, clientSecret: decrypt(sso.secret), allowedEmailDomains: sso.domains })] : []
  },
})

samlPlugin({
  providers: async ({ tenantId }) => (tenantId ? await samlProvidersFor(tenantId) : []),
})
```

- O `state` de cada login fica ligado ao tenant onde começou: um login iniciado
  num tenant não pode ser terminado noutro, mesmo com um provider do mesmo nome.
  Os states consumidos, os ids de pedido SAML e as asserções consumidas são
  partilhados por todas as instâncias de tenant, por isso uma instância
  reconstruída continua a recusar uma repetição.
- Depois de um tenant mudar as definições de SSO, chama
  `container.get(OAUTH_SERVICES).invalidate(tenantId)` (ou `SAML_SERVICES`). O teu
  código chega ao serviço com `await container.get(OAUTH_SERVICES).current()`; o
  `OAUTH` / `SAML_SSO` só existem para uma lista fixa.
- Guarda a descoberta, não a repitas: `discoverOidcConfig({ issuer, clientId, clientSecret })`
  devolve os endpoints e o issuer já verificados — guarda-os com as definições
  do tenant e constrói o provider com `oidcProvider(stored)`. Junta
  `issuers: [...]` para um IdP que assina com mais de um `iss` (tokens v1 e v2
  de um tenant Entra ID). Para verificar um issuer antes de o cliente criar o
  client, o `discoverOidcEndpoints({ issuer })` devolve só os endpoints e o
  issuer.
- MFA por escritório: `mfa: 'provider'` num fornecedor (`oidcProvider({ …, mfa: 'provider' })`,
  `SamlProvider.mfa`) conta o segundo fator do próprio IdP como o da sessão
  (`amr: ['fed', 'mfa']`), por cima do `mfa` do plugin; `'skip'` deixa de pedir
  o código sem isso. Vê [MFA depois de um login SSO](#sso-mfa).
- A cache é por tenant. O `providersKey: () => …` junta mais do pedido — o host,
  para um escritório servido no seu próprio domínio (ACS e entity id próprios),
  ou a versão das definições. O `invalidate(tenantId)` larga todas as variantes.
- Fixa cada IdP SAML: o `idpIssuer` (o entity id dele) recusa uma resposta
  emitida por outro, e o `audience` (por defeito o `issuer` do teu SP) o
  `AudienceRestriction` da asserção. O `samlSpMetadata({ issuer, callbackUrl })`
  escreve os metadados do SP antes de o IdP do cliente — e o certificado dele —
  existirem.
- Mantém `allowedEmailDomains` em cada IdP de cliente: por tenant ou não, é isso
  que impede o IdP de um cliente de afirmar endereços de outro cliente.

### MFA depois de um login SSO {#sso-mfa}

Um callback OAuth ou um ACS SAML não consegue pedir um código, e a resposta do
fornecedor não pode ser repetida. Quando a conta tem MFA, o login responde
`401 AUTH_MFA_REQUIRED` com `details.challenge` — um bilhete de uso único válido
por cinco minutos. Com `mfaRedirect`, o browser é enviado para lá, com o bilhete
no fragmento:

```ts
oauthRoutes({ callbackBaseUrl, successRedirect: 'https://app.example/sso/done', mfaRedirect: 'https://app.example/sso/code' })
samlRoutes({ successRedirect: 'https://app.example/sso/done', mfaRedirect: 'https://app.example/sso/code' })
```

A página lê `#mfa_challenge=…`, pede o código e envia os dois para
`POST /auth/login/mfa` (parte do `authRoutes()`): `{ challenge, code }` →
`{ user, accessToken, refreshToken }`, com sessão como o `POST /auth/login`. Um
código errado mantém o bilhete para nova tentativa (com o mesmo limite de uma
password); um certo gasta-o. Em código: `auth.completeMfaChallenge(challenge, code)`.

Um IdP que impõe o seu próprio segundo fator pode tomar o lugar disto por
fornecedor: `mfa: 'provider'` num `SamlProvider` (e no `oauthPlugin`, para todos
os seus fornecedores) não pede código e torna a sessão de dois fatores
(`amr: ['fed', 'mfa']`); `mfa: 'skip'` não pede código e deixa-a `['fed']`.

### Tenants com domínio próprio, e nenhum token num URL {#sso-domains-handoff}

Um escritório que entra pelo seu próprio domínio (`escritorio-a.ao`) precisa do
callback nesse domínio. Passa o `callbackBaseUrl` como função do host do pedido
e do tenant resolvido. A função devolve a base para este pedido, depois de
confirmar que o host é um dos domínios desse tenant, ou `undefined` para recusar
com `400 AUTH_CALLBACK_HOST_REFUSED`. As duas pernas do login resolvem-na da
mesma maneira, por isso o `redirect_uri` coincide. Regista o callback de cada
domínio no fornecedor. No SAML, o ACS é o `callbackUrl` do próprio provider, que
um `providers({ tenantId })` por tenant já pode definir por domínio.

O `successRedirect` e o `mfaRedirect` podem ser caminhos (`/sso/done`). Um
caminho fica no host para onde o login voltou, por isso uma só configuração
serve todos os domínios.

O `delivery: 'code'` tira os tokens de todos os URLs. O browser chega ao
`successRedirect` com `#login_code=…`: um código de uso único que dura 60
segundos e fica preso a esse browser por um cookie HttpOnly. A página envia-o
para `POST /auth/login/redeem` (parte do `authRoutes()`) e recebe
`{ user, accessToken, refreshToken }` e uma sessão, como no `POST /auth/login`.
Um código lido de um log ou de um Referer não serve noutro browser, e uma
segunda troca dá `400 AUTH_TOKEN_INVALID`.

```ts
const domains = await tenantDomains() // os teus dados: host → https://host, por tenant
oauthRoutes({
  callbackBaseUrl: ({ host, tenantId }) => (host && domains.of(tenantId)?.has(host) ? `https://${host}` : undefined),
  successRedirect: '/sso/done',
  mfaRedirect: '/sso/code',
  delivery: 'code',
})
samlRoutes({ successRedirect: '/sso/done', mfaRedirect: '/sso/code', delivery: 'code' })
```

### Quando um login SSO falha {#sso-errors}

O callback e o ACS são páginas onde o browser está, por isso um erro em JSON deixa a
pessoa numa página em branco. Com `errorRedirect`, uma falha sobre a qual ela pode
agir — um 4xx: state expirado ou reutilizado, asserção recusada, conta ou domínio
não permitidos, a pessoa cancelou no fornecedor — devolve o browser à app com o
código no fragmento:

```ts
oauthRoutes({ callbackBaseUrl, successRedirect: '/sso/done', errorRedirect: '/sso/erro' })
// → /sso/erro#error=AUTH_OAUTH_STATE_INVALID
samlRoutes({ successRedirect: '/sso/done', errorRedirect: '/#/sso' })
// um hash router mantém a rota: /#/sso?error=AUTH_SAML_RESPONSE_INVALID
```

Um caminho fica no host para onde o login voltou. Uma falha do servidor (um 5xx,
como o token endpoint do fornecedor a falhar) continua a responder JSON, para ficar
no log.

Quando o fornecedor devolve o browser com `?error=…` em vez de um código (RFC 6749
§4.1.2.1 — `access_denied` quando a pessoa cancela), o callback OAuth verifica o
`state` tal como para um código (assinado, este fornecedor, este tenant, preso a
este browser, dentro do prazo), gasta-o e falha com `401 AUTH_OAUTH_DENIED` e
`details.error` (o código do fornecedor, nunca o texto livre). Com `errorRedirect`
fica `#error=AUTH_OAUTH_DENIED&provider_error=access_denied`. Um callback de erro
forjado ou reutilizado é `AUTH_OAUTH_STATE_INVALID`; um callback sem código nem erro
é `400 AUTH_OAUTH_CALLBACK_INVALID`.

O `onFailure` vê cada uma dessas falhas 4xx no contexto do pedido, antes do
redireccionamento — para a registar no trilho da própria app e para lhe dar o nome
que a app usa. Uma string devolvida é o código que o browser recebe em vez do
`AUTH_*` (letras, dígitos, `_ . : -`, no máximo 64); sem retorno fica o código do
pacote. Recebe o erro (a classe diz o que falhou) e `{ request, provider, tenantId }`:

```ts
const onFailure: FederatedFailureHook = async (err, { provider, tenantId }) => {
  await trilho.registar('sso:login-recusado', { provider, tenantId, motivo: err.code })
  if (err instanceof OAuthDeniedError) return 'SSO_CANCELADO'
  if (err instanceof OAuthStateInvalidError) return 'SSO_PEDIDO_EXPIRADO'
}
oauthRoutes({ callbackBaseUrl, errorRedirect: '/#/sso', onFailure })
samlRoutes({ errorRedirect: '/#/sso', onFailure })
```

Sem `errorRedirect` o gancho corre na mesma e o erro JSON não muda. Um 5xx nunca
lhe chega. Um gancho que lança, ou que devolve algo que não é um código, fica no
log (`console.error`, com o fornecedor e o tenant) e a falha é respondida como se
não houvesse gancho, com o código do pacote: o browser vem do fornecedor, e um bug
no trilho da app não deve deixar a pessoa numa página JSON.

## Reposição de password (ponta a ponta)

O módulo nunca envia email — emite um hook que transporta um token de uso único
(válido 1 hora por padrão) para a **tua** app enviar por email. Liga o hook uma vez no
arranque, depois expõe as duas rotas:

```ts
// 1. No arranque: transforma o hook num email
app.hooks.on('auth:password_reset_requested', async ({ user, token }) => {
  await mailer.send(user.email, `https://app.example.com/reset?token=${token}`)
})
```

```bash
# 2. O utilizador pede a reposição — responde sempre 200 (sem enumeração de contas)
curl -X POST http://localhost:3000/auth/password/forgot \
  -H 'content-type: application/json' -d '{"email":"ada@example.com"}'

# 3. O utilizador segue o link enviado por email e submete a nova password
curl -X POST http://localhost:3000/auth/password/reset \
  -H 'content-type: application/json' \
  -d '{"token":"<token-from-email>","password":"a-new-strong-password"}'
```

Em código os mesmos passos são `auth.requestPasswordReset(email)` (devolve
`{ user, token }` ou `null` quando nenhuma conta corresponde) e
`auth.resetPassword(token, newPassword)`. Concluir uma reposição **termina a sessão do
utilizador em todo o lado** — todas as sessões e refresh tokens são revogados. A
verificação de email funciona de forma idêntica: hook `auth:verify_requested`, rotas
`POST /auth/verify/request` e `POST /auth/verify` (token válido 24h).

### Definir uma password como administrador {#set-password}

`auth.setPassword(userId, password)` define a password de outra conta, a partir de
uma rota de administração que a própria app protege (`meta.can`). A password tem de
cumprir a política (por omissão, pelo menos 8 caracteres; passa a mesma `policy` que
dás a `authRoutes({ password })`), senão a chamada lança `PasswordPolicyError`
(`400 AUTH_PASSWORD_POLICY`, com os motivos em `details.issues`). Tal como uma
reposição, revoga todas as sessões, refresh tokens e (com um `TokenVersionStore`)
access tokens da conta; `{ revokeSessions: false }` mantém-nos. Emite
`auth:password_set`.

```ts
route({
  method: 'POST', url: '/admin/users/:id/password',
  meta: { auth: true, can: 'users:manage' },
  body: z.object({ password: z.string() }),
  handler: async ({ params, body }) => auth().setPassword(params.id, body.password, { policy: { minLength: 12 } }),
})
```

### Actualizar os hashes de password {#rehash}

Um hasher pode dizer que um hash guardado está desactualizado:
`ScryptPasswordHasher.needsRehash(hash)` é `true` para um hash feito com outros
parâmetros scrypt ou por outro algoritmo. Quando a password de um login está certa e o
hash está desactualizado, o `Auth` volta a fazer o hash da password e guarda-o
(`users.update`), e emite `auth:password_rehashed`. Uma escrita que falhe nunca faz
falhar o login.

Os hashes de uma stack anterior verificam-se através de `legacyVerifiers`. O Basalt
não traz bcrypt; passa a função de comparação da biblioteca que já tens:

```ts
import bcrypt from 'bcryptjs'
import { authPlugin, bcryptVerifier } from '@basaltkit/auth'

authPlugin({ users, secret, legacyVerifiers: [bcryptVerifier(bcrypt.compare)] })
```

Um verificador só é consultado quando o hasher principal recusa um hash e o
verificador o reconhece (`$2a$`, `$2b$`, `$2y$` no caso do bcrypt). Cada login destes
passa a conta para o hasher principal, por isso os hashes antigos desaparecem à medida
que as pessoas entram.

## API keys

`apiKeysPlugin()` autentica chaves `mk_live_…` (via `Authorization: Bearer` ou
`x-api-key`) e impõe `meta.scopes` nas rotas. As chaves são criadas por um
utilizador autenticado através de `apiKeyRoutes()`, e guardadas apenas como um hash
SHA-256 mais um prefixo curto de exibição — o texto simples é mostrado exatamente
uma vez. Podem ter uma expiração opcional; chaves expiradas são rejeitadas pelo
servidor e omitidas das listagens (a menos que as peças). Uma chave pode ser
[rodada](#apikeys-rotation), agir como um [serviço](#apikeys-service) em vez de
um utilizador, e ser restringida a uma [allowlist de IPs](#apikeys-allowlist).

O guard do plugin impõe três fronteiras em cada pedido autenticado por chave
(`403` em cada caso, com um evento `auth:apikey_rejected` e um
`auth:apikey_refused`):

- **Ligação ao tenant.** Uma chave criada dentro de um tenant só funciona quando o
  pedido resolve esse mesmo tenant — nunca noutro escolhido via `x-tenant-id`, um
  subdomínio ou o Host, e nunca num pedido sem tenant
  (`AUTH_APIKEY_TENANT_MISMATCH`). Uma chave emitida sem tenant (chave de máquina)
  é recusada em pedidos com tenant, a menos que passes `allowTenantlessKeys: true`.
- **Os scopes são um limite máximo.** Uma chave sem `*` só alcança rotas que
  declaram `meta.scopes` que ela tem; numa rota protegida por `meta.auth`, `can`,
  `teamRole` ou `audience` sem `meta.scopes` é recusada (`AUTH_SCOPE_REQUIRED`),
  mesmo que `users` a deixe definir `ctx().user`. Uma chave `*` age como o seu dono.
  `allowNarrowKeysOnUnscopedRoutes: true` repõe o comportamento antigo, mais
  permissivo.
- **Rotas só de sessão.** Uma rota com `meta.apiKey: false` recusa qualquer chave
  (`AUTH_APIKEY_NOT_ALLOWED`). `apiKeyRoutes()` e `mfaRoutes()` declaram-no, por isso
  uma chave nunca pode criar, listar, alterar, rodar ou revogar chaves, nem alterar o MFA.
- **As listagens seguem as mesmas regras.** O plugin regista uma verificação de
  visibilidade sem efeitos secundários, por isso o
  [`tools/list` do MCP](/pt/guide/mcp#what-tools-list-shows) esconde as tools com
  `meta.scopes` que a chave não cobre e as tools com `meta.apiKey: false` a quem
  tem uma chave, e as rotas restritas por identidade sem `meta.scopes` às chaves
  estreitas — sem emitir `auth:apikey_rejected`.

```ts
import { authPlugin, apiKeysPlugin, apiKeyRoutes, authRoutes, MemoryUserSource } from '@basaltkit/auth'

const users = new MemoryUserSource()
const app = await createApp({
  plugins: [
    authPlugin({ users, secret: process.env.AUTH_SECRET! }),
    apiKeysPlugin({ users }), // passa `users` para que uma chave com userId também defina ctx().user
    fastifyPlugin({
      routes: [
        ...authRoutes(),
        ...apiKeyRoutes(), // POST/GET /apikeys, PATCH/DELETE /apikeys/:id, POST /apikeys/:id/rotate (só sessão de login)
        route({
          method: 'GET',
          url: '/reports',
          meta: { scopes: ['reports:read'] }, // precisa de uma chave com este scope (ou `*`)
          async handler() {
            const key = ctx().apiKey // { id, scopes, tenantId?, userId?, serviceId? }
            return { ok: true, keyId: key?.id }
          },
        }),
      ],
    }),
  ],
}).boot()
```

Emite uma chave em código com o serviço `ApiKeys` (o texto simples aparece só aqui):

```ts
import { API_KEYS } from '@basaltkit/auth'
const apiKeys = app.container.get(API_KEYS)
const { record, key } = await apiKeys.issue({ name: 'CI pipeline', scopes: ['reports:read'] })
// key = 'mk_live_…' → mostra uma vez, nunca guardes; record tem prefix/scopes mas não o hash
```

O `scopes` é obrigatório (desde o `@basaltkit/auth` 5.2, #581), no código e no
body do `POST /apikeys`: uma chave sem ele recebia `['*']`, todas as permissões
do dono. Escreve `scopes: ['*']` quando é para isso que a chave serve. Um array
vazio é uma escolha válida: uma chave que só chega a rotas que não pedem scope.

::: warning Aviso
Regista ambos os plugins. Um bearer com prefixo `mk_` é ignorado pelo `authPlugin` e
tratado pelo `apiKeysPlugin`. Se as chaves "não funcionam", provavelmente falta-te o
`apiKeysPlugin()`.
:::

### Chaves para clientes máquina {#apikeys-machine-clients}

Uma chave apresentada que não verifica (desconhecida, revogada, expirada, mal
formada) é ignorada por padrão: o pedido continua como anónimo e respondem os
guards da própria rota — `401 AUTH_REQUIRED` numa rota `meta.auth`, `403
AUTH_SCOPE_REQUIRED` numa rota `meta.scopes`, ou a resposta pública. Um cliente
máquina não consegue então distinguir «a minha chave morreu» de «falta-me um
scope». Ativa uma recusa clara:

```ts
apiKeysPlugin({ users, rejectInvalid: true })
// chave morta → 401 { error: { code: 'AUTH_APIKEY_INVALID', … } }
//               WWW-Authenticate: Bearer error="invalid_token"
```

A recusa acontece antes de qualquer guard, de forma idêntica em fastify, express
e hono. Um pedido sem chave nenhuma não é afetado.

O `verify()` regista `lastUsedAt`, mas no máximo uma vez por `touchEveryMs` por
chave (60 s por padrão), por isso um cliente que consulta a cada segundo custa
uma escrita no store por minuto em vez de uma por pedido. O `lastUsedAt` é exato
dentro dessa janela; `touchEveryMs: 0` escreve em cada pedido.

Cada recusa emite `auth:apikey_rejected`. Para uma chave inválida, o payload traz
o `prefix` de apresentação da chave (`mk_live_` mais seis caracteres, o que as
listagens mostram — nunca o segredo) e o `ip` do cliente, para poderes alertar
ou limitar por chamador. Como qualquer cliente anónimo o consegue disparar, este
hook **não** é registado pelos padrões do `auditPlugin`. A recusa de uma chave
que foi verificada (`ip_not_allowed`, `tenant_mismatch`, `not_allowed`, `scope`) é também emitida
como `auth:apikey_refused`, que **é** auditado por padrão — vê
[que hooks são auditados](/pt/guide/persistence#which-hooks-are-audited).

**Uma API pública, de ponta a ponta.** Os clientes máquina estão muitas vezes
atrás de um só endereço (um ERP, uma plataforma de integração), por isso um
limite por IP é o teto errado para eles. Dá aos caminhos da API o seu próprio
orçamento de borda e depois orçamenta cada chave e cada cliente nas rotas:

```ts
import { securityPlugin, type RouteRateLimits } from '@basaltkit/http'

securityPlugin({
  rateLimit: {
    limit: 300, windowMs: 60_000,                                  // o resto da app
    prefixes: [{ prefix: '/v1', limit: 3_000, windowMs: 60_000 }], // por IP, antes de procurar a chave
  },
})
apiKeysPlugin({ users, rejectInvalid: true })

const v1Budget = [
  { limit: 10, windowMs: 1_000, key: 'apiKey' },                                          // rajada, por chave
  { limit: 50_000, windowMs: 86_400_000, key: 'tenant', bucket: 'v1-daily' },             // quota, por cliente
] satisfies RouteRateLimits

route({ method: 'GET', url: '/v1/orders', meta: { scopes: ['orders:read'], rateLimit: v1Budget }, /* … */ })
```

O prefixo mantém um orçamento por IP à frente do `verify()`, por isso uma
avalanche de chaves inventadas continua limitada; `'apiKey'` só usa chaves que
verificaram; a quota diária é por tenant porque uma quota por chave se multiplica
por cada chave que um cliente cria. Vê [rate limiting](/pt/guide/security#rate-limiting)
para as regras de ordem e de cabeçalhos. O documento OpenAPI anuncia estas rotas
com um esquema `apiKeyAuth` e `x-required-scopes` — passa
`openapiPlugin({ apiKey: { header } })` se mudaste o header da chave
([esquemas de segurança OpenAPI](/pt/guide/openapi#security-schemes-sessions-and-api-keys)).

### Rodar uma chave {#apikeys-rotation}

`rotate()` substitui o segredo de uma chave e mantém o seu id, por isso o dono,
os scopes, o `serviceId` e o rasto de auditoria ficam iguais. O novo texto
simples é devolvido uma vez:

```ts
const { record, key } = await apiKeys.rotate(id)                          // o segredo antigo morre já
const next = await apiKeys.rotate(id, { graceMs: 24 * 60 * 60 * 1000 })   // o segredo antigo funciona mais um dia
```

- **`graceMs` é 0 por padrão**, por isso a resposta a uma chave divulgada é um
  simples `rotate()`. Uma janela de tolerância dá tempo a uma frota para adotar o
  novo segredo. Tem um teto de `MAX_API_KEY_ROTATION_GRACE_MS` (30 dias, o mesmo
  da [rotação de secrets dos webhooks](/pt/guide/webhooks)) e nunca dura mais do
  que o `expiresAt` da própria chave ou uma revogação.
- **No máximo dois segredos vivos.** Rodar outra vez durante uma janela de
  tolerância descarta de imediato o segredo mais antigo.
- **Compare-and-set.** Duas rotações concorrentes não podem ambas devolver uma
  chave: a que perde recebe `409 AUTH_APIKEY_CONFLICT` (relê a chave e tenta de novo).
- Uma chave revogada ou expirada não pode ser rodada de volta à vida
  (`404 AUTH_APIKEY_NOT_FOUND`): emite uma nova.

Por HTTP, `POST /apikeys/:id/rotate` com um `{ "graceMs": 3600000 }` opcional
responde `201` com a informação da chave mais a nova `key`. O evento é
`auth:apikey_rotated` (com `graceUntil` quando foi dada uma janela), que os
padrões do `auditPlugin` registam.

### API keys e idempotência {#apikeys-idempotency}

Duas consequências de como o [`idempotencyPlugin`](/pt/guide/security#mutacoes-idempotentes-—-idempotencyplugin)
delimita uma chave, a saber antes de rodar:

- **O âmbito é a credencial em bruto, não o id da chave.** Um replay é
  encontrado pelos bytes exatos dos headers de credencial (`authorization`,
  `x-api-key`, `cookie`, `x-session-id`). Um cliente que repete um `POST` depois
  de a sua chave ter sido rodada — ou que muda de transporte, de
  `x-api-key: mk_…` para `Authorization: Bearer mk_…` — apresenta bytes
  diferentes, não encontra registo, e **a operação corre outra vez**. Nunca um
  replay para o caller errado; um possível duplicado. Termina (ou abandona) as
  repetições em curso antes de passar um cliente para o novo segredo, e mantém
  cada cliente num só transporte.
- **O novo texto simples fica guardado durante a janela de idempotência.**
  Quando o cliente envia `Idempotency-Key`, o `201` de `POST /apikeys` e de
  `POST /apikeys/:id/rotate` — cujo corpo traz a `key` em texto simples — fica
  registado na store de idempotência durante o seu `ttlMs` (24 h por omissão),
  para que uma repetição da mesma sessão receba a mesma chave. No
  `MemoryIdempotencyStore` isso é memória do processo; no
  `RedisIdempotencyStore` é o Redis. Trata essa store como material secreto
  (rede privada, autenticação, nenhuma persistência de que não precises), ou faz
  com que o painel que emite chaves não envie `Idempotency-Key`. Um replay só vai
  para a mesma sessão no mesmo tenant e, desde o `@basaltkit/http` 3, só depois
  dos guards, por isso uma sessão revogada recebe `401`, não a chave.

### Expiração e chaves expiradas {#apikeys-expiry}

`update()` altera `name`, `scopes`, `expiresAt`, `allowedIps` e `meta` numa
única escrita no store, depois de validar tudo; `null` limpa um campo.
`setExpiry(id, expiresAt | null)` é o atalho para a expiração:

```ts
await apiKeys.setExpiry(id, Date.now() + 90 * 24 * 60 * 60 * 1000) // um inteiro futuro (ms)
await apiKeys.setExpiry(id, null)                                    // nunca expira
await apiKeys.update(id, { name: 'CI (prod)', scopes: ['reports:read'] })
```

**Uma chave expirada está morta**, tal como uma revogada: `rotate`, `update` e
`setExpiry` respondem todos `404 AUTH_APIKEY_NOT_FOUND`, por isso ninguém pode
renovar uma chave para além da sua política de expiração. Emite uma nova. Um
`expiresAt` no passado ou não inteiro dá `400 AUTH_APIKEY_EXPIRATION_INVALID`;
para matar uma chave já, revoga-a.

`list()` omite as chaves expiradas, a menos que as peças com
`apiKeys.list({ userId, includeExpired: true })` ou
`GET /apikeys?includeExpired=true`, para que uma UI possa mostrar "expirou
ontem". As chaves revogadas nunca são listadas. `list()` reaplica ele próprio o
filtro `tenantId` / `userId` / `serviceId`, por isso um store próprio que ignore
um deles nunca alarga o resultado. Por HTTP, `PATCH /apikeys/:id` aceita
`{ name?, scopes?, expiresAt?: number | null, allowedIps?: string[] | null, meta?: object | null }`
e emite `auth:apikey_updated` com os **nomes** dos campos alterados (nunca os valores).

### Chaves de serviço {#apikeys-service}

Uma chave age como um utilizador (`userId`) ou como um serviço não humano
(`serviceId`), nunca as duas coisas (`400 AUTH_APIKEY_INPUT_INVALID`). O
`serviceId` é um id opaco teu (1–128 caracteres imprimíveis, sem espaços) e é
imutável:

```ts
const { key } = await apiKeys.issue({
  name: 'ERP sync',
  serviceId: 'erp-sync',
  tenantId: tenant.id,
  scopes: ['invoices:read'],
})

route({
  method: 'GET',
  url: '/invoices',
  meta: { scopes: ['invoices:read'] },
  async handler() {
    ctx().apiKey?.serviceId // 'erp-sync'; ctx().user nunca é definido para uma chave de serviço
  },
})
```

Uma chave de serviço é autorizada **apenas pelos seus scopes e pela ligação ao
tenant**. Nunca define `ctx().user`, por isso as rotas protegidas por
`meta.auth` ou `meta.can` recusam-na (falham fechadas); dá às rotas de serviço um
`meta.scopes`. O seu id sobrevive à rotação, e `list({ serviceId })` encontra as
chaves de um serviço. `apiKeyRoutes()` nunca cria nem gere chaves de serviço (não
têm utilizador, por isso estão fora do âmbito de qualquer chamador): emite-as
com `ApiKeys` atrás da tua própria verificação de permissões.

Por padrão, o rasto de auditoria não regista ator para uma chave de serviço.
Para a atribuir, dá ao `auditPlugin` um
[resolver `actor`](/pt/guide/persistence#attributing-non-human-callers) que
devolve o formato de id da tua app:

```ts
auditPlugin({
  store,
  actor: (c) => c?.user?.id ?? (c?.apiKey?.serviceId ? `svc:${c.apiKey.serviceId}` : undefined),
})
```

### Allowlist de IPs e metadados {#apikeys-allowlist}

`allowedIps` restringe onde uma chave funciona: endereços IPv4/IPv6 ou redes
CIDR, no máximo 32 (`API_KEY_ALLOWED_IPS_MAX`). Ausente ou vazio significa
qualquer endereço.

```ts
await apiKeys.issue({ name: 'Escritório', scopes: ['*'], allowedIps: ['203.0.113.0/24', '2001:db8::/64'] })
await apiKeys.update(id, { allowedIps: null }) // levanta a restrição
```

- As entradas são validadas e canonicalizadas na emissão e na atualização. O
  IPv6 passa a minúsculas e `::ffff:a.b.c.d` passa a IPv4. Um CIDR que não é um
  endereço de rede (`10.0.0.5/8`, normalmente uma gralha) ou que traz um zone id
  é recusado (`400 AUTH_APIKEY_INPUT_INVALID`).
- O IP do pedido é normalizado da mesma forma (parênteses retos e `%zone`
  removidos, IPv4-mapped para IPv4), por isso o `::ffff:127.0.0.1` do Express e o
  `127.0.0.1` do Fastify correspondem ambos a `127.0.0.0/8`.
- Uma chave genuína usada a partir de um endereço fora da lista é **sempre**
  recusada com `403 AUTH_APIKEY_IP_NOT_ALLOWED`, diga o `rejectInvalid` o que
  disser, e emite `auth:apikey_rejected` e `auth:apikey_refused` com
  `reason: 'ip_not_allowed'`. Nada é
  definido em `ctx()` e o `lastUsedAt` não é tocado.
- **Falha fechada:** uma chave com allowlist é recusada num pedido sem IP
  resolúvel. A allowlist vê o IP que o teu adapter resolveu. Atrás de um proxy,
  configura o [proxy de confiança](/pt/guide/adapters#trust-proxy) (o
  `trustProxy` dos adaptadores, `'loopback'` por omissão; o `getClientIp` do Hono
  num runtime edge), ou todos os pedidos parecem vir do proxy. Num runtime Hono que não expõe o endereço do socket e não tem
  `getClientIp` (alguns runtimes edge), as chaves com allowlist são recusadas,
  embora funcionem em Node.

`meta` são metadados planos da app, como quem pediu a chave, um ticket ou o nome
de uma conta de serviço. Tem no máximo 20 entradas (`API_KEY_META_LIMITS`), com
chaves de `A-Z a-z 0-9 _ . -` até 40 caracteres (nunca `__proto__`,
`constructor` ou `prototype`) e valores string até 500 caracteres. É devolvido
nas listagens, e nunca é usado para autorização nem copiado para hooks.

### Escrever o teu próprio `ApiKeyStore` {#apikeys-custom-store}

O store em memória, o `auth-sqlite` e o `auth-prisma` implementam tudo o que
está acima. Um `ApiKeyStore` próprio continua a funcionar sem alterações; as
chamadas de ciclo de vida (`rotate`, `update`, `setExpiry`, e as rotas `PATCH` e
de rotação) respondem então `501 AUTH_APIKEY_STORE_UNSUPPORTED`. Para as
suportar, implementa o `update(id, patch, { ifHash? })` opcional:

- aplica o patch de forma atómica, e só a um registo **não revogado** (`null`
  limpa um campo; ignora os campos de identidade);
- quando é dado `ifHash`, aplica-o só se o `hash` atual do registo ainda for
  igual;
- devolve o registo atualizado, ou `null` quando nada correspondeu.

Implementar `update` compromete também o store com a tolerância de rotação: o
`findByHash` tem de devolver também o registo cujo `previousHash` corresponde. O
`ApiKeys` volta a verificar ele próprio a janela de tolerância, a revogação, a
expiração e os filtros da listagem, por isso nunca confia isso ao store.

## Bloqueio por força bruta

Ativo por padrão: 5 tentativas falhadas por email em 15 minutos → `AccountLockedError`
(429 `AUTH_LOCKED`); um login bem-sucedido limpa o contador. Cada tentativa é
*reservada* antes de a password (ou o código MFA) ser verificada, por isso uma rajada
de pedidos em paralelo não consegue fazer mais tentativas do que o orçamento. O
throttle guarda digests SHA-256 dos identificadores, nunca o email em bruto, e no
máximo `maxEntries` (100 000) deles.

**Por tenant.** Quando o pedido tem um tenant (`ctx().tenant`), a chave da conta é o
tenant mais o email. Com um schema ou uma base de dados por tenant, o mesmo endereço é
uma conta diferente em cada tenant, por isso as falhas contra `bob@x.test` num tenant
nunca bloqueiam `bob@x.test` noutro. O plano central, sem tenant, mantém só o email. O
orçamento por IP continua global.

**O `AUTH_MFA_REQUIRED` também conta.** Numa conta com MFA essa resposta só
aparece com a password *certa*, por isso é um oráculo de password — o mesmo que
qualquer login MFA em dois passos tem. Por isso gasta os orçamentos por conta e
por IP exatamente como uma password errada, e não pode ser usado para adivinhar
sem limite. O fluxo legítimo não é afetado: entrar com o código limpa o contador
da conta; a vaga de IP do primeiro passo simplesmente expira com a janela.

Ajusta-o ou desativa-o:

```ts
import { authPlugin, LoginThrottle } from '@basaltkit/auth'

authPlugin({
  users,
  secret: process.env.AUTH_SECRET!,
  loginThrottle: new LoginThrottle({ maxAttempts: 3, windowMs: 10 * 60_000 }),
  // loginThrottle: false // desativa-o — não recomendado (usa em testes)
})
```

### Consultar e limpar um bloqueio {#unlock-login}

Uma consola de suporte ou de plataforma consulta e limpa bloqueios através do
`auth`, nunca montando ela própria a chave do throttle:

```ts
const lock = await auth.loginLockout('bob@x.test')
// { locked: true, attempts: 5, retryAfterMs: 412_000 }
await auth.unlockLogin('bob@x.test') // emite auth:login_unlocked
```

- **App sem tenancy:** chama-os como acima. A chave é o email; não há mais nada
  a passar.
- **Com tenancy:** dentro do pedido de um tenant atuam sobre a conta desse
  tenant, como o login. Uma consola no plano central indica o tenant —
  `{ tenantId: 'acme' }` — ou passa `{ tenantId: null }` para uma conta central.

O `loginThrottleKey(email, { tenantId? })` devolve a mesma chave, para código
que usa um `LoginThrottle` diretamente. Desde a 5.14 (BK-004) a chave inclui o
tenant, por isso `throttle.reset(email)` ou `throttle.assertAllowed(email)` com
o email simples não apanham o bloqueio de um tenant; usa estes métodos.

### Entre réplicas: um `ThrottleStore` partilhado {#across-replicas-a-shared-throttlestore}

Por omissão os contadores vivem em memória, por processo, por isso N réplicas
concedem N orçamentos e um bloqueio numa não é visto pelas outras. Passa um
`throttleStore` partilhado — `RedisThrottleStore` aceita qualquer cliente
compatível com ioredis (só `eval` e `del`; sem dependência de Redis) e conta
cada tentativa num script atómico, por isso uma rajada espalhada por todas as
réplicas continua a correr no máximo `maxAttempts` verificações:

```ts
import Redis from 'ioredis'
import { authPlugin, RedisThrottleStore } from '@basaltkit/auth'

authPlugin({ users, secret, throttleStore: new RedisThrottleStore(new Redis(process.env.REDIS_URL!)) })
```

Serve os throttles de login (e de código MFA), por IP e de pedidos de email,
cada um no seu namespace (`basalt:throttle:login:…`, `login-ip`,
`email-request`); as chaves são digests SHA-256. Um throttle passado
explicitamente leva o seu próprio `new LoginThrottle({ store })`. Implementa
`ThrottleStore` (`hit` / `peek` / `release` / `reset`, com `hit` atómico) para
outro backend.

## Referência de opções

`authPlugin(options)` — todas as opções do serviço `Auth` exceto `hooks`, que o
plugin fornece:

| Opção | Tipo | Predefinição | Propósito |
| --- | --- | --- | --- |
| `users` | `UserSource` | — (obrigatório) | Onde vivem as contas. `MemoryUserSource` em dev; `auth-sqlite`/`auth-prisma`, ou os teus quatro métodos sobre as tuas tabelas. O quinto, opcional, `findByIds`, acrescenta pesquisas de contactos em lote |
| `secret` | `string` | — (obrigatório) | Chave de assinatura HS256 dos access tokens. Rejeitada vazia, e rejeitada abaixo de 32 caracteres salvo com `NODE_ENV` explicitamente `development`/`test` — não definido conta como produção (`AUTH_WEAK_SECRET`) |
| `hasher` | `PasswordHasher` | `new ScryptPasswordHasher()` | Hashing de passwords. Troca por uma implementação argon2id sem mexer nos pontos de chamada. Um login refaz o hash de uma password cujo hash o `needsRehash()` diz estar desactualizado ([detalhes](#rehash)) |
| `legacyVerifiers` | `PasswordVerifier[]` | `[]` | Verifica hashes de um esquema anterior (`bcryptVerifier(bcrypt.compare)`); um login destes passa a conta para o `hasher` ([detalhes](#rehash)) |
| `sessions` | `SessionStore` | em memória | Sessões por cookie/`x-session-id` — troca para durabilidade |
| `refreshTokens` | `RefreshTokenStore` | em memória | Famílias de refresh tokens; em memória significa que cada redeploy expulsa toda a gente |
| `tokens` | `AuthTokenStore` | em memória | Tokens de verificação de email e de reposição de password |
| `mfa` | `MfaStore` | em memória | Estado de inscrição TOTP e códigos de recuperação |
| `accessTtl` | `DurationInput` | `'15m'` | Duração do access token. Curta por desenho — é o refresh token que sustenta a sessão |
| `refreshTtl` | `DurationInput` | `'30d'` | Duração do refresh token — na prática, "quanto tempo até o utilizador ter de entrar outra vez" |
| `sessionProfiles` | `Record<string, { accessTtl?, refreshTtl? }>` | — | Durações com nome que um login por password pode escolher (`login(..., { profile })`, `authRoutes({ sessionProfile })`); mantêm-se nos refreshes. Ver [Perfis de sessão](#session-profiles) |
| `sessionTtl` | `DurationInput` | `'30d'` | Duração da sessão do lado do servidor (absoluta) |
| `sessionIdleTtl` | `DurationInput` | — (sem timeout de inatividade) | Recusa e apaga uma sessão sem uso durante mais tempo; requer um store com `touch` ([detalhes](#session-hardening)) |
| `sessionCookie` | `SessionCookieOptions` | `basalt_session`, `HttpOnly`, `SameSite=Lax`, `Path=/` | Atributos do cookie de sessão; `Secure` activo por omissão salvo com `NODE_ENV` explicitamente `development`/`test`. Um nome `__Host-`/`__Secure-` implica `Secure` (e `Path=/` para `__Host-`); um `secure: false` ou um path `__Host-` contraditório recusa o arranque (`AUTH_SESSION_COOKIE_INVALID`) |
| `verificationTtl` | `DurationInput` | `'24h'` | Duração do link de verificação de email |
| `resetTtl` | `DurationInput` | `'1h'` | Duração do link de reposição de password; mantém-na curta |
| `loginThrottle` | `LoginThrottle \| false` | `new LoginThrottle()` (5 por 15m, por email, por tenant) | Bloqueio por força bruta por conta (o email, no âmbito do tenant do pedido). `false` desativa-o — só em testes |
| `emailRequestThrottle` | `LoginThrottle \| false` | 3 por 15m, por conta e finalidade | Limita emails de reposição/verificação; acima do orçamento o pedido é ignorado em silêncio e o link em vigor continua válido |
| `throttleStore` | `ThrottleStore` | em memória, por processo | Onde os throttles **por omissão** guardam os contadores — `RedisThrottleStore` para um só orçamento entre réplicas. Ver [Entre réplicas](#across-replicas-a-shared-throttlestore) |
| `requireMfa` (plugin) | `boolean \| (user, context) => boolean \| Promise<boolean>` | — (desligado) | Exige uma entrada com MFA em todas as rotas autenticadas exceto as `meta.mfa: false` — ver [Exigir MFA por política](#requiring-mfa-by-policy) |
| `csrf` (plugin) | `{ trustedOrigins?: string[] } \| false` | ligado | Verificação CSRF da sessão por cookie em métodos não seguros — ver [Sessões por cookie e CSRF](#cookie-sessions-and-csrf) |
| `verifyClaims` (plugin) | `(claims, context) => boolean \| Promise<boolean>` | — (nenhuma) | Verifica as claims de um bearer token antes da procura do utilizador; `false` → `401 AUTH_TOKEN_CLAIMS_REJECTED`. `tenantBoundTokens()` fornece-a com `tokenClaims` — ver [Ligar os tokens ao tenant](#tenant-bound-tokens) |
| `ipLoginThrottle` | `LoginThrottle \| false` | `new LoginThrottle({ maxAttempts: 50, windowMs: 900_000 })` | Orçamento por IP que apanha *password spraying* (uma tentativa em muitas contas), que um contador por email não vê. Só se aplica quando quem chama passa o ip do cliente — o `authRoutes()` passa |
| `enumerationSafeRegister` | `boolean` | `true` | Impede que o `POST /auth/register` revele que um email já tem conta. `false` repõe o `409 AUTH_EMAIL_TAKEN` |
| `registerPolicy` | `({ email, tenantId? }) => boolean \| Promise<boolean>` | — (aberto) | Quem pode criar uma conta **nova** pelo `POST /auth/register` e por um primeiro login social / SSO. Ver [Política de registo](#registration-policy) |
| `register` (`authRoutes`) | `'open' \| 'closed' \| RegisterPolicy` | a `registerPolicy` acima | Sobreposição por rota para o `POST /auth/register` |
| `tokenVersions` | `TokenVersionStore` | — (desligado) | **Revogação** opcional de access tokens: os tokens levam uma claim `tv` que o `resetPassword`/`revokeAllTokens` incrementa, matando os tokens em circulação antes do TTL. Custa uma leitura ao store por pedido autenticado |
| `accountLinks` | `AccountLinkStore` | em memória | Ligações de contas OAuth/OIDC (fornecedor + subject → conta) — durável em produção, ou as ligações perdem-se ao reiniciar |
| `mfaEncryption` | `{ keys: SecretBoxKey[]; legacy?: { v1Keys?, plaintext? } }` | — (texto simples) | Cifra os segredos TOTP em repouso (AES-256-GCM, chaves HKDF com id, ligadas ao utilizador); valores que não sejam envelopes são recusados salvo adesão em `legacy`. Ver [Cifrar os segredos TOTP em repouso](#mfa-encryption) |
| `mfaEncryptionKey` | `string \| Buffer` | — (texto simples) | Atalho para `mfaEncryption: { keys: [{ id: 'default', key }] }` (≥ 32 bytes). Não lê os envelopes `v1:` antigos — migra com `mfaEncryption.legacy` |
| `mfaIssuer` | `string` | `'Basalt'` | Nome do emissor mostrado na app autenticadora |
| `tokenClaims` | `(user, { reason, amr?, request? }) => Record<string, unknown> \| Promise<…>` | — (nenhuma) | Claims extra em todos os access tokens (login, MFA, social, cada refresh — derivadas de novo). Nomes reservados → `AUTH_TOKEN_CLAIM_RESERVED`. Ver [Claims personalizadas no token](#token-claims) |

`new LoginThrottle(options)`:

| Opção | Tipo | Predefinição | Propósito |
| --- | --- | --- | --- |
| `maxAttempts` | `number` | `5` | Tentativas falhadas permitidas dentro da janela |
| `windowMs` | `number` | `900_000` (15m) | Janela fixa aberta pela primeira tentativa; um login bem-sucedido limpa o contador |
| `store` | `ThrottleStore` | um `MemoryThrottleStore` próprio | Onde vivem os contadores — `RedisThrottleStore` para os partilhar entre réplicas |
| `namespace` | `string` | — | Prefixo de chave que separa throttles que partilham um store |
| `maxEntries` | `number` | `100_000` | Limite de identificadores seguidos (store em memória); as entradas expiradas são limpas e depois as mais antigas não bloqueadas despejadas — um identificador bloqueado é mantido (só é despejado quando todas as entradas estão bloqueadas) |
| `clock` | `() => number` | `Date.now` | Relógio injetável do store em memória (testes) |

Com um store síncrono (o por omissão) todos os métodos de `LoginThrottle`
continuam síncronos; com um assíncrono devolvem promises — o `Auth` espera por
ambos.

`apiKeysPlugin(options)`:

| Opção | Tipo | Predefinição | Propósito |
| --- | --- | --- | --- |
| `store` | `ApiKeyStore` | em memória | Onde vivem os hashes das chaves — durável em produção, ou as chaves morrem no redeploy |
| `header` | `string` | `'x-api-key'` | Header alternativo ao `Authorization: Bearer mk_…`. Duas chaves **diferentes** (uma em cada) → `400 AUTH_APIKEY_AMBIGUOUS`, nunca uma a ganhar em silêncio |
| `users` | `UserSource` | — | Quando definido, uma chave com `userId` também preenche `ctx().user`, para que as rotas protegidas por scopes leiam o utilizador que age. Uma chave de serviço (`serviceId`) nunca o faz |
| `allowTenantlessKeys` | `boolean` | `false` | Deixa chaves emitidas sem tenant agir em pedidos com tenant (só chaves de plataforma de confiança) |
| `allowNarrowKeysOnUnscopedRoutes` | `boolean` | `false` | Deixa uma chave sem `*` alcançar rotas `meta.auth`/`can`/`teamRole`/`audience` que não declaram `meta.scopes` |
| `rejectInvalid` | `boolean` | `false` | Uma chave apresentada que não verifica → `401 AUTH_APIKEY_INVALID` + `WWW-Authenticate: Bearer error="invalid_token"`, em vez de continuar como anónimo |
| `touchEveryMs` | `number` | `60_000` | Intervalo mínimo entre duas escritas de `lastUsedAt` para uma chave; `0` escreve em cada pedido |
| `now` | `() => number` | `Date.now` | Relógio injetável (testes) |

`webauthnPlugin(options)` e a sua `config`:

| Opção | Tipo | Predefinição | Propósito |
| --- | --- | --- | --- |
| `verifier` | `WebAuthnVerifier` | — (obrigatório) | A fronteira criptográfica que implementas sobre o `@simplewebauthn/server`, para que a framework não carregue nenhuma dependência WebAuthn |
| `credentials` | `PasskeyStore` | `new MemoryPasskeyStore()` | Passkeys registadas — troca por um store durável (`s.passkeys`). Tem de implementar `compareAndSetCounter` |
| `challenges` | `WebAuthnChallengeStore` | `new MemoryWebAuthnChallengeStore()` | Desafios de cerimónia de uso único |
| `config.rpId` | `string` | — (obrigatório) | Relying Party ID — o teu domínio registável, p. ex. `'example.com'` |
| `config.rpName` | `string` | — (obrigatório) | Nome legível mostrado no diálogo do sistema operativo |
| `config.origin` | `string \| string[]` | — (obrigatório) | Origem(ns) esperada(s), p. ex. `'https://example.com'` |
| `config.challengeTtlMs` | `number` | `300_000` (5m) | Quanto tempo um desafio se mantém utilizável |
| `config.userVerification` | `'required' \| 'preferred' \| 'discouraged'` | `'preferred'` | Se o autenticador tem de verificar o utilizador (PIN/biometria) — `'required'` para login sem password |
| `config.timeoutMs` | `number` | `60_000` | Tempo limite da cerimónia anunciado ao browser |
| `config.pubKeyCredParams` | `PublicKeyParam[]` | ES256 + RS256 | Sobrepõe os algoritmos de assinatura aceites |

`oauthPlugin(options)` e `oauthRoutes(options)`:

| Opção | Tipo | Predefinição | Propósito |
| --- | --- | --- | --- |
| `providers` | `OAuthProvider[]` | — (obrigatório) | `googleProvider()`, `githubProvider()`, `oidcProvider()` / `discoverOidcProvider()` — uma entrada por IdP |
| `secret` | `string` | — (obrigatório) | Chave HMAC que assina o `state` de CSRF; tipicamente o mesmo `APP_SECRET` |
| `stateTtlMs` | `number` | `600_000` (10m) | Quanto tempo um `state` assinado se mantém válido — a janela para concluir o redirecionamento |
| `fetch` | `typeof fetch` | `fetch` global | Cliente HTTP injetado (testes) |
| `now` | `() => number` | `Date.now` | Relógio injetável (testes) |
| `mfa` | `'required' \| 'skip' \| 'provider'` | `'required'` | Uma conta existente com MFA ativo é recusada (`AUTH_MFA_REQUIRED`); `'provider'` conta o segundo fator do IdP como o da sessão (`amr: ['fed', 'mfa']`), `'skip'` não pede código sem isso — ambos só para um IdP que impõe o seu próprio MFA |
| `timeoutMs` | `number` | `10_000` | Prazo de cada pedido a um fornecedor (token endpoint, userinfo) |
| `subjectConflict` | `'refuse' \| 'link'` | `'refuse'` | Um subject diferente de um fornecedor que afirme o email de uma conta já ligada a esse fornecedor: recusado (`AUTH_ACCOUNT_LINK_CONFLICT`), ou também ligado (`'link'`, só para um IdP que reemite subjects) |
| `callbackBaseUrl` (rotas) | `string \| ({ host, tenantId }) => string \| undefined` | — (obrigatório) | URL base pública da tua app; o redirect URI é `${callbackBaseUrl}/auth/oauth/:provider/callback` e tem de ser registado em cada fornecedor. Uma função serve tenants com domínio próprio ([detalhes](#sso-domains-handoff)) |
| `successRedirect` (rotas) | `string` | — (resposta JSON) | Devolve o browser para aqui (um URL, ou um caminho no host do callback) em vez de responder JSON — o fluxo para SPA |
| `delivery` (rotas) | `'fragment' \| 'code'` | `'fragment'` | `'fragment'`: `#access_token=…&refresh_token=…`. `'code'`: um `#login_code=…` de uso único, preso ao browser, trocado em `POST /auth/login/redeem` |
| `errorRedirect` (rotas) | `string` | — (erro JSON) | Manda o browser para aqui numa falha 4xx, com `#error=<código>` (e `provider_error` numa recusa) — [detalhes](#sso-errors) |
| `onFailure` (rotas) | `(err, { request, provider, tenantId }) => string \| void` | — | Vê cada falha 4xx no contexto do pedido; uma string devolvida é o código que o `errorRedirect` envia — [detalhes](#sso-errors) |
| `bindingCookie` (rotas) | `{ secure?, maxAgeSeconds? }` | secure salvo com `NODE_ENV` `development`/`test`, 15 min | O cookie HttpOnly que liga o fluxo ao browser (`__Host-basalt_oauth` quando secure) |
| `rateLimit` (rotas) | `{ limit, windowMs } \| false` | 10 / min por ip e rota | `meta.rateLimit` nas duas rotas (aplicado pelo `securityPlugin` do http) |

Regista o `oauthPlugin` **depois** do `authPlugin`: o serviço resolve o `AUTH` para
autenticar os utilizadores.

## Modos de falha & resolução de problemas

| Erro | Código | HTTP | Quando |
| --- | --- | --- | --- |
| `InvalidCredentialsError` | `AUTH_INVALID_CREDENTIALS` | 401 | Email desconhecido ou password errada — deliberadamente indistinguíveis, e com custo igual |
| `EmailTakenError` | `AUTH_EMAIL_TAKEN` | 409 | `auth.register()` sobre um email existente (a *rota* mantém-se à prova de enumeração, salvo `enumerationSafeRegister: false`) |
| `AuthRequiredError` | `AUTH_REQUIRED` | 401 | Uma rota com `meta.auth` (ou uma rota de MFA) correu sem `ctx().user` |
| `TokenInvalidError` / `TokenExpiredError` | `AUTH_TOKEN_INVALID` / `AUTH_TOKEN_EXPIRED` | 401 | O **access token** apresentado está malformado/mal assinado, ou passou o TTL |
| `AuthTokenInvalidError` | `AUTH_TOKEN_INVALID` | 400 | Um token de **link** de verificação ou reposição é desconhecido, já usado ou expirado |
| `PasswordPolicyError` | `AUTH_PASSWORD_POLICY` | 400 | O `auth.setPassword()` recebeu uma password que a política recusa; os motivos estão em `details.issues` |
| `AuthAccountNotFoundError` | `AUTH_ACCOUNT_NOT_FOUND` | 404 | O `auth.setPassword()` recebeu uma conta que não existe (não `AUTH_TOKEN_INVALID`, para não terminar a sessão do administrador) |
| `UnknownSessionProfileError` | `AUTH_UNKNOWN_SESSION_PROFILE` | 400 | Um login pediu um perfil de sessão que o `sessionProfiles` não configura |
| `RefreshInvalidError` | `AUTH_REFRESH_INVALID` | 401 | Refresh token desconhecido, revogado ou expirado |
| `RefreshReusedError` | `AUTH_REFRESH_REUSED` | 401 | Um refresh token já **consumido** voltou — indicador de roubo; a família inteira é revogada |
| `MfaRequiredError` | `AUTH_MFA_REQUIRED` | 401 | Password correta, MFA ativo, sem `mfaCode`. Conta nos orçamentos de login e por IP como uma falha (revela que a password estava certa) |
| `MfaStepUpRequiredError` | `AUTH_MFA_REQUIRED` | 403 | `requireMfa` / `meta.mfa: true`: o MFA está ativo, mas este token ou sessão foi obtido sem código — entra de novo com um |
| `MfaEnrollmentRequiredError` | `AUTH_MFA_ENROLLMENT_REQUIRED` | 403 | `requireMfa` / `meta.mfa: true`: a conta não tem MFA — inscreve-a e entra de novo com um código |
| `MfaInvalidCodeError` | `AUTH_MFA_INVALID` | 401 | Código TOTP ou de recuperação errado — este **conta** para o throttle |
| `MfaNotEnrolledError` | `AUTH_MFA_NOT_ENROLLED` | 400 | Ativar/desativar MFA sem nenhuma inscrição em curso |
| `MfaAlreadyEnabledError` | `AUTH_MFA_ALREADY_ENABLED` | 409 | `enrollMfa` numa conta com MFA ativo — desativa-o primeiro com um código |
| `CsrfRejectedError` | `AUTH_CSRF_REJECTED` | 403 | Uma rota `meta.auth` recebeu um pedido cross-site, só com cookie, que altera estado |
| `TokenClaimsRejectedError` | `AUTH_TOKEN_CLAIMS_REJECTED` | 401 | `verifyClaims` recusou um access token válido — com `tenantBoundTokens()`, um token emitido noutro tenant, no outro plano, ou antes da ligação |
| `ReservedTokenClaimError` | `AUTH_TOKEN_CLAIM_RESERVED` | 500 | `tokenClaims` devolveu `sub`, `tv`, `amr`, `iat`, `exp`, `nbf`, `iss`, `aud` ou `jti` |
| `AccountLockedError` | `AUTH_LOCKED` | 429 | O orçamento de logins falhados por email ou por IP esgotou-se; traz `retryAfterMs` |
| `UserUpdateUnsupportedError` | `AUTH_UPDATE_UNSUPPORTED` | 500 | O teu `UserSource` não tem `update()` — obrigatório para verificação e reposição, e para o `register(…, { emailVerified: true })` (recusado antes de escrever o que quer que seja) |
| `RegistrationClosedError` | `AUTH_REGISTRATION_CLOSED` | 404 | `authRoutes({ register: 'closed' })`, ou uma `registerPolicy` recusou o primeiro login social / SSO de um endereço |
| `WeakJwtSecretError` | `AUTH_WEAK_SECRET` | arranque | `secret` em falta, ou com menos de 32 caracteres fora de um `NODE_ENV=development`/`test` explícito |
| `ScopeRequiredError` | `AUTH_SCOPE_REQUIRED` | 403 | Uma rota com `meta.scopes` foi chamada sem uma API key que tenha esse scope (ou `*`), ou uma chave sem `*` chamou uma rota protegida por identidade que não declara `meta.scopes` |
| `ApiKeyTenantMismatchError` | `AUTH_APIKEY_TENANT_MISMATCH` | 403 | Uma chave usada fora do tenant em que foi emitida (ou uma chave sem tenant num pedido com tenant) |
| `ApiKeyNotAllowedError` | `AUTH_APIKEY_NOT_ALLOWED` | 403 | Uma chave usada numa rota só de sessão (`meta.apiKey: false`: gestão de chaves, MFA) |
| `ApiKeyAmbiguousError` | `AUTH_APIKEY_AMBIGUOUS` | 400 | Duas chaves diferentes no mesmo pedido (`Authorization: Bearer mk_…` e o header da chave) |
| `ApiKeyNotFoundError` | `AUTH_APIKEY_NOT_FOUND` | 404 | `PATCH`, `DELETE` ou `POST …/rotate` em `/apikeys/:id` para uma chave fora do âmbito tenant/utilizador de quem chama — um 404, nunca um 403, para que os ids das chaves não possam ser sondados. Também `rotate` / `update` / `setExpiry` numa chave desconhecida, revogada ou expirada |
| `ApiKeyExpirationError` | `AUTH_APIKEY_EXPIRATION_INVALID` | 400 | `expiresAt` no passado ou não inteiro (ms), na emissão ou na atualização |
| `ApiKeyInputError` | `AUTH_APIKEY_INPUT_INVALID` | 400 | Uma entrada de `allowedIps` inválida, `meta` acima dos limites, `userId` junto com `serviceId`, um `serviceId` mal formado, ou `graceMs` fora de 0–30 dias |
| `ApiKeyConflictError` | `AUTH_APIKEY_CONFLICT` | 409 | Uma rotação ou revogação concorrente alterou a chave primeiro — relê e tenta de novo |
| `ApiKeyStoreUnsupportedError` | `AUTH_APIKEY_STORE_UNSUPPORTED` | 501 | Rodar, atualizar ou definir a expiração com um `ApiKeyStore` próprio sem `update` — vê [o teu próprio store](#apikeys-custom-store) |
| `ApiKeyIpNotAllowedError` | `AUTH_APIKEY_IP_NOT_ALLOWED` | 403 | Uma chave válida usada a partir de um endereço fora da sua `allowedIps`, ou sem IP de cliente resolúvel |
| `ApiKeySchemaOutdatedError` | `AUTH_API_KEY_SCHEMA_OUTDATED` | 500 | `@basaltkit/auth-prisma`: a `auth_api_keys` da base de dados não tem uma coluna (`expiresAt`, acrescentada no 1.5.0, ou as colunas de ciclo de vida do 3.0.0) — migra-a, em todos os schemas de tenant com schema-per-tenant |
| `WebAuthnChallengeError` | `WEBAUTHN_CHALLENGE_INVALID` | 400 | O desafio da passkey expirou ou já foi usado (são de uso único) |
| `WebAuthnVerificationError` | `WEBAUTHN_VERIFICATION_FAILED` | 400 | O verifier rejeitou a resposta do browser |
| `WebAuthnSubjectMismatchError` | `WEBAUTHN_SUBJECT_MISMATCH` | 403 | O `finishRegistration` recebeu um `userId` diferente daquele para quem o desafio foi emitido, ou uma autenticação iniciada para um utilizador recebeu a passkey de outro |
| `PasskeyNotFoundError` | `PASSKEY_NOT_FOUND` | 404 | Nenhuma credencial guardada corresponde ao id apresentado, ou `remove(userId, id)` indicou uma passkey que não pertence a `userId` |
| `PasskeyClonedError` | `PASSKEY_CLONED` | 401 | O contador de assinaturas não aumentou, ou uma asserção concorrente mudou-o primeiro — o autenticador pode estar clonado |
| `PasskeyStoreOutdatedError` | `PASSKEY_STORE_OUTDATED` | arranque | O `PasskeyStore` não tem `compareAndSetCounter()` |
| `PasskeyExistsError` | `PASSKEY_EXISTS` | 409 | Essa credencial já está registada |
| `OAuthProviderUnknownError` | `AUTH_OAUTH_UNKNOWN_PROVIDER` | 404 | O `:provider` não está no array `providers` |
| `OAuthStateInvalidError` | `AUTH_OAUTH_STATE_INVALID` | 400 | O `state` de CSRF está em falta, foi adulterado, é mais velho que `stateTtlMs`, já foi usado, ou chegou sem o cookie de ligação do browser |
| `SocialLinkRefusedError` | `AUTH_SOCIAL_LINK_REFUSED` | 403 | Um login social encontrou uma conta existente por um email que o provider não verificou |
| `AccountLinkConflictError` | `AUTH_ACCOUNT_LINK_CONFLICT` | 409 | A conta está ligada a um subject diferente desse fornecedor (ou o subject acabou de ser ligado a outra conta) |
| `AccountEmailAmbiguousError` | `AUTH_EMAIL_AMBIGUOUS` | 500 | O store de utilizadores tem várias linhas cujo email só difere em maiúsculas — funde-as (o `normalizeAuthUserEmails()` lista-as) |
| `SecretUnreadableError` | `AUTH_SECRET_UNREADABLE` | 500 | Um segredo TOTP guardado não é um envelope selado para esse utilizador com uma chave do anel (texto simples / `v1:` sem a adesão `legacy`, adulteração, uma chave removida) |
| `SecretBoxKeyError` | `AUTH_SECRET_BOX_KEY_INVALID` | arranque | Chave do `mfaEncryption` com menos de 32 bytes, um id de chave inválido ou duplicado, ou `mfaEncryption` e `mfaEncryptionKey` definidos em conjunto |
| `AuthModelMissingError` | `AUTH_PRISMA_MODEL_MISSING` | 500 | `@basaltkit/auth-prisma`: o client foi gerado sem `AuthAccountLink` / `AuthPasskey` |
| `OAuthExchangeError` | `AUTH_OAUTH_EXCHANGE_FAILED` | 502 | O fornecedor rejeitou a troca do código, a obtenção do perfil falhou ou excedeu o prazo, o perfil não tem `sub`/`email` utilizável, o email está fora dos `allowedEmailDomains` do fornecedor, ou o `id_token` falta, é de outro nonce/audiência/emissor ou expirou. A resposta do fornecedor fica no log; o cliente recebe `Bad gateway.` |
| `OAuthProviderConfigError` | `AUTH_OAUTH_PROVIDER_CONFIG` | arranque | Vários fornecedores com um IdP empresarial (OIDC) sem `allowedEmailDomains`, uma entrada de domínio inválida, ou um nome de fornecedor duplicado |
| `SamlResponseInvalidError` | `AUTH_SAML_RESPONSE_INVALID` | 400 | A resposta não está ligada a este browser, ou a assertion falhou a validação — malformada, assinatura errada, expirada, `InResponseTo` ausente/desconhecido, já usada, cifrada (não suportada), um algoritmo de assinatura/digest fora da allowlist (SHA-1 por omissão), um DOCTYPE, ou um email fora dos `allowedEmailDomains` do provider |
| `SamlProviderConfigError` | `AUTH_SAML_PROVIDER_CONFIG` | arranque | Vários providers SAML sem `allowedEmailDomains`, uma entrada de domínio inválida, uma lista `signatureAlgorithms` / `digestAlgorithms` vazia/inválida, um `acceptedClockSkewMs` fora de 0..5 min, ou `@node-saml/node-saml` < 5.1.0 |
| `UnguardedRouteMetaError` | `HTTP_UNGUARDED_ROUTE_META` | arranque | Uma rota declara `meta.auth` e o `authPlugin` não está registado |

- **Todos os pedidos ficam anónimos mesmo com um `Authorization` válido** —
  confirma que o bearer não tem o prefixo `mk_` (esses pertencem ao
  `apiKeysPlugin`), e que o `authPlugin` está registado *antes* do plugin do
  adaptador, para que o seu enricher esteja no pipeline.
- **`401 AUTH_REQUIRED` numa rota que julgavas pública** — ficou lá o `meta.auth`.
  E se a app recusa *arrancar* com `HTTP_UNGUARDED_ROUTE_META`, é o problema
  inverso: a meta está lá, o plugin não.
- **`AUTH_REFRESH_REUSED` logo a seguir a um login normal** — dois clientes (ou um
  pedido repetido) fizeram refresh com o mesmo token. A rotação é de uso único por
  token; serializa os refreshes no cliente, não os repitas às cegas.
- **Toda a gente é expulsa depois de um redeploy** — os stores `Memory*` são por
  processo. Passa `refreshTokens`/`sessions` para `auth-sqlite` ou `auth-prisma`.
- **`AUTH_UPDATE_UNSUPPORTED` na verificação ou na reposição** — o teu `UserSource`
  personalizado omite o `update()`. É opcional para o login, obrigatório para estes.
- **`AUTH_LOCKED` para um utilizador que escreveu a password certa** — o orçamento
  por *IP* pode disparar primeiro com NAT partilhado ou num teste de carga (o primeiro
  passo, sem código, de cada login MFA gasta uma vaga de IP). Ajusta o
  `ipLoginThrottle`, e lembra-te de que ambos os throttles são em processo: com
  várias réplicas, o orçamento efetivo é por réplica.
- **`AUTH_WEAK_SECRET` só em produção** — o mínimo de comprimento é imposto salvo com
  `NODE_ENV` explicitamente `development` ou `test` (um `NODE_ENV` não definido
  conta como produção); um secret de tamanho de dev arranca localmente e falha no
  deploy.

## Eventos

| Hook | Payload | Uso típico |
| --- | --- | --- |
| `auth:registered` | `{ user }` | Email de boas-vindas, provisionamento |
| `auth:register_existing_email` | `{ email }` | O email fora de banda "já tens conta" — o sinal que a resposta HTTP retém deliberadamente |
| `auth:register_refused` | `{ email, tenantId?, source }` | Uma [política de registo](#registration-policy) recusou uma conta nova (`source`: `'register'` ou `'social'`); nada foi criado |
| `auth:login` · `auth:login_failed` | `{ user }` · `{ email }` | Trilho de auditoria, alertas |
| `auth:logout` | `{ user }` | Trilho de auditoria |
| `auth:verify_requested` · `auth:email_verified` | `{ user, token }` · `{ user }` | **Envia o token por email** — nunca é devolvido por HTTP |
| `auth:password_reset_requested` · `auth:password_reset` | `{ user, token }` · `{ user }` | **Envia o token por email**; o segundo confirma a alteração |
| `auth:password_set` | `{ user, revokedSessions }` | Um administrador definiu a password com `auth.setPassword()` |
| `auth:login_unlocked` | `{ email, tenantId }` | O `auth.unlockLogin()` limpou as tentativas falhadas de uma conta (`tenantId` null sem tenant) |
| `auth:password_rehashed` | `{ userId }` | Um login substituiu um hash desactualizado ([detalhes](#rehash)) |
| `auth:mfa_enabled` · `auth:mfa_disabled` | `{ user }` | Notificação de segurança |
| `auth:apikey_issued` · `auth:apikey_revoked` | `{ id, tenantId?, userId?, serviceId? }` · `{ id }` | Trilho de auditoria |
| `auth:apikey_rotated` | `{ id, tenantId?, userId?, serviceId?, graceUntil? }` | Trilho de auditoria — `graceUntil` é quando o segredo substituído deixa de funcionar |
| `auth:apikey_updated` | `{ id, tenantId?, userId?, serviceId?, changes }` | Trilho de auditoria — `changes` nomeia os campos (`name`, `scopes`, `expiresAt`, `allowedIps`, `meta`), nunca os valores |
| `auth:apikey_rejected` | `{ id?, reason, tenantId?, prefix?, ip? }` | Alertas — `reason` é `invalid`, `ip_not_allowed`, `tenant_mismatch`, `not_allowed` ou `scope`; `prefix` é o prefixo de apresentação de uma chave inválida, nunca a chave. Não auditado por padrão |
| `auth:apikey_refused` | `{ id, reason, tenantId? }` | Uma chave verificada foi recusada (`ip_not_allowed`, `tenant_mismatch`, `not_allowed`, `scope`); emitido logo após o `auth:apikey_rejected`. Auditado por padrão |
| `auth:mfa_failed` · `auth:locked_out` | `{ userId }` · `{ email, ip? }` | Alertas de força bruta de MFA e de bloqueio |
| `auth:refresh_reused` | `{ userId, familyId }` | Alertas de roubo de token — um refresh token consumido voltou |
| `auth:social_account_adopted` | `{ user }` | Um login social verificado assumiu uma conta não verificada; as credenciais antigas e as ligações de contas foram revogadas |
| `auth:account_linked` | `{ user, provider }` | Uma conta do fornecedor foi ligada a esta conta no seu primeiro login social — notificação de segurança |

São consumidos gratuitamente pelo audit e pelas notificações (vê
[Pacotes](/pt/reference/packages)). Para a ligação completa ponta a ponta —
encanamento de email, teams e billing — vê o
[cookbook do ciclo de vida da conta](/pt/cookbook/account-lifecycle).
