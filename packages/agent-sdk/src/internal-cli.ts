/** Official pluxel command mounting. Metadata is eager; execution and failure dependencies are lazy. */
export { agentHostCommands, devCommonArgs } from './cli/manifest'
export { validateCommandOptions } from './cli/options'
export { printValue, printDevFailure, printCommandFailure } from './cli/output'
export { parseInput, readBoundedFile } from './cli/input'
