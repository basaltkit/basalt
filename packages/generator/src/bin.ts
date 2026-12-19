#!/usr/bin/env node
// `basalt-generate`: see generate-bin.ts.
import { runGenerateBin } from './generate-bin.js'

process.exitCode = await runGenerateBin(process.argv.slice(2))
