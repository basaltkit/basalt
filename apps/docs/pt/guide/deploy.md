# Fazer deploy para um servidor

O `@basaltkit/deploy` faz o deploy de uma aplicação Basalt para um único
servidor Linux. Um comando trata do `.env`, da infraestrutura Docker (Postgres,
Redis, SeaweedFS), do build, de um dump da base de dados antes de migrar, da
migração, do PM2 ou Docker Compose, do Apache ou Caddy, de um health check e de
um rollback quando a nova release não responde. O `@basaltkit/deploy-ui` é uma
interface web opcional para ele. Corre na **tua** máquina e executa os mesmos
comandos através do teu próprio `ssh`.

Este guia acompanha uma aplicação, `acme`, desde um servidor novo até aos
deploys do dia a dia: primeiro no terminal, depois na interface.

![A interface de deploy depois de uma execução terminada: treze passos com tempos, e o log ao vivo a terminar em "acme e31d0a7 is live at https://acme.example.com"](/guide/deploy/hero-dark.png)

[[toc]]

::: tip Os conceitos
[Operar em produção](/pt/guide/deploy-operations) explica as ideias por trás deste
manual: o que protege uma release, os deploys sem corte, as políticas e as
aprovações, o registo de auditoria, os backups em que podes confiar, as frotas, e
o que fazer quando algo corre mal num servidor real.
:::

## Como funciona {#how-it-works}

![Arquitetura: na tua máquina, o browser fala com o basalt-deploy-ui em 127.0.0.1, que lança o ssh do sistema. Por SSH, como utilizador da aplicação, o servidor corre o basalt-deploy a partir do node_modules do checkout: a aplicação, a infraestrutura dedicada e o diretório de estado. Abaixo de uma fronteira de confiança, o root corre apenas a sua própria cópia fixada, para bootstrap e install, e lê o install-plan.json como dados.](/guide/deploy/architecture.svg)

- **Nenhum agente no servidor.** Cada deploy é um comando simples, executado
  por SSH como utilizador da aplicação, no checkout da aplicação:
  `node node_modules/@basaltkit/deploy/dist/bin.js <command>`. A versão é a que
  o teu lockfile fixa.
- **A configuração é versionada.** O `deploy.config.ts` na raiz da aplicação
  não contém segredos. O `basalt-deploy init --domain=<host>` escreve-o a partir
  do projeto. A [referência do `deploy.config.ts`](/pt/guide/deploy-config)
  documenta todas as opções.
