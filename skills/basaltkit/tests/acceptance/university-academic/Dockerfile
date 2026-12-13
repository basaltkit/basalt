# syntax=docker/dockerfile:1
# Production image for a Basalt app (the create-basalt layout): `pnpm build`
# compiles src/ to dist/ and the image runs dist/src/server.js on plain
# node — no tsx, no TypeScript at runtime.
#
#   docker build -t my-app .
#   docker run -p 3000:3000 -e APP_SECRET=… -e DATABASE_URL=… my-app
#
# Configuration comes from the environment (nothing loads .env here, and
# .dockerignore keeps it out of the image). Database migrations are NOT run
# by the image: apply them before rolling out (`pnpm db:deploy` in CI).
#
# Installs with pnpm from pnpm-lock.yaml. An app on npm/yarn/bun replaces the
# pnpm install / exec / run / prune lines with its own package manager's.
ARG NODE_VERSION=22
ARG PNPM_VERSION=11

FROM node:${NODE_VERSION}-slim AS build
ARG PNPM_VERSION
# Non-interactive pnpm: without it `pnpm prune` in a workspace (a --ui app's
# web/) aborts with ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY.
ENV CI=true
WORKDIR /app
RUN npm install -g pnpm@${PNPM_VERSION}
COPY . .
# Full install: the build needs the devDependencies (typescript, prisma).
RUN pnpm install --frozen-lockfile
# The Prisma client (when the app has a schema) is generated into ./generated.
RUN if [ -f prisma/schema.prisma ]; then pnpm exec prisma generate; fi && mkdir -p generated
RUN pnpm run build
# Drop the devDependencies (tsx, typescript, prisma CLI, generators, the AI
# bridge): none of them may ship. --ignore-scripts keeps the app's postinstall
# (`prisma generate`, a dev tool) from running again.
RUN pnpm prune --prod --ignore-scripts

FROM node:${NODE_VERSION}-slim AS run
ENV NODE_ENV=production
ENV PORT=3000
# Path the HEALTHCHECK probes: the scaffold's /health route by default; set
# /readyz when the app registers healthPlugin().
ENV HEALTHCHECK_PATH=/health
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/generated ./generated
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + process.env.HEALTHCHECK_PATH).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/src/server.js"]
