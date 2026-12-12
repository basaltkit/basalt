export { defineCommand, type CommandDefinition, type CommandContext, type CommandIo } from './command.js'
export { runCli, type RunCliOptions, type CliEnricher } from './runner.js'
export { commandsPlugin } from './plugin.js'
export { consoleIo, memoryIo, renderTable } from './io.js'
export { parseArgv, type ParsedArgv } from './parse.js'
export { commandGroup, commandGroups, renderCommandHelp, renderCommandList, suggestCommands } from './list.js'
export {
  builtinCommands,
  routesCommand,
  routeAllowPattern,
  UNGUARDED_SCOPE_NOTE,
  scheduleListCommand,
  type RouteMetadata,
  type ScheduleMetadata,
} from './builtins.js'
export {
  devCommand,
  runDev,
  bootFailureLines,
  type RunDevOptions,
  resolveDevEntry,
  resolveDevRunner,
  devRouteRows,
  DEV_ENTRY_CANDIDATES,
  type DevRunner,
  type DevRoute,
} from './dev.js'
export {
  upgradeCommand,
  runUpgrade,
  MIGRATIONS,
  renameMachizeScope,
  nodeUpgradeFs,
  type Migration,
  type Edit,
  type UpgradeFs,
  type UpgradeReport,
} from './upgrade.js'
export {
  publishCommand,
  runPublish,
  PUBLISHABLES,
  nodePublishFs,
  type Publishable,
  type PublishableFile,
  type PublishFs,
  type PublishResult,
} from './publish.js'
export { DOCKERFILE, DOCKERIGNORE, CI_WORKFLOW, EDITORCONFIG, PRODUCTION_ENTRY } from './stubs.js'
