# Autorização (permissions)

A autenticação diz-te *quem* é o utilizador; o
[`@basaltkit/permissions`](/reference/packages/permissions) decide *o que* ele pode
fazer. Centraliza essas decisões num **Gate** a quem perguntas "este utilizador pode
fazer `projects:delete`?" — com roles, permissões wildcard e políticas de recurso,
tudo **scoped por tenant** por omissão.

[[toc]]

## Modelo mental

O Gate é **default-deny**: um check só passa quando algo o concede
explicitamente — uma permissão concedida ao utilizador, um role que ele detém,
uma concessão temporária ou delegação ativa, ou uma política de recurso que
corresponda. Nada concedido → `false`. As concessões são procuradas no **scope
do tenant atual e no scope global** (`GLOBAL_SCOPE`); em mais lado nenhum.

A proteção de rotas divide-se entre chaves de meta e o plugin cujo guard impõe
cada uma:

| Meta da rota | Imposta por | Rejeita com |
| --- | --- | --- |
| `meta.auth` | `authPlugin` ([guia de auth](/pt/guide/auth)) | `401 AUTH_REQUIRED` |
| `meta.can` | `permissionsPlugin` (esta página) | `403 PERMISSION_DENIED` |
| `meta.teamRole` | `teamsPlugin` ([guia de teams](/pt/guide/teams)) | `403 TEAM_ROLE_REQUIRED` |
| `meta.scopes` | `apiKeysPlugin` ([guia de auth](/pt/guide/auth)) | `403 SCOPE_REQUIRED` |
| `meta.subscribed` | `subscriptionsPlugin` ([guia de faturação](/pt/guide/billing)) | `402 NOT_SUBSCRIBED` |
| `meta.feature` | `subscriptionsPlugin` ([guia de faturação](/pt/guide/billing)) | `402 FEATURE_UNAVAILABLE` |
| `meta.tenant` | `tenancyPlugin` ([guia de tenancy](/pt/guide/tenancy)) | `404 TENANCY_NOT_RESOLVED` / `404 NOT_FOUND` |

O `meta.tenant` é o caso à parte: não é um guard mas um *requisito*, lido durante
a resolução do tenant — `false` marca a rota como central, `true` exige tenant
mesmo quando o default da app está desligado, e `'never'` recusa um tenant
resolvido com o 404 simples de «rota inexistente», antes de qualquer guard. Por
isso não é abrangido pela verificação de chaves sem guard abaixo; o
`tenancyPlugin` valida os seus valores no arranque.

