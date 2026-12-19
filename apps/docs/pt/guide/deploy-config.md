# Referência do `deploy.config.ts`

Todas as opções do `deploy.config.ts`, o ficheiro que o `@basaltkit/deploy` lê
em cada `plan` e `run`. Fica na raiz da aplicação, vai para o repositório e
**não guarda segredos**: os segredos vivem no `.env` do servidor, que o deploy
escreve e mantém.

A raiz da aplicação pode ser a raiz do repositório ou uma subpasta de um
workspace (`apps/api`, com o `pnpm-lock.yaml` na raiz do repositório): o deploy
encontra o lockfile nos dois sítios, para detectar o gestor de pacotes, para a
verificação do lockfile (C11) e para repor um lockfile que o gestor de pacotes
reescreveu.

O `basalt-deploy init --domain=<host>` escreve uma primeira versão a partir do
projeto. O `basalt-deploy check` valida-o sem servidor. Para o fluxo completo,
de um servidor novo aos deploys do dia a dia, vê
[Fazer deploy para um servidor](/pt/guide/deploy).

[[toc]]

## Um exemplo completo {#example}

```ts
import type { env } from './src/env.js'   // só o tipo: a aplicação nunca é carregada
import { apache, ask, defineDeploy, dockerInfra, pm2, secret } from '@basaltkit/deploy'

export default defineDeploy<typeof env>({
  app: 'acme',
  domain: 'acme.example.com',
  tenants: 'subdomain',
  branch: 'main',
  env: {
    schema: 'src/env.ts',
    fixed: { NODE_ENV: 'production', HOST: '127.0.0.1' },
    generate: { APP_SECRET: secret(32) },
    ask: {
      SMTP_URL: ask.secret('SMTP URL', { optional: true }),
      PAYCO_SECRET_TOKEN: ask.secret('PayCo token'),
    },
    derive: ({ domain }) => ({ PAYCO_CALLBACK_URL: `https://${domain}/api/webhooks/payco` }),
    forbid: ['PAYCO_FAKE'],
  },
  infra: dockerInfra('acme', {
    postgres: { urlParams: { schema: 'public' } },
    seaweedfs: { buckets: ['acme-documents'] },
  }),
  build: { prisma: ['prisma.config.ts'], script: 'build', web: 'web' },
  migrate: { central: true, tenants: true },
  backup: { keep: 10 },
  runtime: pm2({ avoid: [3000] }),
  proxy: apache(),
  health: { path: '/health', timeoutSeconds: 60 },
})
```

## `defineDeploy` e chaves tipadas {#define-deploy}

O `defineDeploy(config)` devolve o config sem o alterar. Existe por causa dos
tipos. Passa-lhe o tipo do teu `defineEnv(...)`, e cada chave do `.env` que o
config nomeia passa a ser completada e verificada pelo editor e pelo
`basalt-deploy check`:

- **Chaves verificadas:** `env.fixed`, `generate`, `ask`, `derive`, `migrate.env`, `backup.urlKey`, e os `urlKey` e `keys` da infra.
- **Valores tipados pelo schema:** um `z.enum` completa os seus membros, um número aceita dígitos, um booleano aceita `'true' | 'false'`.

```ts
export default defineDeploy<typeof env>({
  env: { fixed: { NODE_ENV: 'prod' } },  // ✗ não é "development" | "production" | "test"
  backup: { urlKey: 'DATABSE_URL' },      // ✗ Did you mean "DATABASE_URL"?
  // …
})
```

Sem o argumento de tipo, cada chave é uma string qualquer, e o `dockerInfra()` e o
`external()` também não precisam de argumento de tipo.

Quando o `defineEnv` lê as chaves com um prefixo (`defineEnv(shape, { prefix: 'SHOP' })`),
o `.env` tem `SHOP_PORT`, não `PORT`. O `PrefixedEnv` dá esses nomes à configuração
do deploy:

```ts
import { defineDeploy, type PrefixedEnv } from '@basaltkit/deploy'
import type { env } from './src/env.js'

// fallback: false no defineEnv → false aqui; o NODE_ENV é lido sem o prefixo
type ServerEnv = PrefixedEnv<typeof env, 'SHOP', false> & { NODE_ENV: string }

