# BasaltKit agent skill

An [Agent Skill](https://agentskills.io) that teaches coding agents (OpenCode,
Claude Code and other agents that read `SKILL.md` skills) to build, debug,
test and review applications on BasaltKit — grounded in the framework's code
and validated against published packages.

```
skills/basaltkit/
├── SKILL.md                     # entry point: activation, step 0, hard rules, workflow, index
├── references/                  # loaded on demand, one domain per file
│   ├── verify-installed-api.md  # versions, real exports, doc↔code divergences, upgrades
│   ├── architecture.md          # monolith vs services, single vs multi-tenant, planes, boundaries
│   ├── core.md                  # app, plugins, DI, ctx(), hooks, metadata, errors
│   ├── http.md                  # route(), Zod, meta keys, errors, guards, edge plugins
│   ├── auth-permissions.md      # auth, Gate, policies, teams, API keys
│   ├── tenancy.md               # resolvers, meta.tenant, fail-closed scoping, tenancy.run
│   ├── data-prisma.md           # prismaPlugin, db(), transactions, migrations, stores
│   ├── events-outbox-queues.md  # events, outbox, jobs, scheduler
│   ├── audit.md
│   ├── storage-files-notifications.md
│   ├── config-observability-deploy.md
│   ├── cli-generator.md         # basalt CLI, make:*, ai:doctor
│   ├── testing.md
│   ├── troubleshooting.md       # code → cause → fix; framework vs app
│   └── review-checklist.md
├── examples/                    # validated, runnable module + plugin + tests
├── tests/acceptance/            # acceptance runs of the skill by a cold agent (app + EVALUATION.md)
└── scripts/validate.sh          # re-validates examples on a fresh app
```

## Install

The skill is a folder; the directory name must stay `basaltkit` (it matches
`name:` in the frontmatter).

**Claude Code**

```bash
# for every project on this machine
ln -s "$(pwd)/skills/basaltkit" ~/.claude/skills/basaltkit
# or for one app only (commit it with the app)
mkdir -p .claude/skills && cp -R /path/to/basalt/skills/basaltkit .claude/skills/
```

Claude Code loads the skill when a task matches its description (a project
depending on `@basaltkit/*`, Basalt APIs mentioned); you can also invoke it as
`/basaltkit`.

**OpenCode**

```bash
# global
mkdir -p ~/.config/opencode/skills && ln -s "$(pwd)/skills/basaltkit" ~/.config/opencode/skills/basaltkit
# per project
mkdir -p .opencode/skills && cp -R /path/to/basalt/skills/basaltkit .opencode/skills/
```

OpenCode also discovers the Claude-compatible (`.claude/skills/`,
`~/.claude/skills/`) and agent-compatible (`.agents/skills/`,
`~/.agents/skills/`) folders, so one install under `~/.claude/skills` serves
both tools (unless `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`). A project skill
overrides a global one with the same name. Skills load on demand through
OpenCode's `skill` tool; allow it in `opencode.json` if your permission
config restricts tools.

**Other agents** (Codex, Cursor, Gemini CLI, …): any agent that supports the
Agent Skills format reads the same folder; otherwise reference `SKILL.md`
from the agent's instructions file (`AGENTS.md`) and let it open the
`references/` files it points to.

Prefer a symlink to this repository's copy over a copy: updates to the skill
then reach every project.

## Maintain

1. After a framework release, run `scripts/validate.sh` (see
   `examples/README.md`). Fix the examples first, then the references they
   back.
2. Re-check `references/verify-installed-api.md` §5 (divergences) against
   the docs and code; drop entries that were fixed.
3. Bump `metadata.validated-against` in `SKILL.md`.
4. Keep `SKILL.md` short — details go to a reference file.
