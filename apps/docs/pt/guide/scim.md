# Provisionamento SCIM

Os clientes grandes gerem as suas pessoas num fornecedor de identidade —
Microsoft Entra ID, Okta, Google Workspace, JumpCloud. Com SSO entram através
dele; com **SCIM 2.0** (RFC 7643/7644) o fornecedor de identidade também *cria*
as contas na tua app, mantém nomes e emails em dia, e desliga alguém no dia em
que sai. O procurement pede as duas coisas.

O `@basaltkit/scim` é o servidor SCIM: os endpoints `/Users` e `/Groups`, a
linguagem de filtros, o PATCH tal como os fornecedores de identidade o enviam,
paginação e corpos de erro SCIM. A tua app fornece um **diretório** — onde
vivem as pessoas provisionadas — atrás de um contrato de cinco métodos. Funciona
igual em Fastify, Express e Hono.

```bash
pnpm add @basaltkit/scim
```

## Configurar

```ts
import { apiKeysPlugin } from '@basaltkit/auth'
import { scimPlugin, scimRoutes } from '@basaltkit/scim'

createApp({
  plugins: [
    tenancyPlugin({ /* … */ }),
    apiKeysPlugin({ store }),
    scimPlugin({ directory: new FirmScimDirectory() }),
    fastifyPlugin({ routes: [...appRoutes, ...scimRoutes()] }),
  ],
})
```

O fornecedor de identidade chama `https://acme.aminhaapp.com/scim/v2` com um
bearer token. Esse token é uma **API key ligada ao tenant** com o scope
`scim:provision` — as rotas exigem-no por omissão:

```ts
const { key } = await apiKeys.issue({
  name: 'Provisionamento Entra ID',
  serviceId: 'scim:entra',
  tenantId: tenant.id,
  scopes: ['scim:provision'],
})
// Mostra a `key` uma vez; o admin do escritório cola-a no Entra ID → Provisioning → Secret token.
```

Uma key ligada a um tenant só funciona dentro dele, por isso o fornecedor de
identidade de um escritório nunca provisiona outro. Muda a guarda com
`scimRoutes({ meta })` (meta por omissão das rotas) e o ponto de montagem com
`prefix`.

Um pedido sem key recebe `401 AUTH_APIKEY_REQUIRED` com
`WWW-Authenticate: Bearer`, como pede a RFC 7644 (as rotas declaram
`apiKey: 'required'`). Um pedido com uma key que não é válida (desconhecida,
revogada, expirada) recebe `401 AUTH_APIKEY_INVALID` com `error="invalid_token"`,
para o fornecedor de identidade distinguir uma key morta de uma em falta. Vale só
para estas rotas: não precisas do `rejectInvalid` global. Uma key sem o scope
recebe 403.

O `meta.location` e o cabeçalho `Location` são construídos a partir de
`X-Forwarded-Host` / `Host` mais o `prefix`. Atrás de um proxy que acrescenta um
caminho (`/api`), dá a base pública:
`scimRoutes({ baseUrl: 'https://api.example.com/api/scim/v2' })`, ou uma função
do pedido para tenants com domínio próprio.

## O diretório

```ts
interface ScimDirectory {
  listUsers(query: { filter?, startIndex, count }): Promise<{ totalResults, resources }>
  getUser(id): Promise<ScimUser | null>
  createUser(input): Promise<ScimUser>            // ScimError.conflict() com um userName repetido
  replaceUser(id, input): Promise<ScimUser | null> // PUT, e PATCH depois de aplicadas as operações
  deleteUser(id): Promise<boolean>
  groups?: ScimGroupDirectory                      // opcional: sem ele, /Groups responde 501
}
```

Cada chamada corre dentro do pedido, por isso `ctx().tenant` é o tenant cujo
fornecedor de identidade está a chamar. As rotas tratam do protocolo: um PATCH é
lido, aplicado ao utilizador atual com `applyScimPatch`, validado, e entregue ao
`replaceUser` — o diretório nunca vê um PatchOp. Os filtros chegam já
interpretados (`ScimFilter`); o `equalityOf(filter, ['userName', 'externalId'])`
dá as pesquisas `userName eq "…"` que os fornecedores de identidade enviam antes
de cada criação, e o `matchesScimFilter` avalia qualquer filtro em memória. Um
diretório que não consegue responder a um filtro lança
`new ScimError(400, '…', 'invalidFilter')`.

O `MemoryScimDirectory` é a implementação de referência, por tenant, para testes.