export default defineDeploy<ServerEnv>({
  env: { fixed: { NODE_ENV: 'production', SHOP_HOST: '127.0.0.1' } },
  // …
})
```

O terceiro argumento corresponde ao `prefix: { fallback }`. Com `true`, o valor por
omissão, os nomes sem prefixo também são chaves válidas.

## Opções de topo {#top-level}

| Opção | Obrigatória | Por omissão | O que é |
|---|---|---|---|
| [`app`](#app) | sim | — | O rótulo que dá nome a tudo o que o deploy gere |
| [`domain`](#domain) | sim | — | O host onde a aplicação responde |
| [`tenants`](#tenants) | | `'none'` | `'subdomain'` quando os tenants vivem em `<id>.<domain>` |
| [`branch`](#branch) | | `'main'` | O branch que um deploy vai buscar |
| [`remote`](#branch) | | `'origin'` | O remote git de onde o vai buscar |
| [`env`](#env) | sim | — | O `.env`: onde fica e o que o deploy mantém nele |
| [`infra`](#infra) | | nenhuma | Postgres, Redis e armazenamento S3: `dockerInfra()` ou `external()` |
| [`build`](#build) | | nada é compilado | Clientes Prisma, o script de build da aplicação, o frontend |
| [`migrate`](#migrate) | | nada é migrado | Que migrações correm |
| [`backup`](#backup) | | dump ao migrar | O `pg_dump` antes de migrar |
| [`runtime`](#runtime) | sim | — | Como a aplicação corre: `pm2()` ou `compose()` |
| [`proxy`](#proxy) | | `none()` | O que fica à frente: `apache()`, `caddy()` ou `none()` |
| [`health`](#health) | | `/health`, 60 s | A verificação que decide se uma release fica no ar |
| [`verify`](#verify) | | nenhuma | Mais verificações depois do health check |
| [`hooks`](#hooks) | | nenhum | Comandos da própria aplicação em pontos fixos |
| [`destructive`](#destructive) | | `[]` | Migrações que impedem um rollback automático |
| [`system`](#system) | | nenhum | Pacotes apt de que a aplicação precisa no servidor |
| [`bootstrap`](#bootstrap) | | swap de 4 GB, firewall ligada | O que o `bootstrap` prepara num servidor novo |
| [`audit`](#audit) | | sem syslog | Registar também cada release no syslog |

## `app` {#app}

O rótulo do dono, no formato `[a-z][a-z0-9-]{1,30}`. Dá nome a cada processo,
contentor, volume, vhost e backup que o deploy cria: `acme-api` (pm2),
`acme-pg`, `acme-redis`, `acme-seaweedfs`, `acme.conf`.

O deploy só mexe no que tem este rótulo: um nome de processo pm2, uma tag de
imagem do compose ou um ficheiro de vhost fora dele é um erro de configuração.

## `domain` {#domain}

O host, em minúsculas, onde a aplicação responde, por exemplo
`acme.example.com`. O deploy usa-o para:

- verificar o DNS e o certificado;
- escrever o vhost;
- fazer o health check público;
- preencher o [`env.derive`](#env-derive).

## `tenants` {#tenants}

- `'none'` (por omissão): um só host.
- `'subdomain'`: os tenants vivem em `<id>.<domain>`. O certificado wildcard e
  o DNS wildcard (`*.<domain>`) também são verificados.

Atrás do [`caddy()`](#caddy), `'subdomain'` exige `onDemandTls`.

## `branch` e `remote` {#branch}

O `branch` (por omissão `'main'`) é o branch que um deploy vai buscar ao
`remote` (por omissão `'origin'`) e para onde avança em fast-forward. Um nome de
branch nunca começa por `-` e só tem letras, dígitos e `. _ / + -`. Um remote é
o nome de um remote, nunca um URL.

## `env` {#env}

O `.env` com que a aplicação corre. Só o próprio `env` é obrigatório; todas as opções dentro dele são opcionais.

| Opção | Por omissão | O que faz |
|---|---|---|
| `file` | `'.env'` | Onde fica o ficheiro: relativo à pasta da aplicação, ou absoluto diretamente em `/etc/<app>/`. É escrito com `0600` e copiado antes de cada alteração. |
| `mirror` | `[]` | Cópias exatas do ficheiro, reescritas com ele. Uma cópia diferente é um erro (C10). |
| `schema` | — | O módulo que corre o `defineEnv(...)` da aplicação, por exemplo `'src/env.ts'`. O novo `.env` é validado contra ele antes de migrar. |
| `fixed` | `{}` | Sempre estes valores; um valor diferente no ficheiro é corrigido. |
| `generate` | `{}` | Gerados uma vez quando faltam, depois mantidos: `secret(bytes)`. |
| `ask` | `{}` | Perguntados uma vez quando faltam ou estão vazios, depois mantidos: `ask.secret()` ou `ask.text()`. |
| `derive` | — | Uma função que calcula valores a partir do deploy, em cada execução. |
| `forbid` | `[]` | Chaves que não podem existir no ficheiro. Uma chave não pode ser proibida e definida ao mesmo tempo. |

### `secret(bytes)` {#secret}

O `secret(32)` escreve 32 bytes aleatórios em hexadecimal (64 caracteres). Por
omissão são 32. O valor só é gerado quando a chave falta, por isso um segredo
rodado nunca é sobrescrito.

```ts
generate: { APP_SECRET: secret(), BI_HASH_KEY: secret(48) }
```

### `ask.secret()` e `ask.text()` {#ask}

As perguntas que o `run` (ou o [formulário do `.env` da interface](/pt/guide/deploy#env-form))
faz quando uma chave falta ou está vazia. A resposta fica guardada.

| Função | Opções | A resposta |
|---|---|---|
| `ask.secret(prompt, { optional })` | `optional` (por omissão `false`) | Escondida enquanto é escrita |
| `ask.text(prompt, { optional, default })` | `optional`, `default` | Visível; o `default` é sugerido |

Com `optional: true` a resposta pode ficar vazia: a aplicação corre sem esse
valor (por exemplo, o correio vai para o log).

Quando o `env.schema` aponta para o `src/env.ts` da aplicação, cada resposta é
verificada contra ele assim que é escrita, e volta a ser perguntada (até três
vezes) se o schema a recusar: um token com um carácter a menos é apanhado na
pergunta, e não no validate. Só contam os problemas dessa chave. O aviso repete
a regra do schema, nunca o valor.

### `derive` {#env-derive}

```ts
derive: ({ app, domain, port }) => ({
  PUBLIC_URL: `https://${domain}`,
  PAYCO_CALLBACK_URL: `https://${domain}/api/webhooks/payco`,
}),
```

Recebe `{ app, domain, port }` (a porta já resolvida do runtime) e devolve
valores. São recalculados em cada execução, por isso uma mudança de domínio em
`/etc/basalt/<app>.json` chega até eles.

## `infra` {#infra}

Os serviços de que a aplicação precisa. Há dois tipos:

- **`dockerInfra(app, options)`:** o deploy cria e mantém contentores dedicados.
- **`external(services)`:** os contentores já existem; o deploy verifica-os e mantém o que está lá dentro.

### `dockerInfra(app, options)` {#docker-infra}

Contentores dedicados em `127.0.0.1`, só para esta aplicação, com nomes vindos
de `app`: `<app>-pg`, `<app>-redis`, `<app>-seaweedfs`. Num servidor que já tem
um contentor com esse nome, ele é adotado, não duplicado.

Os URLs de ligação são escritos no `.env`. Numa nova execução, uma password que
já existe é mantida.

| Opção | Por omissão | O que faz |
|---|---|---|
| `postgres` | ligado | Opções do Postgres (abaixo); `false` desliga-o |
| `redis` | ligado | Opções do Redis (abaixo); `false` desliga-o |
| `seaweedfs` | desligado | Armazenamento compatível com S3 (abaixo); ligado quando é passado |
| `project` | a aplicação | O projeto compose a que os contentores pertencem. Uma aplicação `compose()` precisa de outro, por exemplo `'acme-infra'`. |
| `access` | `'host'` | Quem usa os serviços através dos URLs do `.env`. Com `'host'`, um processo no host (pm2) recebe `127.0.0.1:<porta>`. Com `'containers'`, os contentores da aplicação recebem `<contentor>:<porta interna>`. |

**`postgres`**

| Opção | Por omissão | O que faz |
|---|---|---|
| `image` | `'postgres:16'` | A imagem |
| `port` | `'auto'` | Porta no host. `'auto'` mantém a do contentor em execução, senão a do URL no `.env`, senão a primeira livre a partir de 5433. |
| `user` / `database` | a aplicação | O dono e a base de dados |
| `urlKey` | `'DATABASE_URL'` | A chave do `.env` que recebe o URL |
| `urlParams` | `{}` | Acrescentados ao URL, por exemplo `{ schema: 'public' }` para o Prisma |
| `container` | `<app>-pg` | Adotar um contentor com outro nome |
| `appRole` | — | Um role sem DDL para a aplicação; vê [`appRole`](#app-role) |

**`redis`**

| Opção | Por omissão | O que faz |
|---|---|---|
| `image` | `'redis:7-alpine'` | A imagem |
| `port` | `'auto'` | Como no Postgres, a partir de 6380 |
| `urlKey` | `'REDIS_URL'` | A chave do `.env` que recebe o URL (com uma password gerada) |
| `container` | `<app>-redis` | Adotar um contentor com outro nome |

**`seaweedfs`**

Armazenamento de objetos compatível com S3 num só contentor. Só a API S3 é
publicada, em `127.0.0.1`.

| Opção | Por omissão | O que faz |
|---|---|---|
| `image` | `'chrislusf/seaweedfs:4.48'` | Fixa: uma atualização é uma decisão |
| `port` | `'auto'` | Como no Postgres, a partir de 8333 |
| `accessKey` | aleatória, 20 caracteres | A access key que um armazenamento novo recebe. Um armazenamento que já existe mantém a sua |
| `buckets` | `[]` | Criados e mantidos; vê [Buckets](#buckets) |
| `keys` | `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | As chaves do `.env` que recebem o endpoint e as credenciais |
| `container` | `<app>-seaweedfs` | Adotar um contentor com outro nome |

