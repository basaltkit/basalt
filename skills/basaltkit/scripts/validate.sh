#!/usr/bin/env bash
# Re-validates the skill's examples against the CURRENT published @basaltkit/* packages:
# scaffolds a fresh create-basalt --prisma app, applies examples/, migrates a Postgres
# database and runs typecheck, tests, build and ai:doctor.
#
# Usage:
#   DATABASE_URL=postgres://user:pass@127.0.0.1:5432/skill_check scripts/validate.sh [workdir]
#   CREATE_BASALT="node /path/to/packages/create-app/dist/cli.js" … (test an unreleased create-basalt)
#
# The database is migrated and seeded by the script: point it at a throwaway database.
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${1:-$(mktemp -d)}"
: "${DATABASE_URL:?set DATABASE_URL to a throwaway PostgreSQL database}"
CREATE_BASALT="${CREATE_BASALT:-pnpm dlx create-basalt@latest}"
APP="$WORK/prisma-app"

echo "› scaffolding into $APP"
mkdir -p "$WORK"
(cd "$WORK" && $CREATE_BASALT prisma-app --prisma --pm=pnpm -y)

cd "$APP"
# The app reads PRISMA_APP_DATABASE_URL first (src/env.ts, prisma.config.ts).
grep -v '^PRISMA_APP_DATABASE_URL=' .env > .env.tmp && mv .env.tmp .env
echo "PRISMA_APP_DATABASE_URL=$DATABASE_URL" >> .env

pnpm install
# The CLI boots the app, and prismaPlugin({ assertMigrated: true }) refuses an unmigrated
# database: migrate the scaffold's own schema first.
pnpm db:migrate --name init
pnpm add @basaltkit/audit @basaltkit/audit-prisma @basaltkit/events-prisma @basaltkit/queue \
  @basaltkit/permissions @basaltkit/permissions-prisma
pnpm add -D @basaltkit/ai

# Dev-only ai:* commands are registered in bin/basalt.ts, never in src/.
node - <<'EOF'
const fs = require('node:fs')
const file = 'bin/basalt.ts'
let s = fs.readFileSync(file, 'utf8')
if (!s.includes('aiCommands')) {
  s = s.replace(
    "const { prismaSyncCommand } = await import('@basaltkit/prisma')",
    "const { prismaSyncCommand } = await import('@basaltkit/prisma')\nconst { aiCommands } = await import('@basaltkit/ai')",
  )
  s = s.replace('commands: [...generatorCommands(), prismaSyncCommand()],', 'commands: [...generatorCommands(), ...aiCommands(), prismaSyncCommand()],')
  fs.writeFileSync(file, s)
}
EOF

pnpm basalt prisma:sync --yes
printf '\n' >> prisma/schema.prisma
cat "$SKILL_DIR/examples/prisma/invoice.prisma" >> prisma/schema.prisma

cp -R "$SKILL_DIR/examples/src/." src/
cp -R "$SKILL_DIR/examples/tests/." tests/

pnpm db:migrate --name skill_examples
pnpm db:generate
pnpm db:seed

rm -f tsconfig.tsbuildinfo
set -a; . ./.env; set +a   # vitest does not load .env; the integration test skips without a URL
pnpm typecheck
pnpm test
pnpm build
pnpm basalt ai:doctor || echo "ai:doctor reported findings (see above) — review them"

echo
pnpm basalt info
echo "✓ examples validated in $APP"