### Sobre `@basaltkit/auth` e `@basaltkit/teams`

A identidade é central (uma conta por email), a pertença é por tenant. Um
utilizador provisionado é uma conta mais uma pertença; desativá-lo remove a
pertença e termina todas as sessões. Os atributos SCIM que a conta não tem
(`externalId`, `name`, `active`) vivem numa pequena tabela tua, com âmbito no
tenant:

```ts
import { randomBytes } from 'node:crypto'
import { ctx } from '@basaltkit/core'
import { ScimError, type ScimDirectory, type ScimUser, type ScimUserInput } from '@basaltkit/scim'

class FirmScimDirectory implements ScimDirectory {
  async createUser(input: ScimUserInput): Promise<ScimUser> {
    const tenantId = ctx().tenant!.id
    if (await db().scimUser.findFirst({ where: { userName: input.userName.toLowerCase() } })) throw ScimError.conflict()
    // Reutiliza a conta se a pessoa já tiver uma; senão cria uma cuja palavra-passe
    // ninguém conhece — entra pelo fornecedor de identidade.
    const account =
      (await users.findByEmail(input.userName)) ??
      (await auth.register(input.userName, randomBytes(32).toString('base64url'), { emailVerified: true }))
    if (input.active) await teams.addMember(tenantId, account.id, 'member')
    const row = await db().scimUser.create({ data: toRow(account.id, input) })
    return toScim(row)
  }

  async replaceUser(id: string, input: ScimUserInput): Promise<ScimUser | null> {
    const tenantId = ctx().tenant!.id
    const row = await db().scimUser.findUnique({ where: { id } })
    if (!row) return null
    if (row.active && !input.active) {
      await teams.removeMember(tenantId, row.userId) // perde o acesso a este escritório
      await auth.revokeAllTokens(row.userId) // e todas as sessões terminam já
    } else if (!row.active && input.active) {
      await teams.addMember(tenantId, row.userId, 'member')
    }
    return toScim(await db().scimUser.update({ where: { id }, data: toRow(row.userId, input) }))
  }
  // listUsers, getUser, deleteUser: leituras da mesma tabela
}
```

Os grupos mapeiam-se da mesma forma — para papéis do teams, ou para grupos teus
— ou deixa o `groups` de fora.

## O que os fornecedores de identidade enviam, tratado

- **Filtros**: `eq ne co sw ew gt ge lt le pr`, `and`, `or`, `not (…)`,
  parênteses, value paths (`emails[type eq "work"]`), URNs do schema core
  (`urn:…:core:2.0:User:userName`) e extensões (`urn:…:enterprise:2.0:User:department`).
  O `userName` compara sem maiúsculas; `id` e `externalId` exatamente.
- **PATCH** (`applyScimPatch`): operações com maiúscula (`"Replace"`), strings
  `"True"` / `"False"` para booleanos, operações sem path (um objeto de
  atributos), sub-atributos (`name.givenName`), filtros de valor
  (`emails[type eq "work"].value` — criado quando falta), e remoção de membros
  por valor (`{ op: 'Remove', path: 'members', value: [{ value: id }] }`). `id`,
  `meta` e `groups` nunca mudam.
- **Paginação**: `startIndex` (a partir de 1) e `count`, limitado a `maxResults`
  (por omissão 100, anunciado em `/ServiceProviderConfig`).
- **Palavras-passe** nunca são guardadas: um utilizador SSO entra pelo
  fornecedor de identidade.
- **Erros** são corpos SCIM: `{ schemas: [Error], status, scimType, detail }`,
  por exemplo 409 `uniqueness`, 400 `invalidFilter` / `invalidValue` /
  `invalidSyntax`, 404, 501 para grupos quando o diretório não os tem.

## Hooks

| Hook | Payload |
|---|---|
| `scim:user_created` | `{ tenantId?, user }` |
| `scim:user_updated` | `{ tenantId?, user, previous, deactivated, reactivated }` |
| `scim:user_deleted` | `{ tenantId?, id }` |
| `scim:group_created` / `scim:group_updated` / `scim:group_deleted` | `{ tenantId?, group }` / `{ …, group, previous }` / `{ tenantId?, id }` |

O `auditPlugin({ hooks: ['scim:**', …] })` põe cada alteração de provisionamento
no audit trail.

## Não incluído

Operações em lote (`/Bulk`), ordenação, `/Me` e mudança de palavra-passe são
anunciadas como não suportadas em `/ServiceProviderConfig`; os fornecedores de
identidade fazem um pedido por alteração.
