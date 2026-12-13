import { execFileSync } from 'node:child_process'

/** Applies the migrations to the test database before the suite (no-op without one). */
export default function setup(): void {
  const url = process.env['UNIVERSITY_ACADEMIC_TEST_DATABASE_URL']
  if (!url) return
  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
    stdio: 'pipe',
    env: { ...process.env, UNIVERSITY_ACADEMIC_DATABASE_URL: url },
  })
}