```ts
infra: dockerInfra('acme', {
  redis: false,
  postgres: { image: 'postgres:17', urlParams: { schema: 'public' } },
  seaweedfs: { buckets: ['acme-documents', { name: 'acme-backups', versioned: true }] },
}),
```

### `external(services)` {#external}

Contentores que este deploy não cria, porque os seus dados duram mais do que
qualquer release. Mesmo assim, o deploy:

- verifica que estão a correr, no preflight;
- mantém o role da aplicação na base de dados e os buckets em cada deploy;
- faz o dump da base de dados antes de migrar.

O `external()` sem serviços quer dizer "nada a fazer".

| Serviço | Opções |
|---|---|
| `postgres` | `container` (obrigatório); `urlKey` (por omissão `'DATABASE_URL'`): a chave com o URL do **dono**, usado para o role, os grants e o dump; `appRole` |
| `redis` | `container` |
| `s3` | `keys` (como no SeaweedFS); `buckets`; `hostEndpoint`: onde o deploy chega ao armazenamento quando o endpoint do `.env` só resolve dentro dos contentores, por exemplo `'http://127.0.0.1:8333'` |

```ts
infra: external({
  postgres: { container: 'globex-postgres', appRole: { name: 'globex_app', urlKey: 'APP_DATABASE_URL' } },
  s3: { buckets: ['globex-files'], hostEndpoint: 'http://127.0.0.1:8333' },
}),
```

### `appRole` {#app-role}

`{ name, urlKey }`: o role com que a aplicação se liga, sem DDL e sem
superuser. O deploy:

- cria o role quando falta;
- mantém a password dele igual à do URL em `urlKey`, e gera esse URL quando falta;
- dá-lhe DML através dos privilégios por omissão do dono.

As migrações continuam a correr como o dono. O `name` é um identificador
Postgres em minúsculas.

### Buckets {#buckets}

Um bucket é um nome (`'acme-documents'`) ou um objeto com uma política, aplicada
uma vez:

| Campo | O que faz |
|---|---|
| `name` | Um nome de bucket S3 válido (`[a-z0-9][a-z0-9.-]{2,62}`) |
| `versioned` | `true` liga o versionamento |
| `expireDays` | Acrescenta uma regra de expiração (um número inteiro ≥ 1) |

## `build` {#build}

| Opção | O que faz |
|---|---|
| `prisma` | Ficheiros de config do Prisma, cada um corrido com `prisma generate --config <ficheiro>` |
| `script` | O script do package.json que compila a aplicação, corrido depois do `prisma generate`. Uma aplicação create-basalt precisa de `'build'`, porque o `start` dela corre o `dist/`. |
| `web` | Uma pasta de frontend, compilada com `<pm> --dir <web> build` |

## `migrate` {#migrate}

| Opção | O que faz |
|---|---|
| `central` | `true`: `prisma migrate deploy` com o config Prisma da raiz. `{ config: 'prisma/prisma.config.ts' }`: com esse config (`--config`), para dois planos onde o `prisma:sync` deixa o config da raiz ao `prisma generate` |
| `tenants` | `true`: `<pm> basalt tenant:migrate`. Um array de strings: esses argumentos de script do package.json. |
| `command` | O comando de migração da própria aplicação, corrido no checkout **em vez de** `central`/`tenants`, por exemplo `['pnpm', 'db:deploy']` |
| `env` | `(values) => ({ … })`: valores que substituem os do `.env` na migração e no dump |

O `env` serve para URLs que nomeiam um contentor mas têm de lhe chegar a partir
do host:

```ts
migrate: {
  central: true,
  env: (values) => ({
    DATABASE_URL: values.get('DATABASE_URL')?.replace('@globex-postgres:5432', '@127.0.0.1:5433'),
  }),
},
```

## `backup` {#backup}

O `pg_dump` feito antes de migrar. Quando uma migração falha, o comando de
restauro aponta para ele.

| Opção | Por omissão | O que faz |
|---|---|---|
| `beforeMigrate` | não definido | Não definido: faz o dump quando algo é migrado e há um Postgres. `true`/`false` forçam num sentido ou noutro. |
| `keep` | `10` | Dumps guardados; os mais antigos são apagados |
| `dir` | `<stateDir>/backups` | Relativo ao checkout. Por omissão é `/var/lib/basalt/<app>/backups` (`0700`) depois de o `install` correr: fora do checkout, por isso nunca numa imagem nem num commit. |
| `urlKey` | `'DATABASE_URL'` | Com infra externa: a chave com o URL da base de dados |
| `container` | — | Com infra externa: faz o dump dentro deste contentor (`docker exec`), com o `pg_dump` do próprio servidor |
| `verify` | `true` | Lê cada dump de volta (`pg_restore --list`, onde foi feito) antes de migrar; um dump que não se lê pára o deploy (0.13.0) |
| `offsite` | — | Uma cópia de cada dump em qualquer API S3, antes de migrar; vê abaixo (0.13.0) |

Um dump que fica no servidor morre com o servidor. O `offsite` copia cada um
para `<prefix><app>/<ficheiro>` num bucket:

```ts
backup: {
  offsite: { endpoint: 'https://s3.eu-west-1.amazonaws.com', bucket: 'acme-backups', prefix: 'prod/', accessKey: 'BACKUP_KEY_ID', secretKey: 'BACKUP_SECRET' },
},
```