- **O root fica à parte.** O root corre apenas a sua própria cópia fixada da
  ferramenta, fora do checkout, e apenas para `bootstrap` e `install`. Nunca
  carrega o `deploy.config.ts` nem o `node_modules` do checkout, e lê o plano de
  instalação do utilizador da aplicação como dados. Vê
  [Quem corre o quê](#trust-boundary).
- **A interface não acrescenta acessos.** Escuta apenas em `127.0.0.1` e corre
  o binário `ssh` com as tuas chaves e o teu `known_hosts`. Pode fazer o que a
  tua conta SSH pode fazer, e nada mais.

```sh
pnpm add -D @basaltkit/deploy      # na aplicação, versionado com o lockfile
```

::: warning Nunca adiciones a interface à aplicação
O `@basaltkit/deploy-ui` não pode ir para o `package.json` da aplicação, nem
sequer como devDependency. O deploy corre o `pnpm install` da aplicação no
servidor, que instala as devDependencies, e a interface acabaria em todos os
servidores. Corre-a com `npx` na tua máquina ([abaixo](#start-the-ui)).
:::

## O primeiro servidor {#first-server}

Precisas de um servidor Ubuntu ou Debian novo com Node, do repositório da
aplicação e de um utilizador para a aplicação. Neste guia, esse utilizador é
`deploy` e o checkout é `/srv/acme`.

### Bootstrap, com uma versão fixada {#bootstrap}

```sh
sudo adduser --disabled-password deploy && sudo git clone <repo> /srv/acme

# o root corre a SUA PRÓPRIA cópia, fixada na versão que o lockfile regista:
cd / && sudo -H npx --yes --package=@basaltkit/deploy@0.9.0 -- \
  basalt-deploy bootstrap --dir=/srv/acme --user=deploy --dry-run
# lê o que faria e volta a corrê-lo sem --dry-run
```

- **Fixa a versão exata** que o teu `pnpm-lock.yaml` regista para o
  `@basaltkit/deploy`. O `bootstrap` avisa quando as duas diferem.
- **O `cd /` e o `-H` importam.** Dentro do checkout, o `npx` escolheria a
  cópia do próprio checkout, que o utilizador da aplicação pode alterar. O `-H`
  dá ao root a sua própria cache do npm, em vez da do utilizador.
- **O `--dir` é obrigatório** e nunca é tirado do diretório atual. Tem de ser um
  caminho absoluto sem ligações simbólicas, feito de letras, dígitos e
  `. _ @ + -`, com `package.json` e `.git`, e não pode ser um diretório do
  sistema (`/`, `/srv`, `/home`, …). Prefira um checkout num diretório do root
  (`/srv/acme`) a um na home do utilizador: um diretório pai em que o
  utilizador escreve deixa-o trocar o checkout por uma ligação (o vhost do
  Apache protege-se disso; o Caddy não consegue, e o `install` avisa).

O `bootstrap` instala apenas o que falta: pacotes base, Docker com compose, o
Node indicado em `engines.node` e o pnpm que o lockfile regista. Entrega o
checkout e o grupo `docker` ao utilizador. Depois corre os passos do utilizador
**como o utilizador, no checkout**: `pnpm install`, `env` (pergunta o que não
consegue gerar) e `install-plan`. Por fim, acrescenta swap e uma firewall onde
for preciso e corre o `install`. Quando um passo falha, o bootstrap para aí.
Corrê-lo de novo não repete nada do que já está feito.

O pnpm vem do `pnpm-lock.yaml` quando o lockfile regista um, senão do
`packageManager` do `package.json`. Sem nenhum dos dois, o bootstrap usa um
pnpm 9 ou mais recente que o servidor já tenha. Se não houver nenhum, para antes
de fazer o que quer que seja (também com `--dry-run`) e pede-te que corras
`corepack use pnpm@<versão>` no projeto e faças commit.

O `sudo -H npx` precisa de um Node **do sistema**: o sudo não vê um Node que o
nvm, o fnm, o volta ou o asdf instalaram para um utilizador, e para com
`npx: command not found`. Num servidor assim, instala uma vez o Node da
NodeSource, como administrador. O Node do nvm continua a correr a aplicação. O
`install-plan` avisa disto antes de mostrar o comando de root. Vê
[O `node` com nvm](#node-path).

::: warning O grupo docker é root na máquina
Um contentor pode montar `/`, por isso pertencer ao grupo `docker` equivale, na
prática, a ser root. O `bootstrap` di-lo. A fronteira de confiança protege
contra erros e contra um checkout comprometido. Não protege contra o próprio
utilizador da aplicação. A solução real é o Docker rootless, e é um passo
posterior.
:::

### À mão: install-plan, depois o comando de root {#install-plan}

Os mesmos passos sem o `bootstrap`:

```sh
# como utilizador da aplicação (nunca root), no checkout:
pnpm install
node node_modules/@basaltkit/deploy/dist/bin.js env           # escreve o .env (pergunta uma vez), arranca os contentores, valida
node node_modules/@basaltkit/deploy/dist/bin.js install-plan  # escreve o plano de instalação (dados) e mostra o comando de root

# uma vez, como administrador: o comando que o install-plan mostrou, por exemplo
cd / && sudo -H npx --yes --package=@basaltkit/deploy@0.9.0 -- \
  basalt-deploy install --plan=/srv/acme/.basalt/install-plan.json --user=deploy
```

O `install` cria o diretório de estado `/var/lib/basalt/acme`, escreve o site
do Apache ou do Caddy e entrega os ficheiros de ambiente ao utilizador. Mostra o
que vai fazer antes de escrever o que quer que seja.

### Credenciais, TLS e o primeiro deploy {#first-deploy}

O `run` vai buscar o código ele próprio, por isso guarda as credenciais do git
uma vez, como utilizador da aplicação:
`git config credential.helper store && git fetch`, ou uma deploy key só de
leitura. Com um vhost Apache gerido, o `install` verifica o certificado que o
vhost indica (`/etc/letsencrypt/live/<certName ou domínio>`) antes de escrever o
vhost. Quando o certificado falta, o `install` oferece-se para pedir um ao
Let's Encrypt: instala o certbot se for preciso e corre
`certbot certonly --apache`, que nunca mexe nos teus vhosts. Pergunta primeiro,
e o domínio já tem de apontar para o servidor. Sem terminal, ou se responderes
que não, para e mostra os comandos. Os tenants em subdomínios precisam de um
wildcard, que só um desafio DNS emite
(`certbot --dns-cloudflare -d <domain> -d '*.<domain>'`), por isso esse emites
tu. Com `caddy()`, é o Caddy que o emite. Depois, faz o deploy:

```sh
sudo -u deploy -H sh -c 'cd /srv/acme && node node_modules/@basaltkit/deploy/dist/bin.js run'
```

::: tip Usa `node`, não `pnpm exec`
Corre os comandos do utilizador da aplicação com
`node node_modules/@basaltkit/deploy/dist/bin.js`. O pnpm 12 e seguintes
reescreve o `pnpm-lock.yaml` quando o lockfile veio de outro pnpm, e o deploy
recusa uma árvore modificada. Se quiseres, embrulha o comando num `deploy.sh` de
duas linhas.
:::

### Como a app recebe o `.env` {#env-file}

Com `pm2()`, o deploy entrega à app o `env.file` que validou (`.env` por
omissão, ou um caminho absoluto como `/etc/acme/api.env`). O pm2 nunca guarda
os valores: regista o ambiente que recebe, no daemon e, com `pm2 save`, no
`~/.pm2/dump.pm2`. Por isso o processo recebe só `NODE_ENV`, `PORT`, `HOST`, o
caminho do ficheiro (`BASALT_ENV_FILE`) e um pequeno preload no `NODE_OPTIONS`.
O Node corre o preload antes do primeiro módulo da app. Só carrega o ficheiro
nos processos que o pm2 gere (onde o pm2 define `pm_id`), nunca no CLI do pm2
nem no seu daemon.

- **Precedência** igual à do `node --env-file`: o que já está exportado ganha,
  por isso o `NODE_ENV`, o `PORT` e o `HOST` do deploy vencem o ficheiro. O
  `--env-file` ou o `dotenv` da própria app continuam a funcionar; carregar duas
  vezes não muda nada.
- **Processos filhos** (`pnpm run` → `node`, workers) herdam os valores como
  qualquer ambiente.
- **Um ficheiro que não se consegue ler** para a app com uma linha,
  `[basalt-deploy] env.file … is not readable (ENOENT)`, nunca um arranque sem
  os segredos.
- **Um `NODE_OPTIONS` definido no ficheiro** é passado antes do preload: de
  outra forma chegaria tarde demais para o node.
- **Mudar um segredo**: edita o ficheiro e corre o `run` (ou
  `pm2 restart <app>-api --update-env`). Depois de um reboot, o `pm2 resurrect`
  volta a ler o ficheiro.
- **Desligar** com `pm2({ loadEnv: false })` quando a app carrega o ambiente ela
  própria. Recebe então só `NODE_ENV`, `PORT` e `HOST`, e o preflight avisa
  quando o script `start` não mostra nenhum carregador.

Antes do `@basaltkit/deploy` 0.10, o processo recebia só `NODE_ENV`, `PORT` e
`HOST`. O `validate` lia o ficheiro e passava, e depois a app arrancava sem os
segredos: `EnvValidationError` e o health check a falhar.

## Deploys do dia a dia no terminal {#terminal}

Tudo o que se segue corre como utilizador da aplicação, no checkout. O output
mostrado é output real do `basalt-deploy` para a aplicação de exemplo `acme`,
tirado das transcrições de teste do modo humano do próprio pacote (cujos
commits são `aaaaaaa` e `bbbbbbb`).

### `plan`: o que uma execução faria {#plan}

O `plan` corre todas as verificações e lista o que o `run` faria. Não pergunta
nada nem muda nada de que uma execução dependa.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js plan

==> preflight

==> plan — nothing below has run
    fetch: git fetch -- origin +refs/heads/master:refs/remotes/origin/master && git merge --ff-only refs/remotes/origin/master
    env: add APP_SECRET (generated)
    env: add PAYCO_CALLBACK_URL (derived from the domain/port)
    env: ask PAYCO_SECRET_TOKEN
    env: ask SUPPORT_EMAIL
    build: pnpm install (frozen), prisma generate --config prisma.config.ts, web build
    validate: src/env.ts against the new .env
    backup: skipped (backup.beforeMigrate is false)
    migrate: prisma migrate deploy + tenant:migrate
    release: pm2 acme-api on 127.0.0.1:3002
    health: http://127.0.0.1:3002/health (Host: acme.example.com), then https://acme.example.com/api/health
    commits: 3 to go out (aaaaaaa → bbbbbbb)
```

A última linha é o que a execução faria deploy: os commits entre o `HEAD` do
checkout e a ponta do branch no remoto. Para os ler, o `plan` faz fetch do
branch para uma ref privada (`refs/basalt-deploy/preview`, apagada a seguir) e
nunca para `refs/remotes/<remote>/<branch>`, a ref de onde o `run` faz merge. O
checkout, o `HEAD` e a ref de tracking ficam como estavam. Um branch reescrito
é assinalado (`the branch was rewritten — … run refuses it`). Se a lista não
puder ser lida (sem rede, um clone shallow, um commit que um force-push levou),
a linha diz `unavailable` e porquê. Isso nunca bloqueia o plan nem o deploy. A
lista completa está no resultado `--json`.

### `run`: fazer o deploy {#run}

O `run` passa por preflight, fetch, env, infra, build, validate, backup,
migrate, release, health e record:

![Um terminal a correr basalt-deploy run: cada passo sob um título "==> passo", linhas "ok" a verde para o .env, a release e os dois health checks, a terminar com "acme bbbbbbb is live at https://acme.example.com" e código de saída 0](/guide/deploy/terminal-run.png)

Um problema no preflight para a execução antes de qualquer alteração:

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js run

==> preflight
    error [git] tracked files are modified on the server:
         M src/app.ts
      → git stash (or commit them where they belong); a deploy builds what is committed
    error preflight: 1 problem(s) above — nothing was changed
```

Quando a nova release não responde, o deploy repõe o commit anterior e sai com
`1`:

```console
==> health
    error the app does not answer on http://127.0.0.1:3002/health

==> restoring the code to aaaaaaa
    pnpm install --frozen-lockfile
    pnpm exec prisma generate --config prisma.config.ts
    pnpm --dir web run build

==> release aaaaaaa
    ok acme-api restarted (pnpm run start, port 3002)
    ok back on aaaaaaa
```

Uma migração falhada fica registada como `failed-migration`, e o deploy mostra
o comando `pg_restore` para o dump que tirou antes de migrar. Uma release que
aplicou uma migração listada em `destructive` nunca é revertida
automaticamente.

### `status` {#status}

O `status` mostra de onde vem o código, as últimas releases (quem fez o deploy
e de onde), o processo, o lock de deploy e um eventual hold:

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js status

==> acme — last 0 release(s)
    source: origin/main (github.com/acme/app)
    no deploy running
    pm2 acme-api: online (pid 4242, /srv/acme)
```

### `request`, `approve`, `approvals`: aprovação a duas pessoas {#approvals}

Com [`policy.approval`](/pt/guide/deploy-config#policy), uma execução precisa da
aprovação de uma segunda pessoa para o commit exacto que traz.

```console
alice$ node node_modules/@basaltkit/deploy/dist/bin.js request --note="release 2026.12"
    ok request 3f9a1c0e5b7d for e8e8e8e (main), by alice (SHA256:…); expires 2026-12-01T10:00:00.000Z
bob$ node node_modules/@basaltkit/deploy/dist/bin.js approve 3f9a1c0e5b7d
    ok request 3f9a1c0e5b7d for e8e8e8e approved by bob: the next run deploys it (until 2026-12-01T10:00:00.000Z)
alice$ node node_modules/@basaltkit/deploy/dist/bin.js run
```

O `approvals` lista os pedidos e o seu estado (pending, approved, used, expired).
O pedido, a aprovação e a release que o usou ficam todos no
[log de auditoria](#audit). Na interface, o **Plan & deploy** mostra o pedido, um
botão **Request approval**, e **Approve** para a segunda pessoa; o **Deploy…**
espera por um pedido aprovado.

### `restore-drill`: testar o último dump {#restore-drill}

Um backup só vale o seu último restore. O `restore-drill` restaura o dump mais
recente (ou `--dump=<ficheiro>`, um da pasta de backups) numa base de dados
temporária ao lado da real, conta as tabelas e apaga a base temporária. A base
real nunca é escrita. Fica com o lock do deploy, por isso um drill nunca coincide
com uma migração, e fica registado no [log de auditoria](#audit), passe ou falhe.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js restore-drill
    ok /var/lib/basalt/acme/backups/20261130T090000-e8e8e8e.dump restores: 42 table(s) in 6s (scratch database acme_drill_20261130t101500, dropped)
```

O utilizador da base de dados precisa de `CREATEDB`. Corre-o com agendamento
(cron, como utilizador da app) para guardar prova de que os backups restauram.

### `audit`: o log de auditoria {#audit}

O `audit` lista as últimas entradas de `<state dir>/audit.log`: todas as
releases e holds, com quem, de onde, que chave SSH e qualquer override da
política. Não fica com o lock.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js audit --verify
    ok audit log intact: 214 entries chained, head 3f9a1c0e5b7d2a48 (compare with the chain= of the last syslog line), /var/lib/basalt/acme/audit.log
$ node node_modules/@basaltkit/deploy/dist/bin.js audit --format=csv --since=2026-01-01 > deploys-2026.csv
```

O `--verify` percorre a cadeia e sai com 1 na primeira linha partida, dizendo
qual é. O `--format=csv` ou `--format=json` escreve todas as entradas no stdout,
para um auditor ou uma folha de cálculo. As células CSV que uma folha de cálculo
executaria como fórmula vão entre aspas como texto. O `--since=<data>` guarda as
entradas a partir dessa data.

### `notify`: testar as notificações {#notify}

O `notify` envia uma mensagem de teste a cada destino do
[`notify`](/pt/guide/deploy-config#notify) e diz como cada um respondeu. Não
fica com o lock. O `--event=<e>` envia antes a mensagem de um evento, por
exemplo `--event=rolled-back`.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js notify
    ok slack:SLACK_DEPLOY_WEBHOOK: sent (200)
    error webhook:OPS_WEBHOOK: OPS_WEBHOOK is not set (in /var/lib/basalt/acme/deploy.env or the environment)
```

### `metrics`: o que resta no servidor {#metrics}

O `metrics` lê o disco, a memória, a carga e o que o Docker guarda no servidor.
Só lê: não usa o lock, por isso pode correr durante um deploy. O [ecrã
Servidor](#ui-server) da interface mostra os mesmos números.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js metrics

==> acme — web-1
    disk /: 96% used, 2.3 GB free of 48.0 GB (/srv/acme, /var/lib/docker)
    memory: 3.1 GB available of 7.8 GB; swap 0.0 GB free of 0.0 GB
    load: 0.52 0.71 0.80 on 4 CPU(s)
    docker images: 19.2 GB (10.6 GB reclaimable)
    docker build cache: 8.1 GB (0.0 GB reclaimable)
    image acme:eeb498c: 0.9 GB (in use)
    image acme:0a2acf0: 0.9 GB
!!  [disk] / (/srv/acme, /var/lib/docker) is nearly full: 96% used, 2.3 GB free of 48.0 GB — a build would fail half-way, and the run log with it
```

Só nomeia as imagens desta app. As imagens de outras aplicações no mesmo
servidor aparecem somadas, nunca listadas: apagá-las cabe a essas aplicações.
O `metrics` nunca apaga nada.

Desde a 0.13.6, a primeira linha diz **com que é que o servidor corre a app**, e
o `--json` traz isso em `environment`: o `node` do PATH (o que o deploy usa no
build), o caminho e de onde vem (`nvm`, `system`, `volta`, `fnm`, `asdf`), o
gestor de pacotes, o pm2 e o Node com que corre cada processo desta app, o
Docker (rootless, compose, se o utilizador está no grupo `docker`), o proxy, o
sistema, os endereços do próprio servidor, para onde resolve o domínio, o estado
do zero-downtime (cor a servir, `current.sock`, se o proxy aponta para ele) e o
certificado. Tudo na mesma chamada, com umas quantas sondas `--version` locais:
sem ida extra ao servidor e sem agente. Vem com dois avisos: o pm2 a correr a app
com outro Node que não o do build (o pm2 guarda o interpretador com que arrancou)
e o zero-downtime ligado com o proxy ainda no porto TCP. O IP público **não** é
consultado: isso exigiria perguntar a terceiros.

```console
    environment: node v24.18.0 (nvm, ubuntu) · pnpm 11.8.0 · pm2 5.4.2 · apache 2.4.58 · Ubuntu 24.04.1 LTS
```

O `plan` mostra a mesma linha primeiro, antes do que um run faria.

O `plan` e o `run` verificam os mesmos discos antes do build: avisam abaixo de
8 GB livres ou a partir de 90 % ocupado, e param abaixo de 3 GB livres ou a
partir de 95 %. Um build que fica sem disco a meio falha com o erro menos
legível do Docker, e o log da execução escrito entretanto fica cortado a meio
de uma linha. Para fazer o deploy mesmo assim, passa `--skip=disk`.

### `commits`: o que mudou {#commits}

O `commits` lista os commits entre duas releases, ou o que um rollback tiraria
de produção. Só lê: sem lock, sem fetch.

```sh
node node_modules/@basaltkit/deploy/dist/bin.js commits --from=<sha> --to=<sha>
node node_modules/@basaltkit/deploy/dist/bin.js commits --rollback [--to=<sha>]
```

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js commits --rollback
    commits: 2 would leave (bbbbbbb → aaaaaaa)
    - bbbbbbb Fix rounding in VAT totals (Ana, 2026-10-20T11:40:03Z)
    - 1f3c2d9 Invoices: add due_date column (Ana, 2026-10-20T10:02:41Z)
```

O `--rollback` resolve o destino exatamente como o `rollback`. Cada lista
inclui toda a ancestralidade, por isso os commits que um merge trouxe também
aparecem (o merge vem marcado `[merge]`). Cada lado tem no máximo 50 commits,
com o total real. Quando o histórico divergiu, os dois lados são listados. O
texto de um commit é do autor: o deploy retira os caracteres de controlo e
limita o comprimento, e um valor do `.env` numa mensagem de commit é redigido
em `--json`.

### Releases sem corte {#zero-downtime}

Com `pm2({ zeroDowntime: true })` ou `compose({ zeroDowntime: true })` (0.13.0, [RFC 0012](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0012-deploy-zero-downtime.md)),
uma release nunca deixa um corte, e uma release que falha o health check nunca
serve um pedido.

O proxy aponta para um caminho que nunca muda, `/run/basalt/<app>/current.sock`,
um link que o deploy move. Uma release arranca a cor que não está a servir
(`<app>-api-blue` ou `<app>-api-green`) no seu próprio socket e verifica a saúde
aí. Só então move o link, de forma atómica. A cor anterior acaba o que estava a
servir durante `drainSeconds`, e depois pára. Uma falha de saúde pára a nova cor
e deixa a antiga a servir. Uma falha no verify depois da troca volta a mover o
link.

A app não precisa de mudar nada: o preload que o deploy já dá aos processos do
pm2 transforma o `listen(PORT)` da app num listen no socket da cor.

Passar uma app existente leva três passos, sem corte:

1. Põe `zeroDowntime: true`. Corre o `install-plan` e o comando de root: o
   install cria `/run/basalt/<app>` (2770, o utilizador da app, o grupo do proxy,
   declarado ao `systemd-tmpfiles`) e deixa o proxy na porta.
2. Faz deploy. O proxy ainda aponta para a porta TCP, por isso o processo actual
   continua a servir; a nova release arranca no seu socket.
3. Corre outra vez o `install-plan` e o comando de root: o install vê o
   `current.sock` e escreve o vhost (ou o site do Caddy) com o socket. O deploy
   seguinte remove o processo antigo.

Com `apache({ managed: false })`, muda tu as linhas `ProxyPass` no passo 3; o
`basalt-deploy vhost` mostra-as. Ainda não suportado: `caddy({ onDemandTls })`.

Com `compose()`, o deploy escreve `<state dir>/compose.zero.yml`. Aí,
`<serviço>-blue` e `<serviço>-green` estendem o serviço upstream do teu ficheiro:
não publicam porta, montam `/run/basalt/<app>`, e recebem o preload no
`NODE_OPTIONS` (depois do que a imagem já define). Os outros serviços arrancam
com `--no-deps`, por isso nada recria a cor que está a servir. O teu serviço
upstream fica como está: mantém a porta TCP durante a passagem, e pára quando o
proxy aponta para o socket. Dentro do contentor de cada cor, a porta da app
continua também aberta, por isso os healthchecks do contentor e as chamadas a
`<serviço>:<porta>` continuam a funcionar. Uma imagem que corre com o seu próprio
utilizador (`USER app`) recebe o grupo do diretório dos sockets (`group_add`) para
criar o seu socket. O serviço upstream não pode definir `container_name`.

### `rollback` e holds {#rollback}

```sh
node node_modules/@basaltkit/deploy/dist/bin.js rollback              # a última release saudável
node node_modules/@basaltkit/deploy/dist/bin.js rollback --to=<sha>   # uma release à tua escolha
```

Um rollback repõe **apenas o código**: a base de dados mantém as suas
migrações, e o `.env` fica como está agora. O commit antigo é construído e
arrancado com os valores **atuais**. Quando a release de que sais também mudou
um valor de que o código antigo depende — uma porta, uma variável renomeada —
repõe o valor antigo com o `env` antes do rollback. Um `script` do pm2 alterado
não precisa de nada: o processo é recriado com o script configurado, em vez de reiniciar o comando antigo.
Um rollback manual recusa um checkout com alterações locais e
**retém** (hold) o commit que deixou. Um `run` agendado não volta a fazer o
deploy desse commit até o branch avançar. Para o fazer à mesma, de forma
deliberada:

```sh
node node_modules/@basaltkit/deploy/dist/bin.js run --unhold
```

Sem nada para onde voltar, o rollback falha:

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js rollback
    error no earlier release to go back to; pass --to=<sha>
```

### Um deploy de cada vez, e códigos de saída {#exit-codes}

O `run`, o `env`, o `rollback` e o `install` tomam um lock no diretório de
estado. Um segundo deploy é recusado, e a mensagem diz quem tem o lock. O
primeiro Ctrl-C para o `run` no fim do passo atual. A partir da release, o
comando termina primeiro.

| Código de saída | Significado |
|---|---|
| `0` | concluído |
| `1` | falhou, ou foi recusado (um problema no preflight, um commit retido, uma release falhada) |
| `3` | outro deploy tem o lock; nada foi feito |
| `130` | parado por um sinal (um segundo sinal termina o processo de imediato: `130`/`129`/`143`) |

Opções úteis: `--skip=fetch,backup,tls,disk`, `--config=<file>`,
`--actor=<name>` (registado com a release; por omissão `$BASALT_DEPLOY_ACTOR`,
senão `$USER`) e, com uma [`policy`](/pt/guide/deploy-config#policy),
`--override="<motivo>"` e `--yes=<app>`. O `--json` muda para o modo máquina: eventos NDJSON, usados
pela interface e por scripts. O modo máquina também permite execuções
destacadas: `run --json=1 --detach`, `attach <runId> --json --follow` e
`cancel <runId>`. Vê o
[README do pacote](https://github.com/basaltkit/basalt/tree/main/packages/deploy#machine-mode-json).

## Fazer deploy a partir da interface local {#ui}

A interface precisa de um servidor onde já se fez um deploy a partir de um
terminal, como acima, e de uma conta SSH (o utilizador da aplicação) à qual já
consegues chegar com `ssh`.

### Arrancar a interface {#start-the-ui}

Na tua máquina, nunca no servidor:

```console
$ npx @basaltkit/deploy-ui@0.5.0
basalt-deploy-ui: listening on http://127.0.0.1:53119/ (this machine only)
basalt-deploy-ui: targets in ~/.config/basalt/deploy-targets.json
```

Abre o browser com um código de uso único no URL, válido durante 120 segundos.
Com `--no-open`, mostra o URL em vez de abrir o browser. Numa máquina
partilhada com outros utilizadores, usa `--pair`: o browser abre sem o código,
e escreves o código curto de emparelhamento que o terminal mostra. Fixa uma versão exata,
porque esta ferramenta lida com os teus segredos de deploy. Outras opções:
`--targets=<file>`, `--ssh=<absolute path>`, `--idle-minutes=<n>` (por omissão
15). Não há opção `--host` nem `--port`: a interface escuta sempre em
`127.0.0.1`, numa porta escolhida pelo sistema operativo.

A interface para ao fim de 15 minutos de inatividade. Um log ao vivo aberto ou
um comando em curso mantém-na ativa. Para a parar, usa **Quit** na página ou
carrega em `Ctrl-C`. As execuções destacadas continuam no servidor.

### Adicionar um target {#add-a-target}

Um target é um servidor: um destino SSH e o diretório do checkout. Em
**Targets**, escolhe **Add a target**:

![O formulário "Add a target": nome staging-eu, destino SSH acme-staging-eu (um alias Host), checkout /srv/acme, node on the server com um caminho do nvm, e a caixa Protected](/guide/deploy/ui-target-add.png)

| Campo | |
|---|---|
| Name | `a-z`, `0-9`, `-`. A chave da interface; nunca entra num comando. |
| SSH destination | `[user@]host`, ou um alias `Host` do teu `~/.ssh/config` |
| Port | opcional; senão o teu `~/.ssh/config`, senão 22 |
| Checkout on the server | o caminho absoluto do checkout da aplicação |
| node on the server | caminho absoluto opcional, [para o nvm](#node-path) |
| Config file | opcional, relativo ao checkout (por omissão `deploy.config.ts`) |
| Protected | o deploy e o rollback exigem que escrevas o nome do target |

Os targets ficam no teu diretório de configuração, em
`~/.config/basalt/deploy-targets.json` (`%APPDATA%\basalt\` no Windows),
escritos com `0600`, nunca no repositório da aplicação. O ficheiro não contém
segredos. Diz para onde vão a tua chave e as respostas do `.env` que escreves,
por isso um commit num repositório partilhado não o pode alterar.

Depois escolhe **Check connection**. Um target que funciona responde com a
versão do deploy, o protocolo e o nome do servidor. Por baixo vês que app é
realmente esse target: o nome da app e de onde vem o seu código
(`github.com/acme/app (main)`, a partir do `@basaltkit/deploy` 0.9.0):

![A página Targets: três targets (staging, production marcado como protegido, preview) e um aviso verde "staging answers: @basaltkit/deploy 0.9.0, protocol 1, host web-1.example.com" com "app acme · git.example.com/acme/app (main)" por baixo](/guide/deploy/ui-targets.png)

### Chaves SSH: `~/.ssh/config` {#ssh-config}

A interface corre o `ssh` em modo batch: nunca pede palavra-passe, frase-passe
nem confirmação da chave do servidor. Chaves, jump hosts e proxies vão para o
`~/.ssh/config`, e o target indica o alias:

```ssh-config
Host acme-prod
  HostName prod.example.com
  User deploy
  Port 2222
  IdentityFile ~/.ssh/acme_deploy
  IdentitiesOnly yes
```

- O **`IdentityFile`** com **`IdentitiesOnly yes`** faz o ssh oferecer apenas
  essa chave. Sem `IdentitiesOnly`, o ssh oferece primeiro todas as chaves do
  teu agente, e um servidor com um `MaxAuthTries` baixo pode recusar-te antes de
  ver a chave certa.
- **Uma chave com frase-passe** tem de estar no teu agente:
  `ssh-add ~/.ssh/acme_deploy` (no macOS, `ssh-add --apple-use-keychain`).
- **Verifica primeiro num terminal.** O `ssh acme-prod` tem de funcionar sem
  perguntas. A interface faz exatamente o que esse comando faz.

### A primeira ligação: `known_hosts` {#known-hosts}

A interface passa sempre `StrictHostKeyChecking=yes`, por isso recusa um
servidor que nunca verificaste, diga o que disser a tua configuração (o
`accept-new` não se aplica). Liga-te uma vez a partir de um terminal, compara
a impressão digital com a do próprio servidor
(`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, corrido no servidor) e
responde `yes`:

```sh
ssh acme-prod true
```

Até o fazeres, o **Check connection** mostra o erro `host-key`:

![Um aviso vermelho na página Targets: "this host's key is not in your known_hosts, or it changed [host-key]", com a sugestão "connect once from a terminal (ssh deploy@192.0.2.30) and check the fingerprint"](/guide/deploy/ui-error-host-key.png)

### O `node` com nvm {#node-path}

O `ssh host cmd` arranca uma shell não interativa, que não lê os ficheiros onde
o nvm, o fnm ou o volta põem o `node` no `PATH`. Se a verificação indicar
`no-node`, pergunta a uma shell de login no servidor onde está o `node`, e
põe esse caminho no campo **node on the server** do target:

```sh
ssh acme-prod 'bash -lc "command -v node"'
# /home/deploy/.nvm/versions/node/v22.11.0/bin/node
```

A partir do `@basaltkit/deploy` 0.5.1, o deploy também põe esse diretório em
primeiro lugar no `PATH` de tudo o que lança (`pnpm`, os scripts da aplicação).
Ativa o pnpm que o teu `packageManager` declara nesse Node com
`corepack enable`.

Isto cobre os comandos do utilizador da aplicação. Os comandos de root
(`bootstrap`, `install`) correm através de `sudo -H npx`, que precisa de um Node
do sistema ao lado do do nvm:

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### Status {#ui-status}

O **Status** mostra o que corre agora no servidor: a release atual, o
processo, o lock e a última execução. Carrega uma vez quando escolhes um target.
Escolhe **Refresh** para o carregar de novo; a interface não faz polling.

Atrás de um proxy (deploy 0.13.5), o Status abre com um cartão **Application**: o
endereço da app como link, **Open the app**, e a API, o health check e o padrão
dos tenants. A barra de cima mostra o domínio como link em todos os ecrãs, e uma
execução bem-sucedida acaba com um botão que abre a app. Os links abrem num
separador novo; a interface só transforma em link endereços `https://` com um
nome de host simples.

![A página Status do staging, com a origem git.example.com/acme/app (main) na barra de cima: release atual b7e4c19d2a0f (saudável, deploy por alice via ui, migração 20261010_add_invoices), processo pm2 acme-api a correr, lock livre, última execução com saída 0](/guide/deploy/ui-status.png)

A barra no topo mostra sempre onde estás: o target, o seu destino SSH e
checkout e, depois de o servidor responder, o nome do servidor, a versão do
deploy, a aplicação e a sua origem (o endereço do remoto sem credenciais, e o
ramo).

#### Quando o deploy do servidor é mais antigo {#older-deploy}

A página usa funcionalidades de versões recentes do `@basaltkit/deploy`: as
listas de commits (0.8.0), a origem da app (0.9.0) e o [ecrã Servidor](#ui-server) (0.12.0). Quando o servidor corre
uma mais antiga, a versão do deploy na barra fica em âmbar, e o **Status** e o
**Check connection** dizem o que falta e como atualizar:

![A página Status com um aviso âmbar: "This server runs @basaltkit/deploy 0.6.0; this page uses features up to 0.9.0", as funcionalidades em falta, o comando pnpm add -D @basaltkit/deploy@^0.9.0, e que o primeiro deploy ainda corre a 0.6.0](/guide/deploy/ui-status-behind.png)

O servidor corre sempre a versão **que o lockfile da app fixa**, nunca a mais
recente do npm. Por isso, no repositório da app, corre `pnpm add -D
@basaltkit/deploy@^0.9.0`, faz commit e push. Depois faz um deploy: esse deploy
ainda corre a versão antiga, e o seu `pnpm install --frozen-lockfile` instala a
nova. A partir do comando seguinte, o servidor já a usa. Entretanto nada fica
bloqueado: uma funcionalidade em falta simplesmente não aparece.

### Servidor {#ui-server}

O **Server** corre o [`metrics`](#metrics) no servidor: os discos face aos
limites que um deploy usa, a memória e a swap, a carga e o Docker (imagens, cache
de build, volumes, as imagens desta app e quais estão a correr) e, desde a
0.13.6, o cartão **Ambiente**: o Node e de onde vem (nvm ou do sistema), as
ferramentas, o sistema, os endereços, para onde resolve o domínio (e se é este
servidor), o zero-downtime e o certificado. Carrega quando abres o ecrã; escolhe
**Refresh** para o ler outra vez.

A página nunca apaga nada. No Docker, mostra os comandos que libertam espaço
(`docker builder prune`, e `docker rmi` para as imagens desta app que não estão a
correr), para os correres no servidor. O deploy guarda as imagens das últimas
releases (`runtime.keepImages`) para um rollback não precisar de build: apagar
uma faz esse rollback reconstruir. Um servidor com um deploy anterior à 0.12
diz isso mesmo, com a versão que traz o comando.

### Frota {#ui-fleet}

Uma **frota** é um conjunto de vários destinos de uma app com deploy em conjunto:
dois servidores de API atrás de um balanceador, ou um servidor por região
(deploy-ui, [RFC 0013](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0013-deploy-fleet.md)).
Declara-a no ficheiro de destinos:

```json
"fleets": [{ "name": "prod", "targets": ["prod-1", "prod-2", "prod-3"], "batch": 1, "protected": true }]
```

O **Fleet → Deploy fleet…** corre primeiro o `plan` em todos os servidores. Nada
é lançado em lado nenhum sem que todos os planos estejam limpos, sem perguntas e
(com `policy.approval`) com um pedido aprovado. Depois faz deploy de `batch`
servidores de cada vez, acompanha cada execução até ao fim e pára na primeira
falha: os servidores a seguir não são tocados. Cada servidor mantém o seu health
check e o seu rollback; os que já receberam o deploy ficam com a nova release. O
**Stop after this batch** deixa acabar o lote em curso e não começa nada novo.

### Entrega {#ui-delivery}

O **Delivery** corre o [`audit`](#audit) no servidor (deploy 0.13.0) e mostra:

- se a cadeia do log de auditoria está íntegra, e a sua cabeça;
- as quatro métricas [DORA](https://dora.dev/guides/dora-metrics-four-keys/) dos
  últimos 30 ou 90 dias, cada uma com o seu nível de desempenho de 2023:
  - **frequência de deploy**: execuções que chegaram à produção, por semana;
  - **lead time das mudanças**: a mediana do tempo do commit à release (as
    execuções a partir da 0.13.0 registam-no);
  - **taxa de falha das mudanças**: a parte dessas execuções revertida, pelo
    deploy ou à mão;
  - **tempo de reposição**: dessa release até à release saudável que a
    substituiu;
- as últimas entradas: quem, de onde, que chave SSH, qualquer override da
  política.

O **Download CSV** guarda as entradas que a página tem (as últimas 500). Para o
log inteiro, corre `audit --format=csv` no servidor. A página calcula as
métricas ela própria: o servidor não guarda nada para isso.

### Plan & deploy {#plan-and-deploy}

**Plan & deploy → Run plan** corre o `plan` no servidor. Nada muda lá. Primeiro
vêm as findings, cada uma com o ID da verificação e uma correção. Um erro
bloqueia o deploy até o corrigires no servidor e escolheres **Plan again**:

![Plano com uma finding bloqueante: "ERROR [git] tracked files are modified on the server: M src/app.ts", correção "git stash (or commit them where they belong)", e um aviso C8 sobre o certificado](/guide/deploy/ui-plan-blocking.png)

Sem erros, a página mostra o plano e o formulário com o que a execução vai
perguntar:

![Plan & deploy: um aviso C8 sobre a expiração do certificado com a correção "certbot renew", os três commits que vão sair (b7e4c19 → e31d0a7), a lista do que uma execução faria (fetch, env, build, validate, backup, migrate, release, health) e o formulário "What the run will ask"](/guide/deploy/ui-plan.png)

**What will go out** lista os commits que a execução faria deploy, do mais
recente para o mais antigo, com autor e data. Um merge vem marcado, e os
commits que traz aparecem com ele. Se o branch foi reescrito no remoto, o
cartão avisa que uma execução o recusaria e lista os commits que só o servidor
tem. Se a lista não puder ser lida, o cartão diz porquê, e o **Deploy…**
continua a funcionar.

Com uma [`policy`](/pt/guide/deploy-config#policy) (deploy 0.13.0): quando só a
política bloqueia (um congelamento, a janela, as verificações, a assinatura), a
página di-lo e mostra o campo **motivo para ultrapassar a política**. O
**Deploy…** fica activo quando o motivo tem 10 caracteres, e o motivo fica
registado com a release. Com `confirm: true`, o diálogo de confirmação pede
para escrever o nome da app.

![What will go out: 57 commits de d4d4d4d a e8e8e8e, do mais recente para o mais antigo: um merge do pull request #218, três commits de Ana Silva e renovate[bot], um assunto longo cortado com reticências, e "+ 52 older commits not shown — the server sends at most 50 per list"](/guide/deploy/ui-plan-commits.png)

### O formulário do `.env` {#env-form}

As perguntas vêm do `env.ask` no `deploy.config.ts`. As respostas secretas são
campos de palavra-passe. São enviadas uma vez, pelo teu ssh, para o deploy no
servidor, e os campos são esvaziados depois do envio. A interface nunca as
guarda.

![O formulário "What the run will ask": um campo secreto PayCo token, uma escolha Region, um Support address opcional com valor por omissão, uma secção Advanced e os botões "Write .env only…" e "Deploy…"](/guide/deploy/ui-env-form.png)

- **Write .env only…** corre o `env`: o `.env` e a infraestrutura dedicada, sem
  build nem reinício. Usa-o numa primeira configuração.
- **Advanced → Attended** corre o deploy ligado à página: para no passo
  seguinte se a página fechar ou a interface terminar. Por omissão, uma execução
  é **destacada** (detached), por isso fechar a tampa do portátil não a para.
- Quando um commit está retido, aparece uma caixa **Deploy anyway**. É o
  `run --unhold`.

### Confirmar {#confirm}

**Deploy…** abre uma confirmação que repete o destino, o checkout, o nome do
servidor e a aplicação. Avisa quando a execução vai migrar a base de dados. O
foco começa em **Cancel**, nunca no botão destrutivo:

![O diálogo de confirmação "Deploy to staging?" com deploy@staging.example.com · /srv/acme · host web-1.example.com · app acme, "This will migrate the database." e os botões Cancel e Deploy](/guide/deploy/ui-dialog-deploy.png)

Se o ficheiro de targets mudou depois de o diálogo abrir, a interface não envia
nada e mostra os novos valores.

### A execução ao vivo {#live-run}

A página da execução mostra os passos com os respetivos tempos e o log ao vivo.
O output do build e das migrações vem marcado com a origem (`[pnpm]`,
`[prisma]`, `[vite]`). O log segue a linha mais recente enquanto estás no fundo;
se subires para ler, fica onde está, com **↓ Latest lines** para voltar e seguir
de novo:

![Uma execução ao vivo no passo backup: lock, preflight, fetch, env, infra, build e validate concluídos com tempos; o log mostra o fetch b7e4c19 → e31d0a7, o output do build e o pg_dump para /var/lib/basalt/acme/backups, e um aviso C8 aparece em Findings](/guide/deploy/ui-run-live.png)

No fim, a página mostra a release, o seu URL e as suas migrações:

![A execução terminada: "Release e31d0a7c4b9f: ok", https://acme.example.com, migrações 20261011_add_refunds, "Finished: exit 0", os treze passos concluídos](/guide/deploy/ui-run-finished.png)

### Voltar a ligar e cancelar {#reattach-cancel}

- **Uma ligação que cai** volta a ligar-se sozinha, a partir do evento
  seguinte, sem falhas nem linhas duplicadas.
- **Stop watching** deixa a execução a correr no servidor. **Re-attach** volta
  a acompanhá-la, e **Show from the start** reproduz o log inteiro.
- **A partir de outra sessão** (um novo separador, depois de reiniciar a
  interface, ou a partir do terminal de um colega), o **Status** mostra a
  **Active run** com um botão **Attach**, e a **Last run** com **Show its log**.
- **Abrir a interface com um deploy a correr** (fechaste o terminal dele, ou a
  página) volta a acompanhar essa execução de imediato, desde o início. A
  **Run** também a oferece, e um plano ou uma execução recusados porque outro
  deploy tem o lock trazem **Watch that run**.
- **Cancel…** pede ao deploy para parar na fronteira do passo seguinte antes da
  migração. A partir da migração, o deploy termina primeiro.
  **Cancel again (stop now)…** abre uma segunda confirmação, separada: termina
  o deploy a meio do passo, uma migração pode ficar aplicada a meio, e o log
  contém o comando de restauro do dump anterior ao deploy. É o servidor que
  decide de que cancelamento se trata, por isso um cancelamento já enviado de
  um terminal conta.
- **Um deploy lançado à mão** (`run`, `env` ou `rollback` num terminal, por
  cron ou em CI) escreve o mesmo log de execução que as execuções da própria
  interface, a partir do deploy 0.13.2. A interface acompanha-o como qualquer
  outra: **Active run**, **Attach**, **Show its log**. O log guarda o que o
  deploy reporta (passos, linhas, achados, o resultado) e, a partir da 0.13.4,
  o output de uma ferramenta em stream (um build, o `docker compose up`), com
  os valores do `.env` ocultados. Esse output aparece no terminal à medida que
  chega; as ferramentas veem um pipe, não um terminal, por isso o Docker mostra
  o progresso simples em vez do animado.

### Histórico e rollback {#history}

O **History** lista as últimas 10 releases que o servidor registou: o commit e
o seu assunto, o estado, o ator, a forma como correu (`ui`, `ssh`, …), o
endereço do cliente, as migrações e o dump tirado antes delas. A seta de uma
linha abre os commits que essa release trouxe em relação à anterior. São lidos
uma vez do servidor e guardados durante a sessão.

![History: quatro releases com o assunto dos commits; a mais recente está aberta e mostra os três commits que trouxe, entre eles um merge do pull request #212; em baixo, o cartão Roll back com "Back to: the last healthy release (the deploy decides)", Preview changes e Roll back…](/guide/deploy/ui-history.png)

**Roll back** volta à última release saudável, ou a uma que escolhas em **Back
to**. Tal como no terminal, repõe apenas o código e retém o commit que deixa.
**Preview changes** lista os commits que sairiam de produção. **Roll back…**
volta a ler essa lista nesse momento e mostra-a na confirmação:

![A confirmação do rollback: "Back to the last healthy release — c3c3c3c now", uma lista vermelha "Leaves production 3" com três commits de faturas, e "The commit it leaves is held until the branch moves on"](/guide/deploy/ui-dialog-rollback-commits.png)

A página envia o mesmo pedido que enviaria sem a pré-visualização: com **the
last healthy release**, é o deploy que escolhe o destino quando corre. Se
escolher um commit diferente do pré-visualizado (porque entretanto houve um
deploy), a execução avisa. Uma pré-visualização que falhe nunca bloqueia o
rollback. O rollback corre destacado, e a página abre o respetivo log ao vivo.

### Targets protegidos {#protected}

Marca a produção como **Protected**. A barra do topo passa a mostrar uma faixa
vermelha e um selo **PROTECTED** em todas as páginas. O Status mostra o aviso
de hold, uma execução ativa de outra pessoa e o lock que ela detém:

![Status do target protegido production: selo vermelho PROTECTED na barra do topo, um aviso de commit retido "Commit 4c8e2a6f0b3d is held since 2026-10-07 by bob, rolled back to 9a1f3c7", uma execução ativa de bob com um botão Attach, e o lock detido pelo pid 5100](/guide/deploy/ui-status-protected.png)

O deploy, o **Write .env only** e o rollback num target protegido exigem que
escreva o nome do target no diálogo. O botão fica desativado até o nome
coincidir:

![O diálogo "Roll back production?" com o selo PROTECTED, "Back to the last healthy release — 9a1f3c7 now.", o commit que sai de produção e o nome escrito só em parte, por isso o botão Roll back continua desativado](/guide/deploy/ui-dialog-rollback-protected.png)

### Idioma {#language}

A página fala inglês e português. Antes de haver sessão, segue o idioma do
browser (`pt-AO`, `pt-PT`, `pt-BR` → português; qualquer outro → inglês). O
seletor no fundo da barra lateral muda todos os ecrãs de uma vez, e a escolha
fica guardada como `"locale"` no teu ficheiro de targets para o próximo
arranque. As datas seguem a variante do idioma do teu browser.

Só as palavras da própria página são traduzidas. O que o `@basaltkit/deploy`
do servidor imprime — títulos dos passos, linhas do log, findings, os seus
erros — aparece exactamente como chegou, tal como qualquer recusa do servidor
local que a página não conheça.

![O ecrã Estado em português: «Release actual», «Processo», «Lock» e «Última execução», com o seletor de idioma em Português no fundo da barra lateral](/guide/deploy/ui-status-pt.png)

### Num telemóvel ou numa janela estreita {#narrow}

O layout passa a uma coluna: a navegação transforma-se em separadores e a barra
do target quebra em várias linhas.

<img src="/guide/deploy/ui-phone.png" alt="A interface de deploy com a largura de um telemóvel: o seletor de target e os separadores no topo, a página da execução com Cancel… e Stop watching, e a lista de passos no passo backup" width="320">

## Resolução de problemas {#troubleshooting}

Os erros de ligação mostram um código curto entre parênteses retos. A interface
nunca tenta corrigi-los sozinha; cada um corresponde a algo que fazes num
terminal.

| A interface diz | Código | O que fazer |
|---|---|---|
| the server refused your SSH key | `auth` | A chave está no teu agente (`ssh-add -l`)? O `ssh <destino>` funciona num terminal? Define `IdentityFile` e `IdentitiesOnly yes` ([Chaves SSH](#ssh-config)). |
| your SSH key needs its passphrase, and ssh runs here in batch mode | `passphrase` | Adiciona a chave ao teu agente: `ssh-add`. |
| this host's key is not in your known_hosts, or it changed | `host-key` | Liga-te uma vez num terminal e verifica a impressão digital ([known_hosts](#known-hosts)). Se a chave mudou sem estares à espera, para e descobre porquê. |
| node was not found on the server for a non-interactive shell | `no-node` | Define o **node on the server** do target com um caminho absoluto ([nvm](#node-path)). |
| the checkout has no installed @basaltkit/deploy | `no-deploy` | Corre o `pnpm install` no checkout uma vez, a partir de um terminal. |
| the target's dir does not exist on the server | `no-dir` | Verifica o caminho do checkout do target. |
| the host name does not resolve | `resolve` | Verifica o destino SSH, ou o alias `Host` no `~/.ssh/config`. |
| the connection timed out / was refused | `timeout` / `refused` | O servidor está ligado, e o sshd escuta nessa porta? |
| no protocol output from the server | | A conta tem uma shell de login POSIX (`sh`, `bash`, `zsh`)? O `@basaltkit/deploy` é recente o suficiente para ter `--json`? |

Estas vêm do próprio preflight do deploy, e aparecem como findings no plano e
no log de uma execução:

| Finding | Significado | Correção |
|---|---|---|
| `[state-dir]` `/var/lib/basalt/<app>` is missing or not reachable by this user | O estado do deploy (histórico de releases, lock, dumps) fica no checkout. | Corre o `install-plan`, depois o comando de root que ele mostra. O `install` dá o diretório ao utilizador (`0700`) e torna o diretório pai acessível. |
| `[dumps]` database dumps go to … inside the checkout, and git does not ignore them | Um dump da base de dados inteira poderia ir parar a um commit. | Acrescenta `/.basalt/` ao `.gitignore`, ou corre o `install` uma vez, para os dumps irem para `/var/lib/basalt/<app>/backups`. |
| `[dumps]` … inside the Docker build context | Um `COPY . .` pô-los-ia na imagem. | Acrescenta `.basalt` ao `.dockerignore`, ou corre o `install` uma vez. |
| `[dumps]` dump(s) left in `backups/predeploy` (the old place) | Já nada os apaga. | Move-os para junto dos novos, ou apaga-os. |
| `[C9]` node is not on PATH / older than `engines.node` | Falta a toolchain que o deploy vai chamar, ou é demasiado antiga. | Define o caminho do `node` do target, ou instala o Node que o `engines.node` pede. |
| `[C9]` pnpm is not on PATH, ou outra major que não a declarada em `packageManager` | | `corepack enable`. Passa então a correr a versão declarada. |
| `[C9]` pm2 / docker compose is not available to this user | | `npm i -g pm2` como utilizador da aplicação, depois `pm2 startup`; para o compose, verifica o Docker e o grupo `docker` do utilizador. |
| `[disk]` … is nearly full / is getting full | Abaixo de 3 GB livres (ou a 95 %) um build falharia a meio; abaixo de 8 GB (ou a 90 %) os próximos deploys podem não caber. | Liberta espaço no servidor: vê o [`metrics`](#metrics) ou o [ecrã Servidor](#ui-server). O `--skip=disk` faz o deploy mesmo assim. |

Achados dos controlos ([conceitos](/pt/guide/deploy-operations)):

| Achado | Significado | Correção |
|---|---|---|
| `[policy.window]` outside the deploy window | A `policy.windows` não permite deploys agora. | Faz deploy dentro da janela, ou `--override="<porquê>"` (na interface: o campo do motivo). |
| `[policy.freeze]` deploys are frozen until … | Está ativo um período de `policy.freeze`. | Espera, ou `--override="<porquê>"`. |
| `[policy.checks]` / `[policy.signed]` | O commit que chega não está verde no GitHub, ou não está assinado por uma chave permitida. | Corrige o commit; ou `--override="<porquê>"`. |
| `[policy.confirm]` | A execução precisa do nome da app escrito. | Num terminal, escreve-o; senão `--yes=<app>`. |
| `[policy.approval]` | Não há um pedido aprovado para este commit. | `basalt-deploy request`, e depois outra pessoa `approve <id>`. O `--override` não ajuda. |
| `[zero-downtime]` `/run/basalt/<app>` does not exist | O `zeroDowntime` está ligado e o install ainda não criou a pasta dos sockets. | `install-plan`, e depois o comando de root. |
| `[zero-downtime]` … sets `container_name` | Duas cores não podem partilhar um nome de contentor. | Tira o `container_name` do serviço upstream. |
| `the proxy still targets the TCP port` (aviso) | A release escuta no socket, o proxy ainda está na porta. | Passa o proxy para o `current.sock` ([passar uma app](/pt/guide/deploy-operations#zero-move)). |
| `SIGHUP: stopping after this step` num log | O terminal ou a sessão SSH que lançou a execução fechou. | Lança deploys longos pela interface, ou em `tmux` ([acompanhar](/pt/guide/deploy-operations#watching)). |

Um commit retido (`run` recusado com `held`) não é um erro a corrigir: faz
push de uma correção (o hold termina quando o branch avança), ou usa **Deploy
anyway** (`--unhold`). Um código de saída `3` (`locked`) significa que outro
deploy está a correr. Quem o detém aparece na página Status.

Um `run log damaged at line N` ao acompanhar uma execução quer dizer que o log
dela não pôde ser reproduzido para além dessa linha. É quase sempre um disco que
encheu enquanto a execução escrevia. A mensagem diz como a execução terminou
(`the run ended with exit code …`), e o **Status** tem a release dela. Liberta
espaço antes do próximo deploy.

## Segurança: o que a interface pode e não pode fazer {#security}

**Pode** fazer o que a tua conta SSH pode fazer no servidor, como utilizador da
aplicação: `status`, `plan`, `env`, `run`, `attach`, `cancel` e `rollback`,
cada um como uma invocação de `ssh` do
`node node_modules/@basaltkit/deploy/dist/bin.js <command> --json=1 --via=ui`
da própria aplicação, fixado pelo lockfile.

**Não pode:**

- **correr os comandos do root**, nem os que escrevem código. O `install`, o
  `bootstrap` e o `init` não estão acessíveis a partir da interface.
- **ser alcançada a partir de outra máquina.** Escuta em `127.0.0.1` e numa
  porta escolhida pelo sistema operativo, nunca em `0.0.0.0` nem `localhost`, e
  nada fica à escuta no servidor.
- **ser controlada por outra página web.** Aceita uma única sessão do browser:
  um código de arranque de uso único, trocado por um token guardado nesse
  separador, não um cookie. Cada pedido é verificado quanto ao `Host`, à
  `Origin` e ao token exatos, e a interface nunca envia cabeçalhos CORS. A CSP é
  estrita e o enquadramento em frames é negado.
- **enfraquecer o teu ssh.** Passa sempre `BatchMode=yes`,
  `StrictHostKeyChecking=yes` e `ForwardAgent=no`, só com argv e com `--` antes
  do destino.
- **guardar os teus segredos.** Viajam do browser → loopback → stdin do `ssh`,
  nunca em argv, no ambiente, num ficheiro, num log ou no URL. O deploy
  retira-os de todos os eventos que escreve no servidor.
- **confiar no output do servidor.** Cada linha é validada e mostrada apenas
  como texto, por isso um build que imprime um evento falso aparece como uma
  simples linha de log.

Os seus limites: numa máquina partilhada com outros utilizadores, o código de
arranque fica visível nos argumentos do programa que abre o browser durante um
instante. Se outra pessoa o reclamar, o teu separador falha de forma visível e
o terminal avisa; o `--pair` elimina esse intervalo. Quando o terminal disser que a interface parou, fecha o
separador. O modelo de ameaças completo está no
[RFC 0009](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0009-deploy-local-ui.md).

### Quem corre o quê: a fronteira de confiança {#trust-boundary}

| Quem | Corre | Pode alterar |
|---|---|---|
| o utilizador da aplicação | `env`, `run`, `rollback`, `plan`, `status`, `install-plan`; a própria aplicação | o checkout (`deploy.config.ts`, `node_modules`, todos os ficheiros), o seu `.env`, o diretório de estado |
| root | `bootstrap`, `install`, a partir de uma cópia da ferramenta que pertence ao root | tudo |

O root nunca corre código do utilizador da aplicação. O `install` lê o plano de
instalação, que só contém dados, e valida de novo cada campo. Como root, o
`install` e o `bootstrap` recusam correr a partir de ficheiros que outro
utilizador possa alterar (o checkout, a cache npm de um utilizador, um Node por
utilizador). Os comandos do utilizador da aplicação recusam correr como root.

## Ver também {#see-also}

- [Ir para Produção](/pt/guide/production): a checklist, e
  [Build e envio](/pt/guide/production#build-e-envio) para o caminho do Dockerfile.
- [Backups PostgreSQL](/pt/guide/backup): backups agendados para além do dump
  anterior à migração.
- [Referência do `deploy.config.ts`](/pt/guide/deploy-config): todas as
  opções, o valor por omissão de cada uma e um exemplo.
- Os READMEs do `@basaltkit/deploy` e do `@basaltkit/deploy-ui`: aplicações
  Docker Compose, infraestrutura externa e hooks em detalhe.
- RFCs [0006](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0006-basalt-deploy.md)
  (o pipeline), [0008](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0008-deploy-machine-protocol.md)
  (modo máquina), [0009](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0009-deploy-local-ui.md)
  (a interface) e [0010](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0010-deploy-seaweedfs.md)
  (SeaweedFS no lugar do MinIO).
