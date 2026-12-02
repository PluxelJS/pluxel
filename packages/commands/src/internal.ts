/** Framework integration only; command authors use the root entry. */
export { isCommandResult } from './internal/result'
export { sameJsonFact } from './internal/json'
export { isSignalError, linkAbortSignals } from './internal/signal'
export { definePublishedCommand } from './define'
export type { PublishedCommandConfig, PublishedCommandDescriptor } from './types'
export { assertCommandWireSchema } from './wire-schema'
