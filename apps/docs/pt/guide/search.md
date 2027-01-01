# Pesquisa

O `@basaltkit/search` dá à tua app pesquisa full-text que é **restrita ao tenant
por construção** — cada query é forçada ao tenant de quem a faz, por isso os
resultados nunca vazam entre tenants. Numa app sem `tenancyPlugin` não há tenant
a que delimitar: o `tenantId` passa a opcional no `index()` e no `search()`, e
ambos resolvem para um único âmbito interno, `SINGLE_TENANT_SCOPE` (`'@single'` —
fora da gramática de ids de tenant, logo nenhum tenant pode receber esses
documentos), por isso concordam sempre (vê [Para além do SaaS](/pt/guide/beyond-saas)). Traz um driver em memória para dev/testes e
um driver Meilisearch para produção, atrás de uma única API; os pacotes de driver
separados [Postgres](#ja-estas-em-postgres) e [Elasticsearch / OpenSearch](#elasticsearch-opensearch)
encaixam no mesmo ponto.

Dentro de um contexto de tenant, o tenant do contexto é o que vale: um `tenantId`
passado a `search()`, `remove()`, ou num documento dado a `index()`/`bulk()`, tem
de nomear esse tenant, e qualquer outro valor lança `SearchTenantMismatchError`
(`403 SEARCH_TENANT_MISMATCH`) — por isso reencaminhar o `?tenantId=` de um
cliente nunca alarga uma query nem planta um documento noutro tenant. Fora de um
contexto de tenant (jobs, CLI) o valor explícito escolhe o tenant. O `reindex()`
segue a mesma regra para *o que reconstrói* — dentro de um contexto de tenant, só
esse tenant — mas mantém o tenant que cada regra de sincronização mapeia para
*cada linha*: nunca o tira do contexto, por isso uma regra cujo `document` omite
o `tenantId` é recusada (`TenantRequiredError`) sempre que possa existir um
tenant. Um id de tenant igual a `SINGLE_TENANT_SCOPE` —
vindo do contexto, de um argumento, de um documento ou de uma linha do
`reindex()` — é recusado com `SearchTenantReservedError`
(`400 SEARCH_TENANT_RESERVED`).

::: warning Atualizar índices single-tenant
Antes do `@basaltkit/search` 2.0 o âmbito single-tenant era `'default'` — um id
de tenant válido, logo um tenant chamado `default` encontrava, substituía e
removia os documentos single-tenant. O índice é um dado derivado: reconstrói-o
uma vez (`search.reindex(nome)` para regras com `backfill`, ou volta a correr a
tua indexação). Com o `@basaltkit/search-postgres` podes mudar a chave no sítio:
`UPDATE basalt_search SET tenant_id = '@single', document = jsonb_set(document, '{tenantId}', '"@single"') WHERE tenant_id = 'default'`.
O Meilisearch e o Elasticsearch derivam a chave primária do tenant, por isso aí
só a reconstrução funciona. Salta este passo se `default` alguma vez foi um
tenant real.
:::

[[toc]]

## Configuração

```ts
import { createApp } from '@basaltkit/core'
import { searchPlugin, SEARCH, defineIndex } from '@basaltkit/search'

const app = await createApp({
  plugins: [
    searchPlugin({
      indexes: [defineIndex({ name: 'notes', fields: ['title', 'body'], filterable: ['folder'] })],
    }),
  ],
}).boot()

const search = app.container.get(SEARCH)
```

`defineIndex` declara que campos são pesquisáveis (`fields`) e quais podem ser
filtrados (`filterable`); `tenantId` é sempre filtrável.

## Indexar e consultar

```ts
// indexar — o documento carrega o seu id e tenantId
await search.index('notes', { id: '1', tenantId: 'acme', title: 'Hello world', body: 'first note', folder: 'inbox' })

// consultar — tenant vindo das opções, ou do contexto do pedido
const result = await search.search('notes', 'hello', { tenantId: 'acme', filters: { folder: 'inbox' } })
result.hits // [{ id, score, document }] — mais relevantes primeiro
result.total
```

Dentro de um pedido, o tenant vem de `ctx().tenant` automaticamente:

```ts
import { z } from 'zod'
import { route } from '@basaltkit/fastify'
import { SEARCH } from '@basaltkit/search'
import { app } from './app.js'

const search = app.container.get(SEARCH)

export const searchNotes = route({
  method: 'GET',
  url: '/search',
  query: z.object({ q: z.string() }),
  handler: ({ query }) => search.search('notes', query.q), // tenant implícito
})
```

Se nenhum tenant puder ser determinado, `search`/`remove` lançam
`TenantRequiredError`.

Para semear um índice (backfill, migração), `bulk` faz upsert de vários
documentos de uma só vez — cada um continua a carregar o seu próprio `tenantId`:

```ts
await search.bulk('notes', [
  { id: '1', tenantId: 'acme', title: 'Hello world', body: 'first note' },
  { id: '2', tenantId: 'acme', title: 'Release plan', body: 'ship it' },
])
```

## Relevância (driver em memória)

O `MemorySearchDriver` tokeniza os campos pesquisáveis e pontua por **frequência
de termos** com **correspondência por prefixo** (`qui` corresponde a `quick`).
Exige que cada termo da query corresponda (semântica **AND**) e pesquisa apenas
os campos declarados. É determinístico e sem dependências — ideal para dev e
testes. A relevância de produção (tolerância a erros, stemming) é trabalho do
driver Meilisearch.

Uma query só lê os documentos do seu tenant: o driver mantém separados os
documentos de cada tenant, e o respectivo vocabulário. Cada documento é
tokenizado uma vez, pela primeira query que precisa dele, e os tokens ficam
guardados até o documento ser reindexado ou removido (ou os campos pesquisáveis
do índice mudarem); por isso a primeira query depois de um arranque custa mais
do que as seguintes. Trata um documento indexado como imutável: para mudar o que
ele encontra, indexa-o de novo; editar o objecto no lugar não actualiza os
tokens.

## Manter o índice sincronizado

Liga hooks de domínio ao índice e ele mantém-se sozinho:

```ts
import { searchPlugin, defineIndex, syncRule } from '@basaltkit/search'

searchPlugin({
  indexes: [defineIndex({ name: 'notes', fields: ['title', 'body'] })],
  sync: [
    syncRule({ hook: 'note:created', index: 'notes',
      document: (p) => ({ id: p.note.id, tenantId: p.tenantId, title: p.note.title, body: p.note.body }) }),
    syncRule({ hook: 'note:updated', index: 'notes',
      document: (p) => ({ id: p.note.id, tenantId: p.tenantId, title: p.note.title, body: p.note.body }) }),
    syncRule({ hook: 'note:deleted', index: 'notes',
      remove: (p) => ({ tenantId: p.tenantId, id: p.noteId }) }),
  ],
})
```

O `document` faz upsert de um documento (no create/update); o `remove` apaga um.
Devolve `null` para saltar um evento.

### Emitir o hook no teu código

O `sync` apenas *reage* — algo tem de **emitir** o hook no `HookBus` do core.
Passa-o ao teu serviço (os plugins recebem-no no `register`/`boot`) e emite
depois da escrita:

```ts
// post.plugin.ts — passar o HookBus ao serviço
register({ container, hooks }) {
  container.singleton(POST_SERVICE, (c) => new PostService(c.get(POST_REPOSITORY), hooks))
}

// post.service.ts — emitir depois de persistir
async create(input) {
  const post = await this.repository.create(input)
  await this.hooks.emit('post:created', { tenantId: ctx().tenant?.id ?? 'demo', id: post.id, name: post.name })
  return post
}
```

### Tipar os payloads dos hooks

O `BasaltHooks` tem uma index signature (`[hook: string]: unknown`), por isso um
hook funciona em runtime **sem** o declarar. Mas então o payload é `unknown`, e os
mappers `document` / `remove` não verificam tipos (`p.id` dá erro). Declara os
payloads uma vez — em qualquer ficheiro que entre na compilação — para teres
segurança de tipos total no `emit` e no `syncRule`:

```ts
declare module '@basaltkit/core' {
  interface BasaltHooks {
    'post:created': { tenantId: string; id: string; name: string }
    'post:updated': { tenantId: string; id: string; name: string }
    'post:deleted': { tenantId: string; id: string }
  }
}
```

::: tip Não é obrigatória para correr
A declaração não é necessária para o código funcionar — é o que torna o `emit()` e
os mappers do `syncRule` type-safe. Sem ela, o payload é `unknown` (terias de fazer
cast, ou anotar cada mapper à mão).
:::

## Quem pode ver um resultado

Um driver filtra pelos campos que declaraste `filterable`, e mais nada. Num
produto onde a visibilidade depende de uma policy — um caso confidencial só é
visível a quem está atribuído —, isso deixa a pesquisa como a única superfície
sem resposta.

```ts
const pagina = await search.search('matters', q, {
  limit: 20,
  authorize: async (hits) => {
    const linhas = await matters.findMany({ id: { in: hits.map((h) => h.id) } })
    const permitidos = new Set(
      (await Promise.all(linhas.map(async (m) => ((await gate.can(user, 'matter:read', m)) ? m.id : null))))
        .filter(Boolean),
    )
    return hits.filter((h) => permitidos.has(h.id))
  },
})
```

::: danger Não ponhas a ACL no índice
Copiar `assigneeIds` e `confidential` para dentro do documento e filtrar lá é
mais rápido, e faz do índice uma **segunda cópia de uma regra de acesso**. Tira
alguém de um caso confidencial: a base muda, o índice não, e a pesquisa continua
a mostrar-lhe o caso até alguém reindexar.

Um índice desatualizado dá um resultado velho. Uma ACL desatualizada dá um
acesso indevido.
:::

O gancho corre depois do driver, e é isso que permite ao pacote continuar a
pedir até a tua página estar cheia — o que não consegues fazer de fora sem
adivinhar um fator de sobra. O `offset` conta resultados autorizados, portanto a
página dois continua onde a um acabou.

| Opção | O que faz |
| --- | --- |
| `authorize` | Devolve os resultados que quem chama pode ver, pela ordem dada. Não pode reordenar — a relevância é decisão do driver |
| `maxScan` | Quantas linhas do driver uma pesquisa pode percorrer antes de desistir. Por omissão: 20 páginas, mínimo 200, com o tecto de `searchPlugin({ maxScan })` (por omissão `10000`); um valor por chamada acima dele lança `SearchPaginationError` |
| `totalExact` *(no resultado)* | Se o `total` é toda a verdade. O total de um driver conta linhas que quem chama pode não ver, e mostrá-lo poria «42 resultados» por cima de três linhas |

Quem não usa o gancho fica na mesma: uma chamada ao driver, o mesmo comportamento.

O `authorize` é a ferramenta para resultados do motor. Para listagens e contagens
na base de dados, pede antes à política a sua forma de lista — vê
[As políticas decidem um objeto, não uma lista](/pt/guide/authorization#as-politicas-decidem-um-objeto-nao-uma-lista).

## Pesquisar dentro dos documentos

Para encontrar uma palavra dentro de um PDF ou Word carregado, indexa o texto
dele. O [`@basaltkit/text-extract`](/reference/packages/text-extract) lê PDF
(com o peer opcional `unpdf`, numa thread à parte), DOCX, ODT, RTF e texto.
Devolve o texto página a página, ou em trechos de cerca de 3000 caracteres:

```ts
import { extractText } from '@basaltkit/text-extract'

const { content } = await files.download(file.id)
const text = await extractText({ content, contentType: file.contentType, name: file.name })
if (text.status === 'extracted') {
  await search.bulk('documents', text.parts.map((part) => ({ id: `${file.id}:${part.number}`, fileId: file.id, text: part.text })))
}
```

Corre-o num job, e não no pedido do upload: um PDF de 2000 páginas leva
segundos. O `extractText` nunca lança com um ficheiro que não consegue ler.
Devolve um estado (`no_text` para uma digitalização que precisa de OCR,
`too_large`, `failed`…) para a UI mostrar.

## Reconstruir um índice

Uma regra alimentada por eventos só conhece o que foi criado depois de a regra
existir. Acrescenta pesquisa a dados que já tens e ficas com uma caixa que
devolve vazio para tudo o que é antigo — e um resultado vazio é indistinguível
de «não existe».

Dá um `backfill` à regra e a mesma declaração serve nos dois sentidos:

```ts
syncRule({
  hook: 'matter:opened',
  index: 'matters',
  document: ({ matter }) => ({ id: matter.id, tenantId: matter.tenantId, number: matter.number }),
  backfill: async function* () {
    for (let pagina = 0; ; pagina++) {
      const linhas = await matters.page(pagina, 500)
      if (linhas.length === 0) return
      yield linhas.map((matter) => ({ matter }))   // o mesmo payload que o hook leva
    }
  },
})

await search.reindex('matters', { all: true })       // todos os tenants, a partir de um job ou da CLI
await tenancy.forEach(() => search.reindex('matters')) // um tenant de cada vez
```

O `backfill` produz **payloads do hook**, não linhas, portanto uma só função
`document` serve os dois caminhos. Um segundo mapeamento escrito à mão é a
divergência que isto evita: deixa-o discordar e a mesma pesquisa passa a dar
coisas diferentes consoante o registo seja anterior ou posterior à última
reconstrução.

Cada linha é mapeada e validada **antes** de o índice ser limpo, por isso uma
reconstrução que ia falhar deixa o índice antigo no lugar em vez de um índice
vazio. Isso custa duas passagens pelo `backfill` (a memória fica limitada a uma
página); linhas que mudem entre as passagens ainda podem falhar a segunda —
nesse caso volta a correr o `reindex()`. Depois o âmbito é limpo, e não
acrescentado — uma reconstrução que acrescenta deixa documentos de registos que
já não existem — e um índice cujas regras não tenham `backfill` lança, em vez de
reportar uma reconstrução que não fez nada.

### O que uma reconstrução limpa

Uma reconstrução limpa antes de escrever, por isso o seu alcance nunca é
adivinhado:

| Onde / como | Limpa | Escreve |
| --- | --- | --- |
| Dentro de um contexto de tenant (pedido, `tenancy.run`, `tenancy.forEach`), ou `{ tenantId }` | Só os documentos desse tenant | As linhas mapeadas para esse tenant; as dos outros tenants são ignoradas |
| `{ all: true }`, fora de um contexto de tenant | O índice inteiro | Todas as linhas — o `backfill` tem de devolver os registos de todos os tenants |
| Sem opção, sem contexto de tenant, tenancy registado | Recusado — `SearchReindexScopeError` (`400 SEARCH_REINDEX_SCOPE`) | — |
| Sem opção, app single-tenant | O índice inteiro | Todas as linhas |

Reconstruir um tenant de cada vez é portanto seguro, e é o caminho com um
`backfill` de base de dados por tenant: dentro de `tenancy.run(id, …)` (ou
`tenancy.forEach`) o `db()` do backfill é a base de dados desse tenant, e os
documentos dos outros tenants ficam onde estão. `{ all: true }` dentro de um
contexto de tenant, e um `tenantId` que nomeie outro tenant que não o do
contexto, são recusados (`SearchReindexScopeError`, `SearchTenantMismatchError`).

Uma reconstrução com âmbito limpa através do `clearTenant(index, tenantId)` do
driver, que todos os drivers incluídos implementam (delete-by-filter no
Meilisearch, `DELETE … WHERE tenant_id` no Postgres, `_delete_by_query` no
Elasticsearch). Um driver próprio sem ele recebe `SearchDriverCapabilityError`
(`501 SEARCH_DRIVER_UNSUPPORTED`) antes de qualquer leitura ou limpeza — nunca
um recurso ao `clear()`, que apagaria todos os tenants.

Numa app multi-tenant o `document` tem de devolver o `tenantId`, com ou sem
âmbito: o tenant de uma linha nunca vem do contexto, porque um backfill sobre
uma tabela partilhada arquivaria as linhas de todos os tenants nele. Uma linha
sem ele lança `TenantRequiredError` sempre que o `@basaltkit/tenancy` está
registado, a reconstrução corre dentro de um contexto de tenant, ou tem âmbito.
Só uma app single-tenant sem tenant no contexto arquiva linhas sem tenant em
`SINGLE_TENANT_SCOPE`.

## Produção com Meilisearch

```ts
import { searchPlugin, MeilisearchDriver, defineIndex } from '@basaltkit/search'

searchPlugin({
  driver: new MeilisearchDriver({ host: process.env.MEILI_HOST!, apiKey: process.env.MEILI_KEY }),
  indexes: [defineIndex({ name: 'notes', fields: ['title', 'body'], filterable: ['folder'] })],
})
```

O driver fala diretamente com a API REST do Meilisearch (sem SDK). Cada documento
recebe uma chave primária composta para que os ids nunca colidam entre tenants, e
**cada pesquisa é restringida com um filtro `tenantId`** — a mesma garantia de
isolamento do driver em memória. Os teus campos `filterable` são declarados
automaticamente como atributos filtráveis do Meilisearch.

## Já estás em Postgres?

Se preferires não correr um serviço de pesquisa separado, o
`@basaltkit/search-postgres` usa a pesquisa full-text nativa do Postgres
(`tsvector` / `ts_rank`) — traz o teu cliente `pg`:

```ts
import { PostgresSearchDriver } from '@basaltkit/search-postgres'
searchPlugin({ driver: new PostgresSearchDriver({ client: pgPool }), indexes: [/* … */] })
```

Cria uma tabela com índice GIN para todos os índices, alimenta os campos
pesquisáveis para `to_tsvector`, ordena com `ts_rank` e restringe cada query ao
tenant — a mesma garantia de isolamento, sem infraestrutura adicional.

A `table` pode ser qualificada com schema (`table: 'app.search'`); o índice GIN
é nomeado com o separador achatado (`app_search_tsv_idx`), porque o Postgres não
permite um nome de índice qualificado com schema. Continua a ficar no schema da
própria tabela.

### Um índice no schema de cada tenant: `registerIndexes: 'per-tenant'`

Com schema por tenant, a tabela de pesquisa pode viver no schema de cada
tenant. Dá ao driver um cliente que corre no `db()` do pedido, e o isolamento
passa a vir da ligação em vez de um filtro `tenant_id`. Os índices têm então de
ser registados no contexto de cada tenant, e não uma vez no arranque, onde não
há tenant:

```ts
searchPlugin({ driver, indexes: [PARTIES, DOCUMENTS], registerIndexes: 'per-tenant' })
```

Nada é registado no arranque. Os índices de um tenant são registados no
contexto dele na primeira vez que usa a pesquisa no processo (`index`, `bulk`,
`remove`, `search`, `reindex`). Uma falha volta a ser tentada na chamada
seguinte. Para o fazer à cabeça, por exemplo quando um tenant é criado, chama
`search.registerIndexes()` dentro de `tenancy.run(id, …)`.

### Com row-level security, acrescenta `searchFunction`

Se a tabela de pesquisa estiver protegida por RLS do Postgres (`rlsPolicySql`,
`tenancyExtension({ rls: true })`), **o índice GIN deixa de ser usado em
silêncio**: `@@` não é um operador `LEAKPROOF`, por isso nunca pode ser avaliado
antes da política de segurança de linha, e cada pesquisa passa a ser uma
varredura sequencial sobre os documentos de todos os tenants (medido: 14,7 ms em
vez de 1,9 ms em 30 200 documentos, e cresce com o corpus).

Gera uma função de pesquisa `SECURITY DEFINER` com âmbito de tenant através do
`rlsSearchFunctionSql` do `@basaltkit/prisma` e aponta o driver para ela:

```ts
new PostgresSearchDriver({ client: pgPool, searchFunction: 'basalt_search_scoped' })
```

A função não recebe nenhum parâmetro de tenant — lê o mesmo `current_setting(…)`
que a política lê, por isso um tenant por definir não devolve linhas. **Não**
recorras a `ALTER FUNCTION … LEAKPROOF`: isso enfraquece a regra em toda a base
de dados. Receita completa e planos no
[guia de segurança](/pt/guide/security#_3-o-scoping-automatico-de-tenant-cobre-o-orm-—-nao-sql-bruto-nem-escalares-de-chave-estrangeira) e no
[README do `@basaltkit/search-postgres`](https://github.com/basaltkit/basalt/tree/main/packages/search-postgres#row-level-security-the-gin-index-trap).

## Elasticsearch / OpenSearch

Para relevância em grande escala, o `@basaltkit/search-elasticsearch` aponta
diretamente à API REST do Elasticsearch 8.x / OpenSearch 2.x (sem SDK), com um
`fetch` injetável:

```ts
import { ElasticsearchDriver } from '@basaltkit/search-elasticsearch'

searchPlugin({
  driver: new ElasticsearchDriver({ node: process.env.ES_NODE!, apiKey: process.env.ES_API_KEY }),
  indexes: [defineIndex({ name: 'notes', fields: ['title', 'body'], filterable: ['folder'] })],
})
```

`register` mapeia os campos pesquisáveis como `text` (com um sub-campo
`.keyword`) e os campos filtráveis como `keyword`; `search` usa `multi_match` com
um `track_total_hits` exato. Os documentos recebem um id composto
`<tenantId>:<id>` — com **cada segmento percent-encoded**, para que um `:` dentro
de um id de tenant ou de documento não faça o tenant `a:b` + id `c` colidir com o
tenant `a` + id `b:c` — e **cada pesquisa carrega um filtro `tenantId`
obrigatório**, a mesma garantia de isolamento de qualquer outro driver. Ids
simples de UUID/slug não são alterados pela codificação. O corpo do bulk leva
esse id tal e qual e o caminho `/_doc/<id>` codifica-o mais uma vez (o ES
descodifica os segmentos do caminho), por isso `index()`, `bulk()` e `remove()`
endereçam sempre o mesmo documento.

::: warning Aviso: password vs API key
`username` + `password` usam **Basic auth** HTTP. `apiKey` envia o header
`Authorization: ApiKey <key>` e espera uma **API key** de
`POST /_security/api_key` — não a password do teu utilizador. Passar a password
como `apiKey` devolve `401`.
:::

## Testar a tua ligação ao Elasticsearch

Antes (ou depois) de a ligar à tua app, confirma que o cluster e as credenciais
funcionam de ponta a ponta.

**1. Ping ao cluster** — está acessível e as credenciais são válidas?

```bash
curl -u elastic:$ELASTICSEARCH_PASSWORD http://localhost:9200     # Basic auth
curl -H "Authorization: ApiKey $ES_API_KEY" http://localhost:9200 # ou uma API key
```

Um corpo JSON com `version.number` significa que entraste. Um
`401 security_exception` significa que as credenciais estão erradas.

**2. Smoke-test ao driver** — indexa um documento descartável, pesquisa-o,
verifica o isolamento por tenant e depois limpa. Guarda como `smoke.mjs` e corre
`node --env-file=.env smoke.mjs`:

```ts
import { ElasticsearchDriver } from '@basaltkit/search-elasticsearch'

const driver = new ElasticsearchDriver({
  node: process.env.ELASTICSEARCH_URL,
  username: process.env.ELASTICSEARCH_USERNAME, // ou apiKey: process.env.ES_API_KEY
  password: process.env.ELASTICSEARCH_PASSWORD,
  refresh: 'wait_for', // torna as escritas visíveis de imediato (apenas testes)
})

const INDEX = 'basalt_smoke_test'
await driver.register({ name: INDEX, fields: ['title'], filterable: [] })
await driver.index(INDEX, { id: '1', tenantId: 'demo', title: 'Hello Basalt' })

const found = await driver.search(INDEX, { tenantId: 'demo', q: 'hello' })
console.log('found:', found.total, found.hits[0]?.document.title) // → 1 'Hello Basalt'

const other = await driver.search(INDEX, { tenantId: 'other', q: 'hello' })
console.log('other tenant sees:', other.total) // → 0  (o isolamento mantém-se)

await driver.clear(INDEX) // não deixar rasto
```

Ver `found: 1 'Hello Basalt'` e `other tenant sees: 0` confirma que a indexação,
a relevância e o isolamento por tenant funcionam todos contra o teu cluster.

**3. Na app** — `searchPlugin` chama `register` para cada índice no arranque, por
isso uma ligação má ou credenciais más **falham logo no arranque**. Se a app
arrancar, a ligação está boa; depois é só chamar a tua rota de pesquisa.

## Filtros e paginação

```ts
await search.search('notes', 'report', {
  tenantId: 'acme',
  filters: { folder: 'work' },        // correspondência exata; um array significa "qualquer um de"
  limit: 20,
  offset: 40,
})
```

Ambos costumam vir de uma query string, por isso o `search()` valida-os antes de
correr qualquer driver e lança um `400` em vez de os reencaminhar:

- `limit`/`offset` têm de ser inteiros não negativos, o `limit` no máximo
  `maxLimit` (por omissão `1000`) e o `offset` no máximo `maxOffset` (por omissão
  `10000` — a janela que o Elasticsearch impõe de qualquer forma; para lá dela,
  estreita com um filtro) — ambos configuráveis com
  `searchPlugin({ maxLimit, maxOffset })` — `SearchPaginationError`
  (`SEARCH_INVALID_PAGINATION`).
- Num índice listado em `searchPlugin({ indexes })`, um filtro só pode nomear um
  campo `filterable` (ou `tenantId`) — `SearchFilterNotFilterableError`
  (`SEARCH_FILTER_NOT_FILTERABLE`). Caso contrário qualquer campo guardado vira
  um oráculo para valores que o índice nunca quis expor.
- Um valor de filtro tem de ser uma string, um número finito, um booleano, ou um
  array simples desses — `SearchFilterValueError` (`SEARCH_INVALID_FILTER_VALUE`).
  `null`/`undefined` são recusados, não ignorados: `{ ownerId: user?.id }` sem
  utilizador não pode passar a ser, em silêncio, "todos os donos".

## Referência

| API | Objetivo |
| --- | --- |
| `defineIndex({ name, fields, filterable? })` | Declarar um índice. |
| `searchPlugin({ driver?, indexes?, sync?, maxLimit?, maxOffset?, maxScan? })` | Registar o serviço, índices e regras de sync. |
| `SEARCH` | Token de DI → o serviço `Search`. |
| `search.index/bulk/remove/search` | Indexar, indexar em bloco, remover, consultar. |
| `search.reindex(index, { tenantId?, all? })` | Reconstruir a partir do `backfill` das regras — um tenant (o do contexto, ou `tenantId`) ou, com `all`, todos os tenants. |
| `MemorySearchDriver` · `MeilisearchDriver` | Backends incluídos de dev/teste e de produção. |
| `PostgresSearchDriver` (`@basaltkit/search-postgres`) | Backend full-text do Postgres — sem serviço de pesquisa separado. |
| `ElasticsearchDriver` (`@basaltkit/search-elasticsearch`) | Backend Elasticsearch / OpenSearch para relevância em grande escala. |

Vê o [cookbook de notes SaaS](/pt/cookbook/notes-saas) para pesquisa numa app
completa.
