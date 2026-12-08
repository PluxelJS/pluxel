import { TaggedError, type AnyTaggedError } from 'better-result'
import type { CommandJsonValue } from './types'

export class InputValidationError extends TaggedError('InputValidationError')<{
	readonly message: string
	readonly issues: readonly {
		readonly path?: readonly (string | number)[]
		readonly code?: string
		readonly message: string
	}[]
	readonly cause?: unknown
}> {}

export class ForbiddenError extends TaggedError('ForbiddenError')<{
	readonly message: string
	readonly retryable?: boolean
}> {}

export class ContextRequiredError extends TaggedError('ContextRequiredError')<{
	readonly message: string
	readonly missing: readonly string[]
}> {}

export class CommandRejectedError extends TaggedError('CommandRejectedError')<{
	readonly reason: string
	readonly message: string
	readonly details?: CommandJsonValue
}> {}

export class CommandNotFoundError extends TaggedError('CommandNotFoundError')<{
	readonly message: string
}> {}

export class DependencyError extends TaggedError('DependencyError')<{
	readonly message: string
	readonly retryable?: boolean
	readonly cause?: unknown
}> {}

export class TimeoutError extends TaggedError('TimeoutError')<{
	readonly message: string
	readonly retryable?: boolean
	readonly cause?: unknown
}> {}

export class AbortedError extends TaggedError('AbortedError')<{
	readonly message: string
	readonly cause?: unknown
}> {}

export class PublicationGoneError extends TaggedError('PublicationGoneError')<{
	readonly message: string
	readonly expectedDigest?: string
}> {}

export class InternalCommandError extends TaggedError('InternalCommandError')<{
	readonly message: string
	readonly cause?: unknown
}> {}

export class OutputEncodingError extends TaggedError('OutputEncodingError')<{
	readonly message: string
	readonly cause?: unknown
}> {}

/** Standard command failures. A publication may also declare its own tagged errors. */
export type CommandFailure =
	| InputValidationError
	| ForbiddenError
	| ContextRequiredError
	| CommandRejectedError
	| CommandNotFoundError
	| DependencyError
	| TimeoutError
	| AbortedError
	| PublicationGoneError
	| InternalCommandError
	| OutputEncodingError

export type CommandErrorClass<E extends AnyTaggedError = AnyTaggedError> = abstract new (
	...args: never[]
) => E