Declarar uma destas chaves sem registar o plugin que a impõe não serve a rota
silenciosamente sem proteção — o adapter recusa-se a fazer **boot** com
`UnguardedRouteMetaError` (`HTTP_UNGUARDED_ROUTE_META`). Vê
[Modos de falha](#modos-de-falha-e-troubleshooting) e o
[guia de adapters](/pt/guide/adapters).

## Conceder e perguntar

As permissões são labels como `projects:delete`; os roles são conjuntos nomeados
delas. As concessões vivem num `AccessStore` (em memória em dev, a tua base de dados
em produção).

```ts
import { Gate, MemoryAccessStore, GLOBAL_SCOPE } from '@basaltkit/permissions'

const store = new MemoryAccessStore()
await store.grantToRole('admin', ['projects:*', 'billing:read'], GLOBAL_SCOPE)
await store.assignRole('user-ada', 'admin', GLOBAL_SCOPE)

const gate = new Gate({ store })
await gate.can({ id: 'user-ada' }, 'projects:delete') // true — projects:* cobre-o
await gate.can({ id: 'user-bob' }, 'projects:delete') // false
```

O `gate.authorize(user, perm)` é a variante que lança — levanta
`PermissionDeniedError` (`403 PERMISSION_DENIED`) em vez de devolver `false`.
O `gate.hasRole(user, role)` responde diretamente sobre a posse de um role — os
roles que o utilizador tem de facto, no scope atual ou globalmente. Um
`superAdmin` **não** é membro de todos os roles (era, antes do
`@basaltkit/permissions` 4.0): o bypass curto-circuita `can()`/`authorize()`/`meta.can`,
e o `gate.isSuperAdmin(user)` pergunta por ele explicitamente. Onde o `hasRole()`
guardava uma ação, verifica antes a permissão.

### Revogar e sincronizar as permissões de um role {#revoke-and-sync}

Um catálogo de roles declarado no código afasta-se do que está na base de dados:
uma permissão tirada do código continua concedida até alguém a remover. O
`gate.revokeFromRole()` remove permissões de um role, e o `gate.syncRole()` faz o
role guardado coincidir com uma lista declarada, concedendo o que falta e
revogando o que não está declarado:

```ts
await gate.revokeFromRole('editor', ['projects:delete'])

// no arranque ou num seed: o código é a fonte da verdade
const { granted, revoked } = await gate.syncRole('editor', ['projects:read', 'projects:update'])
```

Ambos emitem hooks (`permission:granted`, `permission:revoked`), por isso a
alteração fica no rasto de auditoria. O `revokeFromRole` é um método opcional do
`AccessStore`: os stores em memória, SQLite e Prisma implementam-no. Um store
próprio sem ele faz as duas chamadas lançar um `TypeError` que nomeia o método em
falta.

O store dado ao plugin fica registado no container como `ACCESS_STORE`, por isso
um seed ou um comando chega a ele sem uma segunda instância:
`container.resolve(ACCESS_STORE)`.

### Os wildcards correspondem segmento a segmento

Um padrão concedido é comparado com a permissão pedida **um segmento separado
por `:` de cada vez**, e o número de segmentos tem de coincidir:

```ts
'projects:*'  covers 'projects:delete'      // ✅ same depth, second segment wildcarded
'projects:*'  covers 'projects:read'        // ✅
'projects:*'  does NOT cover 'projects:delete:all' // ❌ 2 segments vs 3 — no match
'*'           covers everything             // ✅ the one exception: a super admin
'projects:*'  does NOT cover 'projects:'    // ❌ an empty segment never matches
```

Assim, uma concessão de dois níveis nunca absorve silenciosamente uma permissão
mais profunda e específica que adiciones mais tarde — concede `projects:*:*`
(ou a string exata) se quiseres o nível mais profundo. O `'*'` simples
corresponde a qualquer permissão, independentemente da profundidade.

Quando QUERES mesmo dizer "tudo debaixo deste prefixo, a qualquer profundidade",
termina o padrão com `**`. Representa um ou mais segmentos:

```ts
'platform:**'  covers 'platform:tenants'          // ✅ one more segment
'platform:**'  covers 'platform:tenants:suspend'  // ✅ or several
'platform:**'  does NOT cover 'platform'          // ❌ needs at least one more
'*:reports:**' covers 'acme:reports:q1:read'      // ✅ combines with '*'
```

O `**` só é válido como último segmento, depois de pelo menos um outro: `'**'`,
`'**:read'` e `'a:**:b'` são recusados como qualquer permissão mal formada. As
delegações fazem a interseção exata: delegar `platform:tenants:**` a partir de quem
tem `platform:**` entrega `platform:tenants:**`, e nada mais largo.

Uma permissão com um **segmento vazio** — `''`, `'projects:'`, `':read'`,
`'projects::read'` — é malformada e não corresponde a nada, nem a si própria, e
nenhum wildcard a cobre (`hasEmptySegment()` di-lo, a partir da mesma entrada
`@basaltkit/permissions/match`, segura para o browser). O Gate recusa-a logo:
`can()`, todas as concessões e o `roleCatalog` lançam `TypeError`.

## Políticas de recurso

Para regras que dependem do recurso *específico* — "só o dono do projeto o pode
editar" — define uma política: um **nome de recurso** mais um mapa de **ações**
para funções de check. Um check recebe o utilizador e a instância do recurso:

```ts
import { definePolicy } from '@basaltkit/permissions'

const ProjectPolicy = definePolicy<Project>('project', {
  update: (user, project) => project.ownerId === user.id,
  delete: (user, project) => project.ownerId === user.id,
})

gate.register(ProjectPolicy)

// Pass the resource: 'project:update' → the 'project' policy's 'update' check runs
await gate.can({ id: 'u1' }, 'project:update', project)
```

Quando passas um recurso, o Gate divide a permissão em `resource:action`,
procura a política registada para esse recurso e deixa o check dela decidir. As
políticas podem ser registadas à partida via a opção `policies` ou mais tarde
com `gate.register(...)`; os checks podem ser async.

Para aplicar uma política numa rota, declara o recurso no `meta.can` — vê
[Políticas no guard](#politicas-no-guard-requisitos-de-recurso). O guard carrega então o recurso e corre a política,
por isso nenhum handler se pode esquecer da chamada.

::: danger Sem política ⇒ o check falha fechado
Passar um recurso é uma declaração explícita de que deve ser uma regra ABAC a
decidir, por isso se nenhuma política estiver registada para esse recurso — ou
se a política não tiver check para essa ação — o Gate lança `MissingPolicyError`
(`PERMISSION_POLICY_MISSING`) em vez de responder a partir do RBAC. Antes caía
silenciosamente, o que significava que um erro de escrita (`project:updat`, ou
`projects:update` para uma política registada como `project`) saltava por
completo a regra de posse e uma concessão ampla `project:*` autorizava o pedido.

O erro nomeia a permissão e lista as políticas registadas. Corrige registando o
check, corrigindo a escrita de `resource:action`, ou removendo o argumento do
recurso se o que querias era RBAC simples. Para repor o comportamento histórico
— em apps que passam recursos oportunisticamente — define
`onMissingPolicy: 'rbac'`.
:::

A correspondência é exata. Só contam as ações **próprias** da política —
`project:constructor` ou `project:toString` nunca chegam a `Object.prototype`,
são políticas em falta — e só um `resource:action` de dois segmentos escolhe um
check: `project:update:billing` é uma permissão diferente de `project:update`,
por isso o check `update` não a decide. Um check só autoriza quando devolve
`true` (um valor truthy que não seja booleano nega). O `can()` recusa uma
permissão que não seja uma string não vazia sem espaços nem segmentos `:` vazios (`TypeError`), e um
utilizador sem `id` de texto não vazio não está autenticado: `can`/`authorize`/
`hasRole` lançam `AuthRequiredGuardError` (401) em vez de avaliar — ou rebentar
com — um chamador anónimo.

Uma ação de política pode ter ela própria `:` — o recurso é o primeiro segmento
e a ação é o resto, por isso `curriculum:plan:approve` chega à verificação
`'plan:approve'` de `definePolicy('curriculum', …)`.

### As políticas decidem um objeto, não uma lista

Uma política responde sim/não sobre **um objeto já carregado**. Não responde a
"que linhas pode este utilizador ver?". Corrê-la sobre as linhas *depois* da
query parece certo com poucos dados e fica errado assim que a query é paginada
ou agregada:

- as páginas vêm curtas (20 linhas lidas, 7 sobrevivem ao filtro);
- o `total` conta linhas que o utilizador não pode ver, e o mesmo acontece aos
  facets e às contagens de `groupBy`;
- com cursor, as linhas filtradas de uma página nunca aparecem, e a página
  seguinte começa depois delas;
- o `count` e o `findMany` não batem certo, e a UI mostra "42 resultados" sobre 3 linhas.

A listagem precisa de um **predicado de acesso** que a base de dados aplique.
Declara-o na política, **ao lado do check que espelha**, como uma entrada de
`filters` para a mesma ação — e pede-o ao Gate com `gate.listFilter()`:

```ts
// documents/policy.ts: a fonte única da regra "quem vê que documento"
import { definePolicy, type PolicyUser } from '@basaltkit/permissions'

const isAdmin = (user: PolicyUser) => Array.isArray(user.roles) && user.roles.includes('admin')

export const DocumentPolicy = definePolicy<Document, Prisma.DocumentWhereInput>(
  'document',
  {
    // Um objeto (requisitos de recurso do meta.can, gate.can).
    read: (user, doc) =>
      isAdmin(user) || doc.ownerId === user.id || doc.shares.some((s) => s.userId === user.id),
  },
  {
    // A mesma regra, como predicado de lista (gate.listFilter).
    filters: {
      read: (user) =>
        isAdmin(user) ? true : { OR: [{ ownerId: user.id }, { shares: { some: { userId: user.id } } }] },
    },
  },
)

// documents/repository.ts
export async function listDocuments(me: PolicyUser, filter: Prisma.DocumentWhereInput, page: Page) {
  const f = await gate.listFilter<Prisma.DocumentWhereInput>(me, 'document:read')
  if (f.kind === 'none') return { rows: [], total: 0 }
  const where = f.kind === 'unrestricted' ? filter : { AND: [f.where, filter] } // um objeto, reutilizado abaixo
  const [rows, total] = await Promise.all([
    prisma.document.findMany({ where, ...page }),
    prisma.document.count({ where }),
  ])
  return { rows, total }
}
```

`gate.listFilter(user, 'recurso:ação')` responde uma de três coisas:

| `kind` | Quando | O repositório |
| --- | --- | --- |
| `'unrestricted'` | o `superAdmin` passa (como no `can()`), ou o filtro devolveu o literal `true` | não acrescenta predicado de acesso |
| `'none'` | o filtro devolveu o literal `false` | devolve uma página vazia sem fazer a query |
| `'where'` | o filtro devolveu outra coisa qualquer (`f.where`, tal e qual) | compõe `f.where` com `AND` |

**Falha fechado**: sem filtro para exatamente `recurso:ação`, lança
`MissingPolicyFilterError` (`PERMISSION_FILTER_MISSING`) — diga o
`onMissingPolicy` o que disser, e nunca recai no RBAC ("o RBAC permite" não tem
significado como conjunto de linhas). Um filtro que devolve `null` ou
`undefined` lança um `TypeError` — um `return` esquecido é um bug, nunca "todas
as linhas". A procura segue as regras do check (só as ações próprias,
exatamente dois segmentos), cada chave de `filters` tem de ter um check com o
mesmo nome (senão o `definePolicy` lança), e a chamada não tem efeitos
secundários, como o `can()`. Tal como em `can(user, p, resource)`, a política
decide sozinha: as concessões e as delegações do Gate não são consultadas — põe
o que a regra precisa (ids de equipa, por quem o utilizador está a substituir)
no ator que passas. O `meta.can` da rota continua a guardar o próprio endpoint.

- Compõe o predicado com `AND` em `findMany`, `count`, `groupBy`, `aggregate` e
  nas queries de autocomplete. Constrói o `where` uma vez e passa o **mesmo
  objeto** ao `count` e ao `findMany`.
- **Os registos filhos compõem o filtro do pai.** Comentários de um documento:
  `{ document: documentWhere }` (ou `{ OR: [{ documentId: null }, { document: documentWhere }] }`
  quando o pai é opcional).
- **Os teus includes são teus para filtrar.** O predicado cobre a query onde o
  pões. Um `include: { comments: true }`, um `_count` ou um filtro de relação
  `some`/`every`/`none` na query de *outro* modelo não é restringido — aplica lá o
  filtro tu mesmo. O framework não reescreve as tuas queries.
- **`unrestricted` significa nenhuma restrição de acesso dentro do isolamento de
  tenant que a tua camada de dados já aplica; o filtro nunca transporta o
  isolamento de tenant.** A extensão de tenancy do `@basaltkit/prisma` (ou o teu
  schema-por-tenant) acrescenta o tenant; o predicado de acesso restringe ainda
  mais dentro dele.
- **O parâmetro de tipo é uma asserção.** `listFilter<Prisma.DocumentWhereInput>()`
  não é verificado contra o `TWhere` com que a política foi definida — as
  políticas são procuradas pelo nome. Mantém um `TWhere` por recurso.
- **SQL cru funciona da mesma forma.** O `TWhere` é o que a tua camada de dados
  compõe: um fragmento `Prisma.Sql`, ou uma função do alias da tabela quando a
  mesma regra é usada com aliases diferentes:

  ```ts
  filters: {
    read: (user) => (alias: string) =>
      Prisma.sql`(${Prisma.raw(alias)}.owner_id = ${user.id} or exists (
        select 1 from document_shares s
        where s.document_id = ${Prisma.raw(alias)}.id and s.user_id = ${user.id}))`,
  }
  // const f = await gate.listFilter<(alias: string) => Prisma.Sql>(me, 'document:read')
  ```

- **Testa a paridade contra a tua base de dados real.** Para uma matriz de
  utilizadores × linhas de fixture, verifica que `gate.can(user, 'document:read', row)`
  é `true` exatamente para as linhas que a query filtrada devolve — e que o
  `total` bate certo. Testa o `total` e as contagens dos facets, não só as
  linhas: é aí que um pós-filtro se nota.

  ```ts
  for (const user of users) {
    const { rows, total } = await listDocuments(user, {}, { take: 1000 })
    const seen = new Set(rows.map((r) => r.id))
    for (const doc of await prisma.document.findMany({ include: { shares: true } })) {
      expect(seen.has(doc.id)).toBe(await gate.can(user, 'document:read', doc))
    }
    expect(total).toBe(rows.length)
  }
  ```

- Para resultados de pesquisa full-text, o framework já tem o hook: o
  [`authorize`](/pt/guide/search#quem-pode-ver-um-resultado) do
  `@basaltkit/search` corre a tua política sobre os resultados, continua a pedir
  ao driver até a página estar cheia, e indica em `totalExact` se o `total` pode
  ser mostrado.

#### Porque não um filtro ao nível do ORM?

Um filtro que o ORM aplicasse automaticamente a todas as queries parece mais
seguro. Não é: um predicado de acesso não é fechado sobre as relações como o
tenant é, por isso um filtro ambiente em `Document` é contornado por
`comment.findMany({ include: { document: true } })`, por `_count` e por filtros
de relação noutros modelos — e um include to-one nem sequer pode ser filtrado
no Prisma. Fechar esses buracos obriga a reescrever cada `include`/`select`
contra o schema; deixá-los abertos falha aberto. Também não serviria regras
escritas em SQL cru. Por isso o framework dá à regra uma forma de lista e deixa
a sua aplicação explícita. Para aplicação ambiente dentro de um tenant, escreve
políticas de row-level security do Postgres nas tuas próprias migrations. O
raciocínio está registado no
[RFC 0003](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0003-policy-list-filters.md).

## Proteger rotas

Regista o `permissionsPlugin` e declara a permissão que uma rota precisa com
`meta.can` — o plugin protege-a automaticamente, lendo o utilizador autenticado do
contexto:

```ts
import { permissionsPlugin } from '@basaltkit/permissions'

app.use(permissionsPlugin({ store }))

route({
  method: 'DELETE', url: '/projects/:id',
  meta: { can: 'projects:delete' }, // 403 a menos que o utilizador a tenha
  async handler({ params }) { /* … */ },
})
```

Um pedido anónimo a uma rota com `meta.can` é rejeitado com `401 AUTH_REQUIRED`
antes de qualquer check de permissão — combina com o
[`authPlugin`](/pt/guide/auth) para que `ctx().user` esteja preenchido.

O `meta.can` aceita uma string de permissão ou um **array — o caller tem de as
ter todas**:

```ts
meta: { can: ['reports:read', 'reports:export'] } // 403 a menos que o utilizador tenha AMBAS
```

Qualquer outra forma (`can: true`, um número, um array vazio, uma entrada que
não é nem uma permissão nem um [requisito de recurso](#politicas-no-guard-requisitos-de-recurso)) não é
aplicável e **falha fechada**: o guard lança `InvalidCanMetaError`
(`PERMISSION_META_INVALID`, HTTP 500) em cada pedido em vez de saltar o check
silenciosamente. E declarar `meta.can` sem registar o `permissionsPlugin` falha
no **boot** — vê o guia de adapters.

### As listagens escondem o que o chamador não passa

O plugin regista também uma **verificação de visibilidade pura** para o
`meta.can` em `http:route-visibility`, para que superfícies de listagem — o
[`tools/list` do MCP](/pt/guide/mcp#what-tools-list-shows) — deixem de fora as
rotas cujas permissões faltam ao chamador. Faz a mesma pergunta que o guard,
`gate.can(user, permission)` para cada entrada, no scope atual (o `superAdmin`
passa sempre, como no guard), mas **sem efeitos secundários**: o `can()` só lê
grants — nunca emite `permission:denied`, por isso uma listagem nunca aparece no
rasto de auditoria (mantém o `superAdmin` puro; também corre aqui). Sem
utilizador, ou com um `meta.can` malformado, a rota fica escondida, tal como o
guard a recusaria.

As policies nunca entram — uma listagem nunca carrega um recurso. Um
[requisito de recurso](#politicas-no-guard-requisitos-de-recurso) decidido por uma política não levanta
objeção para um chamador autenticado (um dono pode passar sem grant nenhum), e
uma regra de propriedade que o próprio handler corre também é invisível: essa
tool continua listada e é recusada na chamada. Visibilidade nunca é
autorização: cada chamada corre sempre o guard.

### Políticas no guard (requisitos de recurso)

Um `meta.can: 'projects:update'` simples é RBAC — o guard não passa recurso,
por isso uma política registada nunca corre e `projects:*` atualiza *todos* os
projetos. Declara o recurso e o guard aplica a política:

```ts
import { canResource, definePolicy, permissionsPlugin } from '@basaltkit/permissions'

const ProjectPolicy = definePolicy<Project>('projects', {
  update: (user, project) => project.ownerId === user.id,
})

app.use(permissionsPlugin({ store, policies: [ProjectPolicy] }))

route({
  method: 'PATCH', url: '/projects/:id',
  params: z.object({ id: z.string() }),
  body: z.object({ name: z.string() }),
  meta: {
    can: {
      permission: 'projects:update',
      resource: ({ params }) => projects.findById(params.id), // null → 404
    },
  },
  // Carregado e autorizado pelo guard — lê-o de volta, não o carregues outra vez.
  async handler({ body }) {
    return projects.rename(canResource<Project>(), body.name)
  },
})
```

O guard responde `401` sem utilizador (antes de qualquer carregamento), verifica
primeiro as permissões simples de um array (um chamador recusado pelo RBAC nunca
provoca um carregamento), e depois, para cada requisito, carrega o recurso e
chama `gate.authorize(user, permission, resource)`: **a política decide**,
exatamente como quando chamas o Gate à mão. O loader recebe
`{ params, query, body, user, tenant, container, request, route }` — `params`,
`query` e `body` validados pelos schemas da rota tal como o handler os recebe
(input inválido é o `400` habitual; mantém as transformações dos schemas puras,
correm para o loader e outra vez para o handler). Requisitos que partilham um
loader carregam uma só vez.

| Situação | Resposta |
| --- | --- |
| O loader devolve `null` / `undefined` | `404 RESOURCE_NOT_FOUND` — ou, com `notFound: 'deny'` (por requisito) / `resourceNotFound: 'deny'` (plugin), um `403 PERMISSION_DENIED` auditado, para que não se possam sondar ids |
| O loader lança | O erro propaga-se inalterado — nunca um allow |
| A política devolve algo que não `true` | `403 PERMISSION_DENIED` + `permission:denied` |
| Nenhuma política decide a `permission` | Recusado no **boot** (abaixo); com `onMissingPolicy: 'rbac'` arranca e decidem os grants |

Os arrays misturam as duas formas, all-of como antes — exige o grant **e** a
política com `can: ['projects:update', { permission: 'projects:update', resource: load }]`.
Com vários requisitos, `canResource('projects:publish')` escolhe um pela
permissão.

O plugin valida a forma com recurso no **boot** através do bucket
`http:meta-validators`, que todos os adapters correm: um requisito malformado
(sem loader, uma permissão inválida, uma chave desconhecida, um `notFound`
inválido) ou um cujo `resource:action` nenhuma política registada decide recusa
arrancar com `InvalidRouteMetaError` (a menos que `onMissingPolicy: 'rbac'`).
Regista as políticas em `permissionsPlugin({ policies })`.

Comporta-se de forma idêntica em Fastify, Express e Hono e através de chamadas
de tools MCP — é um guard do pipeline partilhado. Chamar o Gate dentro do
handler continua disponível para o que uma rota não consegue declarar: um
segundo recurso, uma decisão sobre um valor que o handler calcula, jobs em
background.

## Audiências — a que superfície uma rota pertence

Uma permissão é uma capacidade, não uma superfície. O `matter:read` não distingue
"ler o meu próprio processo no portal do cliente" de "ler o processo com a
estratégia processual lá dentro", portanto um papel a quem se concedeu o primeiro
passa também no guard do segundo.

Não é hipotético: foi assim que um cliente autenticado recebeu `200 OK` numa
listagem interna, com a estratégia do próprio caso no corpo.

O `audiences` dá nome às superfícies, e o `meta.audience` diz qual é a de cada
rota:

```ts
app.use(permissionsPlugin({
  store,
  audiences: {
    portal: { roles: ['client'], allow: ['portal', 'public'] },
  },
}))

route({
  method: 'GET', url: '/portal/matters',
  meta: { can: 'matter:read', audience: 'portal' },
  async handler() { /* … */ },
})
```

### O default é que é o ponto

**Uma rota que não declara audiência é inalcançável por um papel confinado.** Não
"alcançável a menos que marcada como interna" — ao contrário.

O desenho óbvio é marcar as rotas internas, e falha na primeira vez que alguém
acrescenta uma rota sem pensar em portais. Marcar a superfície pequena e
deliberada que um papel restrito pode alcançar é uma lista que alguém mantém;
marcar todas as que não pode é uma lista que alguém esquece, uma vez, em silêncio.

### Quem fica confinado

| O chamador tem | Resultado |
| --- | --- |
| Pelo menos um papel que nenhuma regra nomeia | **Não confinado.** As audiências não dizem nada sobre ele |
| Só papéis que as regras nomeiam | **Confinado** à união dos `allow` dessas regras |
| Nenhum papel | Não confinado aqui — também não tem permissão nenhuma, e o `meta.can` já responde |

A linha do meio é a razão por que um advogado que também é cliente do próprio
escritório continua a trabalhar: recusá-lo trancaria um membro do staff fora do
seu próprio local de trabalho no dia em que o escritório o tornasse cliente.
Confina-se só quem não tem mais nada.

A união na segunda linha significa que dois papéis confinados dão alcance cada um
à sua superfície, e ter os dois dá as duas — o que nenhum nomeia fica fechado.

"Os papéis que tem" são os papéis no tenant atual ou — quando o tenant não dá
nenhum — os do `GLOBAL_SCOPE` (`gate.audienceRoles(userId)`). Um papel `client`
atribuído globalmente confina quem o tem dentro de qualquer tenant onde não tenha
papel próprio, não só fora de um. E um papel global de base sem regra (um `user`
que cada registo recebe) não desconfina um cliente dentro do seu tenant: aí
decidem os papéis do próprio tenant.

**As audiências estreitam; nunca alargam.** A verificação de permissão corre à
mesma: um chamador sem `matter:read` é recusado em `/portal/matters`, coincida ou
não a audiência. Nomear uma audiência não é uma porta de entrada.

Omite o `audiences` por completo e nada disto se aplica.

## Scoping por tenant

As concessões são **por tenant** por omissão: `projects:*` concedido em `acme` não se
aplica em `globex`. Cada check consulta exatamente dois scopes — o atual (por
omissão `ctx().tenant.id`, caindo para `GLOBAL_SCOPE` fora de um contexto de
tenant) e o scope global. Usa `GLOBAL_SCOPE` para concessões que se aplicam em
todo o lado, e a opção `scope` para derivar o scope atual de outra forma. Em
produção, troca o `MemoryAccessStore` por um `AccessStore` durável
(`@basaltkit/permissions-prisma` / `-sqlite` no ecossistema).

### Um catálogo de roles para todos os tenants

As permissões de um role são procuradas **no scope onde o role é detido**. O
`@basaltkit/teams` espelha as memberships por tenant (`assignRole(user,
'owner', tenantId)`), por isso um catálogo como "owner = `*`" concedido uma vez
em `GLOBAL_SCOPE` nunca chega ao owner de um tenant — e copiá-lo para cada
tenant diverge. Define-o uma vez:

```ts
permissionsPlugin({
  store,
  // (a) Definido em código, válido em todos os scopes.
  roleCatalog: {
    owner: ['*'],
    admin: ['projects:*', 'members:invite'],
    member: ['projects:read'],
  },
  // (b) Ou mantém o catálogo no store, sob GLOBAL_SCOPE.
  inheritGlobalRolePermissions: ['admin', 'member'], // ou `true` para todos os roles
})
```

- **`roleCatalog`** — um role detido num scope concede as permissões do
  catálogo **nesse scope**: o owner de `acme` recebe `*` em `acme`, nada em
  `globex`, nada globalmente. Um role detido em `GLOBAL_SCOPE` aplica-se em todo
  o lado, como os roles globais sempre fizeram.
- **`inheritGlobalRolePermissions`** — um role detido num tenant resolve também
  as suas permissões a partir da definição em `GLOBAL_SCOPE`, concedendo apenas
  nesse tenant. Prefere uma lista de nomes de roles quando os admins dos tenants
  podem atribuir roles: com `true`, atribuir dentro de um tenant um
  `platform-admin` definido globalmente concede lá o seu conjunto global de
  permissões.

Ambos são uniões com o que o store concede ao role no tenant, usam a mesma regra
de wildcards e concedem **permissões, nunca roles**: `hasRole()`,
`effectiveRoles()` e o confinamento por audiências não mudam. O `GET /me/access`
(`accessRoutes()`) reporta a mesma resolução (`gate.rolePermissions(role,
scope)`).

### O scope global não pode ser um tenant

O `GLOBAL_SCOPE` é `'@global'` — um valor que nenhum slug, label de hostname ou
uuid pode tomar. (Antes do `@basaltkit/permissions` 1.5 era `'global'`: as
concessões são indexadas pelo id do tenant, por isso o dono de um tenant
*chamado* `global` tinha os seus papéis em todos os tenants.) O Gate recusa
avaliar um pedido cujo id de tenant seja `'@global'` ou `'global'` —
`ReservedScopeError`, `PERMISSION_SCOPE_RESERVED`, 403 — e o
`isReservedScope(id)` deixa o teu registo de tenants recusar esses ids no
registo. O mesmo erro responde a um pedido que traz um tenant sem id de texto
não vazio: é um contexto partido, e cair no scope global avaliaria (e deixaria o
`gate.assignRole()` com o scope por omissão escrever) o balde de toda a
plataforma.

**Upgrade a partir de ≤ 1.4:** as linhas guardadas com o literal `'global'` já
não são lidas como globais. Migra-as:

```sql
UPDATE perm_user_roles       SET scope = '@global' WHERE scope = 'global';
UPDATE perm_user_permissions SET scope = '@global' WHERE scope = 'global';
UPDATE perm_role_permissions SET scope = '@global' WHERE scope = 'global';
```

Entretanto, `readLegacyGlobalScope: true` continua a lê-las — uma ajuda de
transição: enquanto estiver ligada, um tenant com id `'global'` volta a escrever
concessões globais, por isso reserva esse id antes de a ligar.

### As escritas precisam de um tenant (ou de um scope explícito)

`gate.assignRole()`, `removeRole()`, `grantToRole()`, `grantToUser()`,
`grantTemporarily()` e `delegate()` aceitam um `scope` opcional. Sem ele,
escrevem no tenant atual. Numa app multi-tenant — com o `tenancyPlugin`
registado — uma escrita sem scope e **sem tenant no contexto** lança
`ScopeRequiredError` (`PERMISSION_SCOPE_REQUIRED`, 400) em vez de cair em
`GLOBAL_SCOPE`: um endpoint de administração de tenant chamado num pedido cujo
tenant não foi resolvido não pode escrever uma concessão de toda a plataforma.

```ts
await gate.assignRole(userId, 'admin')               // inside a tenant: that tenant
await gate.assignRole(userId, 'admin', GLOBAL_SCOPE) // a global grant: say so
```

As apps single-tenant (sem plugin de tenancy) não são afetadas: as escritas sem
scope continuam a ir para `GLOBAL_SCOPE`. Uma opção `scope` personalizada decide
por si, e `allowGlobalWrites: true` repõe o fallback antigo por inteiro. Um Gate
construído à mão (`new Gate(...)`) sabe que a tenancy está ativa pela opção
`tenancyActive`; o `permissionsPlugin` liga-a ao marcador do `tenancyPlugin`.

## Scopes hierárquicos {#scope-parents}

Algumas concessões seguem uma árvore: um coordenador nomeado para uma faculdade
gere todos os departamentos dela; o editor de uma pasta edita as subpastas. Dá ao
Gate os ascendentes de um scope, do mais próximo para o mais distante, e uma
verificação num scope consulta também as concessões dos seus ascendentes (depois
o scope global, como sempre):

```ts
permissionsPlugin({
  store,
  inheritGlobalRolePermissions: ['coordinator'],
  scopeParents: async (scope) => (scope.startsWith('unit:') ? await unitAncestry(scope) : []),
})

await gate.assignRole(ana.id, 'coordinator', 'unit:faculty')
await gate.canIn(ana, 'curriculum:manage', 'unit:department')  // true — a faculdade é ascendente
await gate.canIn(ana, 'curriculum:manage', 'unit:university')  // false — as concessões nunca sobem
await gate.authorizeIn(ana, 'curriculum:manage', plan.unitScope) // senão 403 PERMISSION_DENIED
```

- O `gate.canIn(user, permission, scope)` / `authorizeIn` verifica num scope
  explícito — o do recurso tocado, carregado no servidor, nunca um scope enviado
  pelo cliente. O `can()`, o `authorize()` e o `meta.can` percorrem da mesma
  forma os ascendentes do scope do pedido.
- O `scopeParents` é perguntado uma vez por scope por pedido (em cache no
  contexto do pedido). Devolve só scopes do mesmo tenant: a resposta é confiada.
  No máximo 32; os scopes globais são descartados, porque são consultados de
  qualquer forma.
- As escritas nunca se alargam: `assignRole(…, 'unit:faculty')` continua a cair
  exatamente nesse scope.
- O `gate.describeAccess(user, { scope })` reporta o que o `canIn()` honra lá —
  roles e concessões do scope e dos seus ascendentes — para uma interface que
  mostra as portas de uma unidade.

## Concessões temporárias e delegação

Dois mecanismos limitados no tempo assentam sobre as concessões permanentes.
Ambos são **opt-in** — cada um precisa do seu store ligado ao Gate (versões em
memória para dev/testes):

```ts
import {
  Gate, MemoryAccessStore, MemoryTemporaryGrantStore, MemoryDelegationStore,
} from '@basaltkit/permissions'

const gate = new Gate({
  store: new MemoryAccessStore(),
  temporaryGrants: new MemoryTemporaryGrantStore(),
  delegations: new MemoryDelegationStore(),
})
```

As **concessões temporárias** dão a um utilizador permissões extra até uma
expiração — acesso break-glass, uma tarefa limitada no tempo. As concessões
ativas juntam-se às permissões próprias do utilizador durante o check:

```ts
const grant = await gate.grantTemporarily('user-bob', ['deploys:approve'], {
  ttlMs: 60 * 60_000,          // or an absolute `expiresAt` (epoch ms)
  grantedBy: 'user-ada',       // optional audit fields
  reason: 'covering on-call',
})
// after expiry the grant is inert; revoke earlier via the store: store.revoke(grant.id)
```

Uma concessão temporária precisa de um prazo: o `grantTemporarily()` lança um
`TypeError` sem `ttlMs` nem `expiresAt` (antes escrevia uma concessão já
expirada), e recusa um prazo que não seja um instante finito no futuro —
`Infinity` é uma concessão permanente, por isso usa `grantToUser()` para isso.

A **delegação** permite a um utilizador agir com um subconjunto da autoridade
de *outro utilizador*:

```ts
await gate.delegate({
  from: 'user-ada',                // whose authority is lent
  to: 'user-bob',                  // who may act with it
  permissions: ['projects:*'],     // patterns; '*' = everything the delegator can do
  expiresAt: Date.now() + 86_400_000, // omit for open-ended
})
```

A autoridade delegada é limitada **no momento do check** pelo que o delegante
pode fazer *diretamente* — uma delegação nunca concede mais do que o delegante
tem *neste momento* (revoga o acesso da Ada e o acesso delegado do Bob morre
com ele), e as delegações não encadeiam (o Bob não pode re-delegar a autoridade
da Ada; um check através de uma delegação ignora as delegações recebidas pelo
próprio delegante).

O Gate não confia nos stores em nada disto: o que `activeFor()` / `activeTo()`
devolvem é verificado de novo contra o utilizador, o scope e o relógio do
próprio Gate (`now`), por isso um store durável que esqueça o filtro
`expires_at > ?` não consegue transformar uma concessão limitada no tempo numa
permanente.

Em produção, apoia ambos numa base de dados — os stores `Memory*` são por
processo, por isso uma concessão ou delegação morre com o processo e é invisível
às outras instâncias. O `@basaltkit/permissions-prisma` e o
`@basaltkit/permissions-sqlite` devolvem stores duráveis ao lado do access store
(ver [Persistência](/pt/guide/persistence)):

```ts
const p = prismaAccessStore(prisma) // ou sqliteAccessStore('./data/permissions.db')
permissionsPlugin({ store: p.store, temporaryGrants: p.temporaryGrants, delegations: p.delegations })
```

## O que posso fazer? — `GET /me/access`

O `accessRoutes()` acrescenta `GET /me/access`: os roles e as permissões de quem
pergunta, para que a interface esconda os controlos que devolveriam `403` — e
mostre os que abrem. Não é uma superfície de segurança (cada pedido continua a
ser decidido pelo Gate) e não tem `meta.auth`: um chamador anónimo recebe uma
resposta vazia, não um `401`.

```ts
fastifyPlugin({ routes: [...accessRoutes(), ...myRoutes] })
```

A resposta é o `gate.describeAccess(user)`, e cobre **todas as fontes que um
check respeita**: grants no tenant atual *e* no `GLOBAL_SCOPE` (mais o scope
global legado quando o `readLegacyGlobalScope` está ligado), o catálogo de roles
e as definições globais herdadas, concessões temporárias vivas, delegações vivas
— já reduzidas ao que o delegante tem — e o bypass `superAdmin`:

```json
{
  "roles": ["editor"],
  "permissions": ["billing:read", "docs:*", "reports:export"],
  "superAdmin": false,
  "grants": [
    { "permission": "docs:*", "source": "role", "scope": "acme", "role": "editor" },
    { "permission": "billing:read", "source": "direct", "scope": "@global" },
    { "permission": "reports:export", "source": "temporary", "scope": "acme", "id": "…", "expiresAt": 1767225600000 }
  ]
}
```

- `roles` — os que tem no scope atual ou globalmente (aquilo para que o `hasRole()` responde `true`);
- `permissions` — ordenadas e sem repetições; o `permitted(permissions, p)` do
  `@basaltkit/permissions/match` dá a mesma resposta que `gate.can(user, p)`.
  Um super admin recebe `'*'`;
- `grants` — a `source` de cada permissão (`'direct'`, `'role'`, `'temporary'`,
  `'delegation'`, `'super-admin'`), o `scope` onde vive, e `role`, `id`,
  `fromUserId`, `expiresAt` quando se aplicam. Uma permissão delegada expira no
  mais cedo entre o prazo da delegação e o da concessão temporária do delegante
  em que assenta. Volta a pedir antes do `expiresAt` mais próximo.

Antes do `@basaltkit/permissions` 4.0 a rota lia só os grants permanentes do
tenant atual, por isso um grant global, uma concessão temporária, uma delegação
ou o bypass de super admin abriam a porta no servidor enquanto o menu a
escondia.

## Quem tem? — consultas inversas

O inverso de `can()`: quem passaria uma verificação. Para um aviso ("avisar
todos os que aprovam facturas"), um ecrã de administração ou uma guarda como
"uma equipa nunca perde o último dono".

```ts
const approvers = await gate.usersWithPermission('invoices:approve')
const owners = await gate.usersWithRole('owner', { scope: tenantId })
```

- `usersWithPermission(permission, { scope? })` — todos os utilizadores cujas
  concessões permanentes (directas, por papel, com o `roleCatalog` e as
  definições globais herdadas), concessões temporárias activas ou delegações
  activas satisfazem a permissão. Os wildcards funcionam como em `can()`, e
  cada candidato é confirmado com as mesmas regras de `can()`: a lista e a
  verificação nunca discordam.
- `usersWithRole(role, { scope? })` — quem tem um papel. Prefira a forma por
  permissão quando a pergunta é o que as pessoas podem *fazer*: um papel não
  diz nada sobre concessões temporárias nem delegações.
- As duas lêem o scope indicado (por omissão, o actual) **e** o scope global,
  como uma verificação — nunca outro tenant.
- Fora da lista: o callback `superAdmin` (não se consegue enumerar) e as
  políticas (decidem por recurso).

Precisam do `listUsers(scope, { role? })` do store, que os stores em memória,
Prisma (`@basaltkit/permissions-prisma`) e SQLite implementam. Um store próprio
sem ele continua a servir todas as verificações; só as consultas inversas
falham, a dizer que método falta. Lêem todos os titulares de concessões dos
scopes envolvidos: bom para avisos e ecrãs de administração, não para um
caminho quente.

## Referência de opções

O `permissionsPlugin(options)` recebe as mesmas opções que `new Gate(options)`:

| Opção | Tipo | Omissão | Propósito |
| --- | --- | --- | --- |
| `store` | `AccessStore` | — (obrigatória) | Onde vivem roles/permissões — a tua base de dados em produção |
| `superAdmin` | `(user) => boolean \| Promise<boolean>` | — | Curto-circuita **todos** os checks para `true` quando devolve `true` (o `Gate::before` do Laravel). Não é um role: o `hasRole()` continua a responder sobre a posse; o `isSuperAdmin(user)` pergunta pelo bypass |
| `scope` | `() => string` | `ctx().tenant.id` ?? `GLOBAL_SCOPE` | Scope atual; os checks consultam-no mais o `GLOBAL_SCOPE` |
| `policies` | `Policy[]` | `[]` | Políticas de recurso registadas à partida (o mesmo que chamar `gate.register`), com os seus [`filters`](#as-politicas-decidem-um-objeto-nao-uma-lista) de lista |
| `temporaryGrants` | `TemporaryGrantStore` | desligado | Ativa `grantTemporarily()` |
| `delegations` | `DelegationStore` | desligado | Ativa `delegate()` |
| `now` | `() => number` | `Date.now` | Relógio injetável (testes) |
| `requestMemo` | `boolean` | `true` | Lembrar as concessões de cada utilizador até ao fim do request HTTP, para que o guard e todos os checks do handler leiam o store uma vez por utilizador e scope. Vê [Checks dentro de um request](#checks-within-one-request) |
| `onMissingPolicy` | `'error' \| 'rbac'` | `'error'` | O que `can(user, perm, resource)` faz quando nenhum check de política corresponde a `resource:action`: `'error'` lança `MissingPolicyError` (falha fechada), `'rbac'` volta às strings de permissão concedidas. Decide também se um requisito de recurso sem política recusa o boot |
| `resourceNotFound` | `'not-found' \| 'deny'` | `'not-found'` | Só no plugin. O que um [requisito de recurso](#politicas-no-guard-requisitos-de-recurso) responde quando o loader não encontra nada: `404 RESOURCE_NOT_FOUND` ou um `403 PERMISSION_DENIED` auditado |
| `scopeParents` | `(scope) => string[] \| Promise<string[]>` | — | Ascendentes de um scope, do mais próximo; as verificações consultam também as concessões deles. Vê [Scopes hierárquicos](#scope-parents) |
| `roleCatalog` | `Record<string, string[]>` | — | Role → permissões definido em código, válido em todos os scopes; um role só as concede no scope onde é detido. Vê [Um catálogo de roles para todos os tenants](#um-catalogo-de-roles-para-todos-os-tenants) |
| `inheritGlobalRolePermissions` | `boolean \| string[]` | `false` | Um role detido num tenant resolve também as permissões da sua definição em `GLOBAL_SCOPE` (só nesse tenant); uma lista limita-o a esses roles |
| `readLegacyGlobalScope` | `boolean` | `false` | Ler também as linhas do scope global anterior à 1.5 (`'global'`) como globais. Ajuda de transição — vê [O scope global não pode ser um tenant](#o-scope-global-nao-pode-ser-um-tenant) |
| `hooks` | `HookBus` | o bus da app (plugin) | Onde os hooks `permission:*` são emitidos |
| `allowGlobalWrites` | `boolean` | `false` | Deixar uma escrita sem scope fora de um tenant cair em `GLOBAL_SCOPE` mesmo com a tenancy ativa. Vê [As escritas precisam de um tenant](#as-escritas-precisam-de-um-tenant-ou-de-um-scope-explicito) |
| `tenancyActive` | `() => boolean` | o marcador `tenancy:active` (plugin); `false` (`new Gate`) | Se a app é multi-tenant — decide se as escritas sem scope fora de um tenant falham fechadas |

O plugin regista o Gate sob o token `GATE`, adiciona o guard do `meta.can` e a
sua verificação de visibilidade sem efeitos secundários (`http:route-visibility`),
valida os requisitos de recurso no boot (`http:meta-validators`), e reclama a
chave `can` no check de guarded-meta que os adapters fazem no boot.

`definePolicy(resource, checks, { filters })` recebe a forma de lista dos checks
como terceiro argumento (ação → `(user) => where | true | false`, cada chave
emparelhada com um check), e `gate.listFilter<TWhere>(user, 'recurso:ação')`
devolve-a como um `ListFilter` — `{ kind: 'unrestricted' }`, `{ kind: 'none' }`
ou `{ kind: 'where', where }`. Vê
[As políticas decidem um objeto, não uma lista](#as-politicas-decidem-um-objeto-nao-uma-lista).

### Checks dentro de um request {#checks-within-one-request}

Um guard `meta.can` e algumas chamadas a `gate.can()` no handler liam do store
as permissões, os roles e as permissões de cada role do utilizador em **cada**
check. Com um store em base de dados são dezenas de queries por request. Dentro
de um request HTTP, o Gate lê-as agora uma vez por utilizador e scope e
reutiliza-as até ao fim desse request:

- **Só por request.** O memo pertence ao contexto do próprio request. Nada é
  partilhado entre requests, utilizadores, scopes ou tenants; jobs de filas,
  comandos da CLI e blocos `tenancy.run()` leem o store em cada check, como
  antes.
- **As escritas feitas pelo Gate são vistas de imediato.** `assignRole`,
  `removeRole`, `grantToRole`, `revokeFromRole`, `syncRole`, `grantToUser`,
  `grantTemporarily` e `delegate` limpam o memo, também quando falham a meio.
- **As escritas feitas noutro lado são vistas a partir do request seguinte.**
  Isso inclui outro request, outro processo ou uma escrita directa no store. Se
  o mesmo request tiver de ver uma dessas escritas, chama
  `gate.clearRequestCache()` a seguir a ela. Um request que fica aberto (SSE, um
  upload longo) reutiliza uma leitura durante no máximo 5 segundos.
- **As concessões temporárias e as delegações são sempre lidas de novo**, por
  isso uma que expira a meio do request deixa de contar de imediato.

`requestMemo: false` desliga-o (cada check lê o store).

## Hooks — o rasto de auditoria

O Gate emite hooks `permission:*`, que o `auditPlugin` captura por omissão:

| Hook | Payload | Quando |
| --- | --- | --- |
| `permission:denied` | `{ userId, permission, scope }` | O `authorize()`, uma rota com `meta.can` ou uma audiência recusou o chamador |
| `permission:role_assigned` / `permission:role_removed` | `{ userId, role, scope }` | `gate.assignRole()` / `gate.removeRole()` |
| `permission:granted` | `{ role?, userId?, permissions, scope, expiresAt? }` | `gate.grantToRole()`, `gate.grantToUser()`, `gate.grantTemporarily()` |
| `permission:revoked` | `{ role, permissions, scope }` | `gate.revokeFromRole()`, `gate.syncRole()` |
| `permission:delegated` | `{ fromUserId, toUserId, permissions, scope, expiresAt? }` | `gate.delegate()` |

Altera as concessões através do Gate (`gate.assignRole(userId, role, scope?)`, …)
e não do store: escritas feitas diretamente no `AccessStore` não deixam rasto.

## Modos de falha e troubleshooting

| Erro | Código | HTTP | Quando |
| --- | --- | --- | --- |
| `PermissionDeniedError` | `PERMISSION_DENIED` | 403 | O check falhou — nada concede a permissão no scope atual nem no global |
| `AuthRequiredGuardError` | `AUTH_REQUIRED` | 401 | Uma rota com `meta.can` foi chamada sem utilizador autenticado no contexto (ou com um utilizador sem `id` de texto não vazio); também `can`/`authorize`/`hasRole` com esse utilizador |
| `ScopeRequiredError` | `PERMISSION_SCOPE_REQUIRED` | 400 | Uma escrita de concessões sem `scope`, sem tenant no contexto e com a tenancy ativa — passa o scope (ou `GLOBAL_SCOPE`) explicitamente |
| `InvalidCanMetaError` | `PERMISSION_META_INVALID` | 500 | O `meta.can` tem uma forma não aplicável (`true`, um número, um array vazio, uma entrada malformada) — falha fechada em cada pedido |
| `ResourceNotFoundError` | `RESOURCE_NOT_FOUND` | 404 | O loader de um requisito de recurso devolveu `null`/`undefined` (a menos que `notFound: 'deny'`) |
| `CanResourceUnavailableError` | `PERMISSION_RESOURCE_UNAVAILABLE` | 500 | `canResource()` chamado onde o guard não carregou recurso nenhum (ou vários, sem indicar a permissão) |
| `InvalidRouteMetaError` | `HTTP_INVALID_ROUTE_META` | boot | Um requisito de recurso está malformado, ou nenhuma política decide a sua permissão (com `onMissingPolicy: 'error'`) |
| `ReservedScopeError` | `PERMISSION_SCOPE_RESERVED` | 403 | O id de tenant do pedido é um scope reservado (`'@global'` ou `'global'`), ou o tenant não tem id utilizável |
| `MissingPolicyError` | `PERMISSION_POLICY_MISSING` | 500 | O `can`/`authorize` recebeu um recurso mas nenhum check de política corresponde a `resource:action` — a regra ABAC que pretendias seria saltada |
| `MissingPolicyFilterError` | `PERMISSION_FILTER_MISSING` | 500 | O `gate.listFilter(user, 'resource:action')` não encontrou filtro de lista para exatamente essa permissão — nunca responde a partir do RBAC nem do `onMissingPolicy` |
| `UnguardedRouteMetaError` | `HTTP_UNGUARDED_ROUTE_META` | boot | Uma rota declara `meta.can` (ou `auth`/`teamRole`/`scopes`/`subscribed`/`feature`) e nenhum guard registado reclama essa chave |

- **`PERMISSION_DENIED` para um utilizador que "tem o role"** — verifica o
  *scope*: um role atribuído no tenant `acme` não se aplica em `globex` nem
  globalmente. Atribui em `GLOBAL_SCOPE` para staff cross-tenant. Se o *role* é
  por tenant (teams) mas as permissões só foram concedidas em `GLOBAL_SCOPE`,
  usa `roleCatalog` ou `inheritGlobalRolePermissions` — vê
  [Um catálogo de roles para todos os tenants](#um-catalogo-de-roles-para-todos-os-tenants).
- **`PERMISSION_POLICY_MISSING` depois de um upgrade** — essa chamada
  `can(user, perm, resource)` já estava a responder silenciosamente a partir do
  RBAC. Confere a escrita das duas metades de `resource:action` contra o
  `definePolicy`, regista o check em falta, ou — se aquela chamada é mesmo RBAC
  simples — deixa de passar o recurso. `onMissingPolicy: 'rbac'` repõe o
  comportamento antigo por completo.
- **`PERMISSION_FILTER_MISSING` numa listagem** — a política tem um check para
  essa ação mas não tem a forma de lista. Acrescenta `filters: { <ação>: (user) => … }`
  como terceiro argumento do seu `definePolicy`, ao lado do check, ou corrige a
  escrita de `resource:action` (o erro lista os filtros registados). Não há
  fallback de propósito: responder "unrestricted" listaria todas as linhas.
- **Um check de política parece ignorado** — a política só corre quando um
  *recurso* é passado a `can`/`authorize`; `can(user, 'project:update')` sem
  recurso — e um `meta.can: 'project:update'` simples — é RBAC puro por design e
  nunca consulta uma política. Declara o recurso na rota
  ([Políticas no guard](#politicas-no-guard-requisitos-de-recurso)).
- **`HTTP_UNGUARDED_ROUTE_META` no boot** — regista o `permissionsPlugin` ou,
  se a autorização acontece genuinamente numa edge exterior, opta por sair
  explicitamente com a opção do adapter `allowUnguardedMeta: true` (ou
  `['can']`). Vê o [guia de adapters](/pt/guide/adapters) e o
  [guia de segurança](/pt/guide/security).