O `accessKey` e o `secretKey` dão o nome de chaves de `<state dir>/deploy.env` (ou
do ambiente do deploy), como no [`notify`](#notify): nunca valores na config. O
upload envia o ficheiro em stream e falha fechado: um upload recusado pára o
deploy antes de migrar. O `required: false` transforma isso num aviso. Dá à chave
escrita só nesse prefixo, e deixa as regras de lifecycle do bucket expirar os
dumps antigos.

Testa os dumps com o [`restore-drill`](/pt/guide/deploy#restore-drill).

Para backups agendados, vê [Backups PostgreSQL](/pt/guide/backup).

## `runtime` {#runtime}

Como a aplicação corre. Obrigatório: `pm2()` ou `compose()`.

### `pm2(options)` {#pm2}

| Opção | Por omissão | O que faz |
|---|---|---|
| `name` | `<app>-api` | O nome do processo pm2; tem de começar por `<app>-` |
| `script` | `'start'` | O script do package.json que o processo corre |
| `port` | `'auto'` | `'auto'` mantém o `PORT` do `.env`, senão escolhe a primeira porta livre a partir de 3000 |
| `avoid` | `[]` | Portas que o `'auto'` nunca escolhe |
| `loadEnv` | `true` | Entrega à aplicação o seu `env.file`; vê abaixo |
| `zeroDowntime` | `false` | Releases sem corte, por um socket unix em duas cores; vê [Releases sem corte](/pt/guide/deploy#zero-downtime) (0.13.0) |
| `drainSeconds` | `10` | Com `zeroDowntime`: quanto tempo a release anterior continua a servir o que tinha depois da troca, 0–300 |
| `processes` | `[]` | Mais processos do mesmo checkout, cada um no seu porto; ver [Mais de um processo](#pm2-processes) |

Atrás do Apache, é o vhost que diz a porta, e escreves-o antes do primeiro
deploy. Por isso o `basalt-deploy init --domain=<host> --server`, corrido no servidor, fixa uma: a porta
para onde o vhost do domínio já faz proxy, ou então a primeira porta livre no
servidor nesse momento. Escreve essa porta em `pm2({ port })` e indica-a num
comentário.

O processo recebe sempre `NODE_ENV`, `PORT` e `HOST` do pm2. Com `loadEnv`
ligado, recebe também o caminho do ficheiro e um preload que o carrega só dentro
dos processos da própria aplicação. Os valores nunca chegam ao daemon do pm2 nem
ao dump do `pm2 save`.
[Como a app recebe o `.env`](/pt/guide/deploy#env-file) tem os detalhes.

O `loadEnv: false` é para uma aplicação que carrega o ambiente sozinha. O
preflight avisa quando o script de start não mostra nenhum loader.

#### Mais de um processo {#pm2-processes}

Uma aplicação com um segundo servidor Node, como um frontend Next ao lado da API,
declara-o em `processes`:

```ts
runtime: pm2({
  script: 'start',                // a API: <app>-api, no porto da aplicação
  processes: [{ name: 'web', script: 'start:web', port: 3100, health: '/' }],
}),
```

Cada entrada corre como `<app>-<name>` a partir do mesmo checkout, com o mesmo
`.env`, e recebe o seu `port` como `PORT`. Cada release e cada rollback reiniciam
todos os processos juntos, por isso nenhum fica com o código do outro commit. O
passo de health pede depois a cada um o seu caminho `health` em
`127.0.0.1:<port>` (por omissão `/`; `false` salta-o), e um processo que não
responde faz falhar a release tal como o principal. O preflight C1 verifica todos
os portos, e os vhosts do `apache({ managed: false })` podem encaminhar para
qualquer um deles.

| Campo | Omissão | O que faz |
|---|---|---|
| `name` | — | O pm2 corre-o como `<app>-<name>`; letras minúsculas, dígitos e `-` |
| `script` | — | O script do package.json que o processo corre |
| `port` | — | O seu porto fixo, dado como `PORT`; nunca o de outro processo, nem um de `avoid` |
| `health` | `'/'` | Caminho verificado depois de uma release ou de um rollback (qualquer 2xx ou 3xx); `false` salta-o |

Ainda não funciona com `zeroDowntime`: só o processo principal tem cores. Um
processo retirado da lista continua a correr até o parares: `pm2 delete <app>-<name>`.

### `compose(options)` {#compose}

Um projeto Docker Compose, com as imagens compiladas para cada commit.

| Opção | Por omissão | O que faz |
|---|---|---|
| `file` | — | O ficheiro compose, relativo ao checkout |
| `images` | — | Pelo menos um `{ tag, dockerfile, context?, env }`. Cada um é compilado como `<tag>:<sha>`, e a tag é `<app>` ou começa por `<app>-`. O `env` é a variável do compose que recebe `<tag>:<sha>`. O `context` é `.` por omissão. |
| `upstream` | — | `{ service, port }`: o que o proxy e o health check alcançam em `127.0.0.1` |
| `env` | `{}` | Valores de interpolação do compose; nunca segredos |
| `passEnv` | — | Chaves do `.env` passadas ao compose para a interpolação `${KEY}`, só no ambiente dele |
| `keepImages` | `3` | Releases cujas imagens são guardadas para um rollback sem recompilar |
| `attach` | — | `{ contentor: [redes] }`: contentores que este projeto não gere, ligados às redes dele antes do `up` |
| `jobs` | — | Comandos pontuais antes do `up`, com as imagens deste commit; vê abaixo |
| `zeroDowntime` | `false` | Releases sem corte: o serviço upstream em duas cores em sockets unix; vê [Releases sem corte](/pt/guide/deploy#zero-downtime) (0.13.0) |
| `drainSeconds` | `10` | Com `zeroDowntime`: quanto tempo a cor anterior continua a servir depois da troca, 0–300 |

Um **job** é `{ service, command?, once? }`. Corre como
`docker compose run --rm --no-deps <service> [command]`. O
`once: { exists: '/caminho/glob' }` salta-o quando esse caminho já existe
dentro do contentor.

```ts
runtime: compose({
  file: 'docker-compose.prod.yml',
  images: [{ tag: 'acme-api', dockerfile: 'docker/api/Dockerfile', env: 'API_IMAGE' }],
  upstream: { service: 'api', port: 3000 },
  attach: { 'acme-pg': ['data'] },
  jobs: [{ service: 'clamav', command: ['freshclam'], once: { exists: '/var/lib/clamav/main.c?d' } }],
}),
infra: dockerInfra('acme', { project: 'acme-infra', access: 'containers' }),
```

Com `compose()` e `dockerInfra()`, o `infra.project` tem de ser diferente do
nome da aplicação. Caso contrário, os dois projetos apagariam os contentores um
do outro como órfãos.

## `proxy` {#proxy}

O que fica à frente da aplicação: `apache()`, `caddy()` ou `none()` (por omissão).

### `apache(options)` {#apache}

| Opção | Por omissão | O que faz |
|---|---|---|
| `webRoot` | `'web/dist'` | Pasta servida em `/`, relativa ao checkout |
| `apiPrefix` | `'/api'` | Prefixo de caminho encaminhado para a aplicação (removido). `''`: o host inteiro é a API, sem raiz web servida ([API num host só dela](#api-only-host)) |
| `vhost` | `<app>.conf` | Nome do ficheiro em `sites-available/`; `<app>.conf` ou a começar por `<app>-` |
| `certName` | o domínio | Nome do certificado Let's Encrypt (`/etc/letsencrypt/live/<nome>/`) |
| `root` | `/etc/apache2` | A pasta de configuração do Apache |
| `headers` | os cabeçalhos de segurança abaixo | Cabeçalhos de resposta para tudo o que o site serve; `false` retira um da omissão ([Cabeçalhos de segurança](#apache-headers)) |
| `managed` | `true` | `false`: os vhosts são da própria aplicação; vê abaixo |
| `vhosts` | — | Com `managed: false`: os ficheiros `*.conf` a verificar |

O `install` escreve o vhost gerido; os deploys comparam-no e nunca o
reescrevem. Com `managed: false` o deploy nunca gera nem escreve um vhost. Em
cada deploy verifica que:

- cada ficheiro está ligado em `sites-enabled` (C2);
- cada `ProxyPass` para `127.0.0.1` aponta para a porta da aplicação, ou para a de um dos seus [`processes`](#pm2-processes) (C1).

Para começar um vhost destes, não copies o de outra aplicação: indica o checkout
e a porta dela. Corre `basalt-deploy vhost > acme.conf` no checkout. Mostra o
vhost que o `install` escreveria, com o caminho deste checkout e a porta da
aplicação (`--port=<n>` para escolher outra), e editas a partir daí.

#### Cabeçalhos de segurança {#apache-headers}

O vhost gerido envia estes cabeçalhos em todas as respostas do site — incluindo
os ficheiros da raiz web, a que os cabeçalhos da própria API nunca chegam:

| Cabeçalho | Valor |
|---|---|
| `Strict-Transport-Security` | `max-age=31536000` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |

Cada um é escrito como `Header setifempty`, por isso uma resposta que já tem o
cabeçalho (a da API) mantém o seu. O `headers` acrescenta, altera ou (`false`)
retira-os; não há `Content-Security-Policy` por omissão, porque depende do teu
frontend:

```ts
proxy: apache({
  headers: {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:",
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': false,
  },
}),
```

A opção é estruturada de propósito — não há "linhas Apache extra" livres: é o
root que escreve o vhost, e uma diretiva Apache como `CustomLog "|comando"` corre
um comando como root. Um nome tem de ser um token de cabeçalho e um valor ASCII
imprimível sem `"` nem `\`, verificado no config e outra vez pelo root. Um vhost
instalado antes destes cabeçalhos mostra uma diferença no deploy seguinte; correr
de novo o `install-plan` e o `basalt-deploy install` de root que ele mostra
reescreve-o.

### Uma API num host só dela {#api-only-host}

Quando o domínio serve só a API (`api.example.com`, com o frontend noutro host
ou sem frontend nenhum), define `apiPrefix: ''` no `caddy()` ou no `apache()`.
Todos os caminhos chegam então à aplicação tal como estão: sem `DocumentRoot`,
sem `file_server`, nada do checkout servido como ficheiro. O `build.web` não
pode estar definido com ele, porque esse web nunca seria servido. O
`basalt-deploy init` escreve `apiPrefix: ''` quando o projeto não tem diretório
web.

```ts
proxy: caddy({ apiPrefix: '' }),   // https://api.example.com/v1/... → /v1/... da aplicação
```

### `caddy(options)` {#caddy}

| Opção | Por omissão | O que faz |
|---|---|---|
| `webRoot` | `'web/dist'` | Pasta servida em `/` |
| `apiPrefix` | `'/api'` | Prefixo de caminho encaminhado para a aplicação (removido). `''`: o host inteiro é a API, sem raiz web servida ([API num host só dela](#api-only-host)) |
| `onDemandTls` | — | `{ ask: '/tls/allowed' }`: um certificado por host, emitido só quando `GET <ask>?domain=<host>` responde 200. Obrigatório com `tenants: 'subdomain'`. |
| `extra` | — | Texto de Caddyfile acrescentado tal e qual ao ficheiro do site (sem `import`) |
| `managed` | `true` | `false`: o ficheiro do site é da própria aplicação, verificado e nunca escrito |
| `root` | `/etc/caddy` | A pasta de configuração do Caddy |

O `install` escreve `/etc/caddy/sites/<app>.caddy` e recarrega o Caddy depois
de um `caddy validate`. O TLS é o do próprio Caddy.

### `none()` {#none}

Sem proxy: a aplicação só responde em `127.0.0.1:<porta>`, e o health check
público é saltado.

## `health` {#health}

| Opção | Por omissão | O que faz |
|---|---|---|
| `path` | `'/health'` | Caminho na própria aplicação, sem o prefixo do proxy |
| `timeoutSeconds` | `60` | Quanto tempo uma release nova tem para responder antes do rollback |
| `public` | `true` com um proxy | Verificar também `https://<domain><apiPrefix><path>`, que é o que os utilizadores alcançam |

## `verify` {#verify}

Verificações declarativas depois do health check. Uma falha é uma release
falhada, que leva rollback.

| Opção | O que faz |
|---|---|
| `http` | Mais URLs da aplicação, cada um a responder `expect` (por omissão 200): `[{ path: '/readyz' }]` |
| `logs` | Por serviço compose, texto que não pode aparecer nos logs desde o início da release: `{ 'ingest-worker': ['ECONNREFUSED'] }` |

## `hooks` {#hooks}

Comandos de que só esta aplicação precisa. Cada um é um array de strings: um
comando e os seus argumentos, sem shell. Correm:

- no checkout, como o utilizador do deploy;
- com os valores do `.env` mais `DEPLOY_SHA` e `DEPLOY_APP` no ambiente;
- em cada deploy, por isso têm de ser idempotentes.

| Ponto | Quando | Uma falha |
|---|---|---|
| `infra` | Depois do `.env` e da infra, antes do build | Para o deploy, e o código é reposto |
| `verify` | Depois do health check | Falha a release, que leva rollback |

```ts
hooks: {
  infra: [['pnpm', 'tsx', 'scripts/ensure-search-index.ts']],
  verify: [['pnpm', 'tsx', 'scripts/smoke.ts']],
},
```

## `destructive` {#destructive}

Nomes de pastas de migração que não podem correr com o código da release
anterior, por exemplo `'20261011_drop_legacy'`. Uma release que aplica uma
delas nunca leva rollback automático: a falha do health check mostra, em vez
disso, o comando para restaurar o dump anterior à migração.

## `system` {#system}

`{ packages: [...] }`: pacotes apt do Debian/Ubuntu de que a aplicação precisa
fora do `node_modules`, como binários que executa ou bibliotecas que carrega.
Indica só os nomes, cada um uma vez, sem versão.

Cada deploy verifica-os (C12) antes de compilar, mas nunca os instala: é o root
que os instala, através do `bootstrap` ou do `install`, a partir do plano de
instalação.

```ts
system: { packages: ['tesseract-ocr', 'tesseract-ocr-por', 'poppler-utils'] },
```

## `bootstrap` {#bootstrap}

O que o `basalt-deploy bootstrap` prepara num servidor novo.

| Opção | Por omissão | O que faz |
|---|---|---|
| `swapGb` | `4` | Swap criada quando a RAM tem menos de 6 GB e não há swap; `0` quer dizer nunca |
| `firewall` | `true` | ufw: SSH, mais 80/443 atrás de um proxy. Só é ligada quando nada mais está a escutar. |

## `policy` {#policy}

Quando um deploy pode correr, e o que o commit que traz tem de provar (0.13.0,
[RFC 0011](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0011-deploy-enterprise-controls.md)).

```ts
policy: {
  freeze: [{ from: '2026-12-20', to: '2027-01-05', reason: 'fecho de ano' }],
  windows: { days: ['mon', 'tue', 'wed', 'thu'], hours: [9, 17], tz: 'Africa/Luanda' },
  requireChecks: { provider: 'github', repo: 'acme/api', token: 'GITHUB_CHECKS_TOKEN' },
  requireSigned: { allowedSigners: '/etc/basalt/acme.allowed_signers' },
  confirm: true,
},
```

| Regra | Verificada | Recusa quando |
|---|---|---|
| `freeze` | preflight (também no `plan`) | agora está entre `from` (incluído) e `to` (excluído); o `reason` é mostrado |
| `windows` | preflight (também no `plan`) | o dia não está em `days`, ou a hora está fora de `hours` (`[9, 17]` = 09:00–16:59), no `tz` (por omissão UTC) |
| `requireChecks` | o commit que chega, antes do merge (também no `plan`) | no GitHub, um status ou check run falhou, ainda está a correr, ou não há nenhum. O `token` dá o nome de uma chave de `<state dir>/deploy.env`; basta um token fine-grained com leitura de commit statuses e checks. |
| `requireSigned` | o commit que chega, antes do merge (também no `plan`) | o `git verify-commit` falha. Com `allowedSigners` (um caminho absoluto no servidor, nunca no repositório), as assinaturas SSH são verificadas contra esse ficheiro. |
| `confirm` | antes do fetch | o `run` pede para escrever o nome da app. Sem terminal, precisa de `--yes=<app>`; a interface pede o nome. |
| `approval` | o commit que chega, antes do merge | não há um pedido para esse commit aprovado por uma segunda pessoa. O `approvers` (nomes ou impressões digitais `SHA256:` de chaves) limita quem aprova; o `expiresHours` (por omissão 24) quanto dura um pedido. |

**Aprovação a duas pessoas.** Com `approval: {}`, uma pessoa corre o
[`request`](/pt/guide/deploy#approvals): o deploy faz fetch e fixa a ponta do
branch. Outra pessoa corre `approve <id>`, ou usa **Approve** na sua própria
interface. O servidor recusa a aprovação de quem pediu: a mesma chave SSH, ou (sem
chaves) o mesmo nome. O `run` seguinte faz o deploy exactamente desse commit, uma
vez. O `--override` nunca substitui uma aprovação. As pessoas distinguem-se pela
chave SSH que abriu a sessão quando o sshd a expõe (`ExposeAuthInfo yes`); sem
isso, só pelo nome declarado. Com impressões digitais em `approvers`, quem aprova
tem de ter uma delas.

Uma recusa é um erro de preflight com um id `policy.*`, e nada muda no servidor.
O `run --override="<motivo>"` deixa passar um run recusado: o motivo (pelo
menos 10 caracteres) transforma os erros da política em avisos, fica registado
como `override` da release e segue nas [notificações](#notify). Nunca salta
outras verificações, nem substitui o `--yes`.

Um `rollback` nunca é parado pelo `freeze` nem pelas `windows`: repor o serviço
não é uma mudança.

## `notify` {#notify}

O Slack, o Microsoft Teams ou um webhook vosso ficam a saber quando um run
começa e de cada release que ele regista (0.13.0, [RFC 0011](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0011-deploy-enterprise-controls.md)).

```ts
notify: [
  { kind: 'slack', url: 'SLACK_DEPLOY_WEBHOOK', on: ['started', 'ok', 'failed', 'rolled-back'] },
  { kind: 'teams', url: 'TEAMS_DEPLOY_WEBHOOK' },
  { kind: 'webhook', url: 'OPS_WEBHOOK', secret: 'OPS_WEBHOOK_SECRET' },
],
```

O `url` e o `secret` dão o nome de **chaves**, nunca valores: quem tiver o URL de
um webhook do Slack ou do Teams pode publicar no canal, e o `deploy.config.ts`
vai para o repositório. O deploy lê as chaves de `<state dir>/deploy.env`
(cria-o com 0600, como utilizador da app) e depois do seu próprio ambiente (CI).
Esse ficheiro é do deploy: ao contrário do `.env`, a app nunca o lê.

| Opção | Por omissão | O que faz |
|---|---|---|
| `kind` | — | `slack` (incoming webhook), `teams` (webhook de Workflows, um Adaptive Card) ou `webhook` (JSON) |
| `url` | — | A chave com o URL: `https://`, ou `http://` só para 127.0.0.1 |
| `secret` | — | Só `webhook`: a chave de um segredo HMAC. O corpo vai assinado em `x-basalt-signature: t=<unix>,v1=<hex>`, o HMAC-SHA256 de `<t>.<corpo>`. |
| `on` | todos os estados de release | Entre `started`, `ok`, `failed`, `failed-migration`, `rolled-back`, `rollback-unhealthy`, `public-unreachable`, `aborted` |
| `name` | `<kind>:<chave do url>` | Como os avisos e o `notify` chamam o destino |

O corpo do webhook é `{ v: 1, event, app, domain, host, sha, previous, status,
actor, via, client, note, at, url }`. As mensagens do Slack e do Teams nunca
levam o endereço do cliente SSH. Nenhuma mensagem leva valores do `.env` nem
output de comandos.

Uma notificação é best effort: 5 segundos por destino, depois de a release
estar registada. Um destino que falha é um aviso no run, nunca um deploy
falhado. Envia um teste com o [`notify`](/pt/guide/deploy#notify).

## `audit` {#audit}

Cada registo de release já diz quem a fez (`--actor` ou `$USER`), de onde
(`$SSH_CONNECTION`) e como. O `audit: { syslog: true }` envia também uma linha
por release para o log do sistema (`logger -t basalt-deploy`).

Desde a 0.13.0 acontecem mais duas coisas, sem configuração:

- **A chave SSH que fez o deploy.** Com `ExposeAuthInfo yes` no
  `/etc/ssh/sshd_config` (e depois `systemctl reload ssh`), o sshd diz à sessão
  que chave a abriu. O deploy regista a impressão digital dessa chave
  (`SHA256:…`, o que o `ssh-keygen -lf` mostra) como `key` da release. O `actor`
  declarado atribui; a chave identifica.
- **`<state dir>/audit.log`** guarda todas as releases e todos os holds, para
  sempre (o `releases.json` guarda as últimas 100). Cada linha leva o seu próprio
  SHA-256 e o da linha anterior, por isso uma linha editada, removida ou fora de
  ordem nota-se. O [`audit --verify`](/pt/guide/deploy#audit) diz qual é a
  primeira. Com `syslog: true`, cada linha do syslog acaba em `chain=<16 hex>`,
  a cabeça do log nesse momento: quem consiga reescrever o log inteiro no
  servidor continua sem conseguir reescrever o que o syslog já enviou para fora.

## Substituições por servidor: `/etc/basalt/<app>.json` {#overrides}

O que só é verdade num servidor, e por isso não pode ir para o repositório, fica
em `/etc/basalt/<app>.json`. Só guarda dados, e chaves desconhecidas são um
erro.

| Chave | Substitui |
|---|---|
| `domain` | `domain` |
| `branch` | `branch` |
| `port` | `pm2({ port })`, ou `compose({ upstream.port })` |
| `infra.postgres.port`, `infra.redis.port`, `infra.seaweedfs.port` | As portas do `dockerInfra()` |

```json
{ "port": 3005, "infra": { "postgres": { "port": 5434 } } }
```

## Ver também {#see-also}

- [Fazer deploy para um servidor](/pt/guide/deploy): o fluxo completo, os comandos e a interface.
- [Como a app recebe o `.env`](/pt/guide/deploy#env-file).
- A [referência da API `DeployConfig`](/reference/api/deploy/src/interfaces/DeployConfig), gerada a partir do código (em inglês).
