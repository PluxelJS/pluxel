/** Framework integration only; command authors use the root entry. */
export { isCommandResult } from './internal/result'
export { sameJsonFact } from './internal/json'
export { isSignalError, linkAbortSignals } from './internal/signal'
export { definePublishedCommand, preparePublishedCommand } from './define'
export type { CommandErrorClass } from './failures'
export type {
	CommandExports,
	PublishedCommandConfig,
	PublishedCommandDescriptor,
	ReadonlyWire,
} from './types'
export { assertCommandWireSchema } from './wire-schema'
