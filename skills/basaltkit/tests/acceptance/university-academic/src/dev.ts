// Development entrypoint (`pnpm dev`). `pnpm start` runs the compiled server,
// where an unset NODE_ENV counts as production: secrets are then required.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Development loads .env (when present) like `node --env-file=.env`: a variable
// already exported in your shell still wins, the file only fills in what is
// missing. Only development opts into NODE_ENV=development, below.
const envFile = fileURLToPath(new URL('../.env', import.meta.url))
if (existsSync(envFile)) process.loadEnvFile(envFile)

process.env['NODE_ENV'] ??= 'development'
await import('./server.js')
