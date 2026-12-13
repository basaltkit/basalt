import { defineConfig } from 'vitest/config'

// Integration tests run against a real PostgreSQL. When
// UNIVERSITY_ACADEMIC_TEST_DATABASE_URL is set they use THAT database (migrated
// by tests/global-setup.ts), so the suite never writes into your dev database.
// Vitest loads no .env: `set -a; . ./.env; set +a; pnpm test`.
const testDatabaseUrl = process.env['UNIVERSITY_ACADEMIC_TEST_DATABASE_URL']

export default defineConfig({
  test: {
    globalSetup: ['tests/global-setup.ts'],
    env: testDatabaseUrl ? { UNIVERSITY_ACADEMIC_DATABASE_URL: testDatabaseUrl, NODE_ENV: 'test' } : { NODE_ENV: 'test' },
    // Integration files share one database: run them one after another.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
