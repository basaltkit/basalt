# Operar em produção: os conceitos

O [Deploy para um servidor](/pt/guide/deploy) é o manual: cada comando e cada
ecrã. A [Referência do deploy.config.ts](/pt/guide/deploy-config) lista cada
opção. Esta página explica as ideias por trás deles: o que protege uma release,
como funciona um deploy sem corte, e o que fazer quando algo corre mal num
servidor real. Cada secção liga à referência para os detalhes.

Tudo aqui é do `@basaltkit/deploy` 0.13 e do `@basaltkit/deploy-ui` 0.7 ou
posteriores. Cada funcionalidade fica desligada até a configurares, exceto a
verificação do dump antes de uma migração (`backup.verify`).

## Quem corre o quê {#who-runs-what}

Há três sítios envolvidos, e cada um tem o seu papel:

| Onde | Quem | Faz |
|---|---|---|
| A tua máquina | tu, no browser | A interface de deploy. Só escuta em `127.0.0.1` e comanda o servidor pelo **teu** `ssh`, como utilizador da app. Não guarda segredos. |
| O servidor, como utilizador da app | `basalt-deploy run`, `plan`, … | Cada deploy: fetch, `.env`, build, backup, migrate, release, health check, registo. Nunca root. |
| O servidor, como root, uma vez | `basalt-deploy install` | O que precisa de root: a pasta de estado, os ficheiros do proxy, a pasta dos sockets. Corre a partir de uma cópia que o root controla, numa versão fixa. |

O deploy guarda os seus ficheiros na **pasta de estado**,
`/var/lib/basalt/<app>/` (0700, do utilizador da app). Nada daqui vai para o
repositório:

| Ficheiro | O que é |
|---|---|
| `releases.json` | As últimas 100 releases: commit, estado, quem, de onde, migrações, o dump. |
| `audit.log` | Todas as releases, holds, aprovações e drills, para sempre, encadeados por hash ([abaixo](#proof)). |
| `deploy.lock` | Quem tem o deploy neste momento, com o id da execução. |
| `runs/<runId>.ndjson` | O log completo de cada execução, no formato `--json` que a interface lê. |
| `backups/` | Os dumps tirados antes das migrações. |
| `deploy.env` | **Os segredos do próprio deploy**: o URL do Slack, as chaves S3 das cópias externas, um token do GitHub. A app nunca o lê. |
| `compose.zero.yml` | Com zero-downtime em compose: as cores geradas ([abaixo](#zero-downtime)). |

O `deploy.config.ts` vai para o repositório e nunca guarda um segredo. Onde uma
opção precisa de um, dá o nome de uma **chave** do `deploy.env`
(`url: 'SLACK_DEPLOY_WEBHOOK'`) em vez do valor. O deploy lê essa chave do
`deploy.env` e depois do seu próprio ambiente (CI).

## Uma release, passo a passo {#a-release}

Um `run` é uma sequência fixa. Cada passo é um ponto em que um problema pára a
release antes de chegar aos utilizadores:

1. **lock**: um deploy de cada vez por app. Um lock cujo processo já não existe
   (um terminal fechado, uma sessão SSH perdida) é assumido pelo deploy seguinte.
2. **preflight**: o checkout, o `.env`, as portas, os ficheiros do proxy, o TLS,
   o espaço em disco, e as [políticas](#control) que dependem da hora
   (congelamento, janela). Ainda nada mudou.
3. **fetch**: vai buscar a ponta do branch. As políticas sobre o commit (verde no
   CI, assinado, aprovado) são verificadas **antes do merge**, por isso um commit
   recusado nunca chega ao checkout.
4. **env, infra, build**: o `.env`, os serviços dedicados, as imagens ou o build.
5. **backup**: `pg_dump` antes de uma migração, **lido de volta** com
   `pg_restore --list`, e copiado para fora do servidor quando há
   `backup.offsite` ([backups](#backups)).
6. **migrate**: a partir daqui uma falha já não põe o código de volta: uma
   migração não se desfaz sozinha.
7. **release** e **health**: a nova release arranca e tem de responder ao health
   check. Com [zero-downtime](#zero-downtime), fá-lo antes de receber tráfego.
8. **verify**: os URLs e logs que declaraste. Uma falha faz rollback.
9. **record**: `releases.json`, `audit.log`, syslog, notificações.

Uma falha antes da release põe o código de volta e não muda nada do que os
utilizadores veem. Uma falha depois dela faz rollback para a release anterior,
a menos que uma migração esteja marcada como `destructive`.

## Releases sem corte {#zero-downtime}

Sem isto, o `pm2 restart` e o `docker compose up -d` param o processo antigo antes
de o novo responder: uns segundos de `502`. E uma release que falha o health check
já tirou o tráfego do ar antes de o rollback acontecer.

### A ideia: um link que o proxy segue {#zero-idea}

```
Apache / Caddy ──▶ /run/basalt/<app>/current.sock ──link──▶ blue.sock  ◀── release A
                                                            green.sock ◀── release B
```

- A app corre em **duas cores**, cada uma a escutar no seu socket unix em
  `/run/basalt/<app>/`.
- O proxy aponta para **um caminho que nunca muda**, `current.sock`, um link
  simbólico. O root escreve o proxy uma vez. Depois disso, o deploy só move o
  link, o que não precisa de privilégios.
- Uma release arranca a cor que **não** está a servir, verifica a saúde **no seu
  próprio socket**, e só então move o link. A troca é atómica: um link novo, e
  depois `rename(2)` por cima do antigo. Cada pedido vê o alvo antigo ou o novo.
- A cor antiga tem `drainSeconds` (10 por omissão) para acabar o que estava a
  servir, e depois pára.

O que muda quando algo falha:

| O que falha | O que os utilizadores veem |
|---|---|
| A cor nova não arranca, ou falha o health check | Nada. O link nunca mudou; a cor antiga continuou a servir. |
| O `verify` falha depois da troca | O link volta primeiro para trás: um rollback num `rename`. |
| O servidor reinicia | O `/run` fica vazio outra vez. Cada app recria o seu socket, e o `current.sock` passa a apontar para a cor que arranca. |

A app **não precisa de mudar nada**. O deploy dá ao processo um pequeno preload
(pelo `NODE_OPTIONS`) que transforma o `listen(PORT)` da app num listen no socket
da sua cor.

### pm2 e compose {#zero-runtimes}

- **pm2**: dois processos, `<app>-api-blue` e `<app>-api-green`.
- **compose**: o deploy escreve o `compose.zero.yml`, em que `<serviço>-blue` e
  `<serviço>-green` *estendem* o teu serviço upstream. Três detalhes importam com
  imagens reais:
  - **A porta continua aberta dentro de cada contentor.** Cada cor é o seu
    próprio contentor, por isso não há conflito. Os healthchecks do contentor
    (`fetch('http://127.0.0.1:3000/readyz')`) e as chamadas entre serviços
    (`api:3000`) continuam a funcionar.
  - **Uma imagem que corre com o seu próprio utilizador** (`USER app`, em Docker
    rootful) recebe o grupo da pasta dos sockets (`group_add`) e assim consegue
    criar o seu socket. A pasta é `2770`, o utilizador da app e o grupo do proxy
    (`www-data` para o Apache, `caddy` para o Caddy).
  - **O teu serviço não é desligado.** Continua a servir a porta TCP enquanto
    passas para o socket, e pára quando o proxy aponta para o socket. Desligá-lo
    com um profile partiria todos os `depends_on` que o nomeiam.

### Passar uma app existente {#zero-move}

Três passos, e os utilizadores nunca veem um corte:

1. Põe `zeroDowntime: true`, e depois o `install-plan` e o comando de root. O
   install cria `/run/basalt/<app>` e declara-o ao `systemd-tmpfiles`, para ser
   recriado em cada arranque. O proxy fica na porta.
2. Faz deploy. O processo atual continua a servir a porta. A cor nova arranca no
   seu socket, e aparece o `current.sock`.
3. Aponta o proxy para o socket. Um proxy gerido: `install-plan` e o comando de
   root outra vez. Um **vhost Apache não gerido** (`managed: false`): muda tu as
   linhas da API (o `basalt-deploy vhost` mostra-as):

   ```apache
   ProxyPass "/api/" "unix:/run/basalt/<app>/current.sock|http://localhost/" disablereuse=on
   ProxyPassReverse "/api/" "http://localhost/"
   ```

   Depois `apachectl configtest && systemctl reload apache2`. Um reload não corta
   ligações. Antes do reload, confirma que o utilizador do proxy chega ao socket:
   `sudo -u www-data curl --unix-socket /run/basalt/<app>/current.sock
   http://localhost/health`.

O deploy seguinte vê o proxy no socket e pára o processo antigo. A partir daí,
todas as releases são sem corte.

O `disablereuse=on` faz o Apache abrir uma ligação nova por pedido no socket.
Sem ele, o Apache continuaria a mandar pedidos à cor antiga pelas ligações que
já tem abertas.

## Controlo: quem pode fazer deploy do quê, e quando {#control}

As regras estão na `policy` do `deploy.config.ts`. Cada uma é um
erro de preflight com um id `policy.*`; uma recusa não muda nada.

| Regra | Usa-a quando |
|---|---|
| `windows` | Os deploys devem acontecer quando há pessoas para acompanhar: `seg–qui, 09:00–17:00` no teu fuso horário. |
| `freeze` | Um período sem deploys: um lançamento, uma migração do negócio, as férias. |
| `requireChecks` | Só sai um commit verde no GitHub. |
| `requireSigned` | Só sai um commit assinado por uma chave conhecida. |
| `confirm` | Produção: cada execução pede para escrever o nome da app. |
| `approval` | Duas pessoas: uma pede, outra aprova ([abaixo](#approval)). |

O **`--override="<motivo>"`** deixa passar uma execução recusada pelas `windows`,
pelo `freeze`, pelo `requireChecks` e pelo `requireSigned`. O motivo, de pelo
menos 10 caracteres, fica registado na release e segue nas notificações:
contornar uma regra fica sempre à vista. Nunca substitui o `confirm` nem uma
aprovação. Um rollback nunca é parado pelas `windows` nem pelo `freeze`: repor
o serviço não é uma mudança.

Na interface, um plano que só a política bloqueia mostra um campo de **motivo**.
O **Deploy…** fica ativo quando o motivo é longo o suficiente.

### Aprovação a duas pessoas {#approval}

1. Alguém corre `basalt-deploy request` (ou **Request approval** na interface). O
   deploy faz fetch e **fixa o commit exato**.
2. Outra pessoa corre `approve <id>` (ou **Approve** na sua própria interface). O
   servidor recusa a aprovação de quem pediu.
3. O `run` seguinte faz o deploy exatamente desse commit, uma vez, antes de
   `expiresHours`.

As pessoas distinguem-se pela **chave SSH** que abriu a sessão quando o sshd a
expõe ([abaixo](#proof)). Sem isso, só pelo nome declarado, que cada um escolhe.

## Prova: o que aconteceu, e quem o fez {#proof}

- **A chave SSH que fez o deploy.** Com `ExposeAuthInfo yes` em
  `/etc/ssh/sshd_config`, o deploy regista a impressão digital da chave que abriu
  a sessão (`SHA256:…`, o que o `ssh-keygen -lf` mostra). O nome do ator é
  declarado por quem o usa. A chave é a identidade que o servidor consegue
  verificar.
- **O `audit.log`, encadeado por hash.** Uma linha por release, hold, pedido,
  aprovação e drill, para sempre. Cada linha leva o seu SHA-256 e o da linha
  anterior, por isso uma linha editada, removida ou fora de ordem nota-se: o
  `basalt-deploy audit --verify` diz qual. O `--format=csv` exporta-o para um
  auditor.
- **Uma âncora fora do servidor.** Quem controla o servidor podia reescrever o
  ficheiro inteiro e recalcular todos os hashes. Com `audit: { syslog: true }`,
  cada release escreve também uma linha no syslog acabada em `chain=<16 hex>`, a
  cabeça do log nesse momento. Envia o syslog para outro sítio e um log
  reescrito deixa de bater certo.
- **Entrega (DORA).** O ecrã **Delivery** da interface lê o log de auditoria e
  calcula as quatro métricas DORA: deploys por semana, lead time do commit à
  release, a parte das releases revertidas, e o tempo de reposição. Não se guarda
  nada a mais para isso.

## Backups em que podes confiar {#backups}

Um dump que nunca foi restaurado é uma esperança, não um backup. Três camadas:

1. **Verificação** (ligada por omissão): cada dump é lido de volta com
   `pg_restore --list` onde foi feito, antes da migração. Um dump cortado ou
   corrompido pára o deploy antes de fazer diferença.
2. **Cópia externa** (`backup.offsite`): cada dump é copiado para qualquer API
   S3. As chaves estão no `deploy.env`, e o upload envia o ficheiro em stream. Um
   upload recusado pára o deploy, a menos que `required: false`.
3. **Drill** (`basalt-deploy restore-drill`): o dump mais recente é restaurado
   numa base de dados temporária ao lado da real, as tabelas são contadas, e a
   base temporária é apagada. A base real nunca é tocada. Corre-o por cron: o log
   de auditoria guarda cada drill, passe ou falhe.

## Notificações {#notifications}

O `notify` envia ao Slack, ao Teams ou a um webhook assinado uma mensagem quando
uma execução começa e quando cada release acaba. O URL é uma credencial, por isso
fica no `deploy.env`. Uma notificação nunca faz um deploy falhar. O
`basalt-deploy notify` envia uma mensagem de teste.

## Vários servidores {#fleets}

Uma **frota** é um conjunto de vários destinos de uma app, definido no ficheiro
de destinos da interface de deploy. O **Deploy fleet…** corre primeiro o plano em
todos os servidores; nada é lançado sem que todos os planos estejam limpos.
Depois faz deploy de um lote de cada vez e pára na primeira falha. Cada servidor
mantém o seu health check e o seu rollback.

## Acompanhar um deploy {#watching}

Cada deploy escreve o seu log com um id no lock, seja lançado da interface, de um
terminal, de um cron ou de um CI. A interface acompanha qualquer um deles:
**Status → Active run → Attach**. O log segue a linha mais recente enquanto estás
no fundo.

- **A partir da interface**, um deploy corre **destacado** no servidor: fechar o
  browser, ou perder a ligação, não o pára.
- **A partir de um terminal**, um deploy pertence a essa sessão SSH. Quando a
  sessão cai, o deploy recebe `SIGHUP`, pára no fim do passo em curso e põe o
  código de volta. Um build longo (três imagens podem levar 40 minutos) torna
  isto provável. Lança os deploys longos pela interface, ou dentro de `tmux`.

O log da execução oculta os segredos do `.env`. O nome da própria app nunca é
ocultado, mesmo quando uma chave o tem como valor. Dá a essa chave um valor
próprio: uma chave de acesso S3 igual ao nome da app não é um segredo.

## Atualizar o próprio deploy {#upgrading}

O deploy que **corre** é o que está instalado no `node_modules` do checkout. Uma
execução instala a versão nova durante o build, por isso a versão do
`package.json` só vale a partir da execução **seguinte**. Quando a correção está
no próprio preflight, instala-a primeiro à mão:

```bash
git pull --ff-only && pnpm install --frozen-lockfile
```

Os comandos de root (`install`, `bootstrap`) nunca usam a cópia do checkout.
Correm a versão exata que o `install-plan` mostra.

## Lições do primeiro servidor real {#lessons}

Vieram de passar uma app real (uma app compose atrás de um Apache não gerido)
para tudo o que está acima:

- **Disco.** Cada release de uma app com três imagens ocupou cerca de 2,7 GB. O
  deploy guarda as imagens das últimas `keepImages` releases saudáveis para os
  rollbacks, e apaga as mais antigas sozinho. Abaixo de 8 GB livres avisa, abaixo
  de 3 GB recusa: o `docker builder prune` e apagar as imagens de releases
  antigas libertam o espaço.
- **Um segredo curto não é ocultado.** Valores com menos de 6 caracteres não
  podem ser reconhecidos com segurança, e o deploy di-lo (`secret-short`). Usa
  valores longos gerados.
- **nvm.** O deploy corre com o node que o arrancou. O **node no servidor** do
  destino na interface tem de apontar para o mesmo ([nvm](/pt/guide/deploy#node-path)).
- **Um lock órfão não é uma emergência.** O `status` diz quando quem o tinha já
  não existe, e o deploy seguinte assume o lock.
