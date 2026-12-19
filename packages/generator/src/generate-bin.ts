/**
 * `basalt-generate <command>` (BK-023): the generator commands that need
 * nothing from the app, run without booting it. `basalt prisma:fields` goes
 * through the app's CLI, which imports `src/app.ts` — and an app that imports
 * the generated module cannot load before the module exists (a clean checkout,
 * a fresh install, a first deploy). This bin reads the schema and writes the
 * module with the app untouched, so `postinstall` / `db:generate` can call it:
 *
 *   "db:generate": "prisma generate && basalt-generate prisma:fields"
 */
import { consoleIo, parseArgv, type CommandDefinition } from '@basaltkit/cli'
import { modelFieldsCommand } from './commands.js'

/** The app-free commands. */
const COMMANDS: readonly CommandDefinition[] = [modelFieldsCommand()]

export async function runGenerateBin(argv: string[], io = consoleIo()): Promise<number> {
  const { command, args, flags } = parseArgv(argv)
  const found = COMMANDS.find((c) => c.name === command)
  if (!found) {
    if (command !== undefined && command !== 'help' && flags['help'] !== true) io.error(`basalt-generate: unknown command "${command}".`)
    io.log('Usage: basalt-generate <command> [--flags] — runs without loading the app')
    for (const c of COMMANDS) io.log(`  ${c.name} ${c.usage ?? ''}  ${c.description ?? ''}`.trimEnd())
    return command === undefined || command === 'help' || flags['help'] === true ? 0 : 1
  }
  // These commands read files only: no app, no container.
  return (await found.handle({ args, flags, io } as unknown as Parameters<CommandDefinition['handle']>[0])) ?? 0
}
