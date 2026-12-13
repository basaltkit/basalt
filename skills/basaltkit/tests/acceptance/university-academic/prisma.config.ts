import { loadEnvFile } from 'node:process'
import { defineConfig } from 'prisma/config'

// Prisma loads no .env for you. Like the app's dev entrypoints (src/dev.ts,
// bin/basalt.ts) this mirrors `node --env-file=.env`: a variable already
// exported in your shell still wins, the file only fills in what is missing.
try {
  loadEnvFile('.env')
} catch {
  // No .env file — the variables come from the environment.
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    // UNIVERSITY_ACADEMIC_DATABASE_URL first, bare DATABASE_URL only as a fallback: a
    // stray DATABASE_URL from another project must never decide which database
    // gets migrated.
    url: process.env['UNIVERSITY_ACADEMIC_DATABASE_URL'] ?? process.env['DATABASE_URL'] ?? '',
  },
})
