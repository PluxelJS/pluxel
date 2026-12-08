import { TaggedError, isTaggedError, type AnyTaggedError } from 'better-result'
import type { CommandJsonValue } from './types'

export type ArgumentSyntaxReason =
	| 'input_too_long'
	| 'dangling_escape'
	| 'unterminated_quote'
	| 'duplicate_parameter'
	| 'missing_value'
	| 'unexpected_positional'
	| 'unknown_parameter'
	| 'invalid_number'
	| 'invalid_integer'
	| 'invalid_boolean'
	| 'invalid_choice'
	| 'invalid_json'

export interface ArgumentSyntaxDetails {
	readonly reason: ArgumentSyntaxReason
	readonly parameter?: string
	readonly at?: { readonly start?: number; readonly end?: number; readonly raw?: string }
	/** Canonical argv spellings that are close to the rejected input. */
	readonly suggestions?: readonly string[]
	/** Closed string values accepted by the parameter. */
	readonly allowedValues?: readonly string[]
}

export interface CommandConfigErrorDetails {
	/** Canonical Plugin definition reference for a Host publication. */
	readonly definition?: string
	readonly command?: string
	readonly field?: string
	readonly reason?: string
	/** Schema location for configuration failures that apply below a top-level field. */
	readonly path?: readonly (string | number)[]
}

export class ArgumentSyntaxError extends TaggedError('ArgumentSyntaxError')<{
	readonly message: string
	readonly details: ArgumentSyntaxDetails
	readonly cause?: unknown
}> {}

export class CommandConfigError extends TaggedError('CommandConfigError')<{
	readonly message: string
	readonly details?: CommandConfigErrorDetails
	readonly cause?: unknown
}> {}

export class InputValidationError extends TaggedError('InputValidationError')<{
	readonly message: string
	readonly issues: readonly {
		readonly path?: readonly (string | number)[]
		readonly code?: string
		readonly message: string
	}[]
	readonly cause?: unknown
}> {}

type RetryableFailureProps = {
	readonly message: string
	readonly retryable?: boolean | undefined
}
type FailureConstructor = abstract new (...args: never[]) => object

function hasRetryableFailureTag(value: unknown, tag: string): boolean {
	return (
		isTaggedError(value) &&
		value._tag === tag &&
		typeof value.message === 'string' &&
		(!('retryable' in value) ||
			value.retryable === undefined ||
			typeof value.retryable === 'boolean')
	)
}

/** Permissions and commands may issue this failure independently. */
export class ForbiddenError extends TaggedError('ForbiddenError')<RetryableFailureProps> {
	static override is<C extends FailureConstructor>(
		this: C,
		value: unknown,
	): value is InstanceType<C> {
		return (
			value instanceof this ||
			(Object.is(this, ForbiddenError) && hasRetryableFailureTag(value, 'ForbiddenError'))
		)
	}
}

type ForbiddenFailure = AnyTaggedError & RetryableFailureProps & { readonly _tag: 'ForbiddenError' }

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

export class DependencyError extends TaggedError('DependencyError')<
	RetryableFailureProps & { readonly cause?: unknown }
> {
	static override is<C extends FailureConstructor>(
		this: C,
		value: unknown,
	): value is InstanceType<C> {
		return (
			value instanceof this ||
			(Object.is(this, DependencyError) && hasRetryableFailureTag(value, 'DependencyError'))
		)
	}
}

export class TimeoutError extends TaggedError('TimeoutError')<{
	readonly message: string
	readonly retryable?: boolean | undefined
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
	| ForbiddenFailure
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

const reservedCommandTags = {
	AbortedError: true,
	ArgumentSyntaxError: true,
	CommandConfigError: true,
	CommandDomainError: true,
	CommandNotFoundError: true,
	CommandRejectedError: true,
	ContextRequiredError: true,
	DependencyError: true,
	ForbiddenError: true,
	InputValidationError: true,
	InternalCommandError: true,
	OutputEncodingError: true,
	PublicationGoneError: true,
	TimeoutError: true,
} satisfies Record<
	CommandFailure['_tag'] | 'CommandDomainError' | 'ArgumentSyntaxError' | 'CommandConfigError',
	true
>

/** Validate declared failures using the tag from the Better Result base constructor. */
export function assertDomainErrorClasses(errors: readonly CommandErrorClass[] | undefined): void {
	if (errors === undefined) return
	const invalid = () =>
		new CommandConfigError({
			message: 'Expected domain error classes derived from TaggedError',
			details: { field: 'errors' },
		})
	if (!Array.isArray(errors)) throw invalid()
	for (const error of errors) {
		if (typeof error !== 'function' || !(error.prototype instanceof Error)) throw invalid()
		let base = error
		for (;;) {
			const parent = Object.getPrototypeOf(base)
			if (parent === Error) break
			if (typeof parent !== 'function' || !(parent.prototype instanceof Error)) throw invalid()
			base = parent
		}
		// TaggedError assigns its tag on construction. Read its base without invoking domain constructors.
		if (!Object.hasOwn(base.prototype, 'toJSON') || !Object.hasOwn(base.prototype, 'match'))
			throw invalid()
		const sample: unknown = Reflect.construct(base, [])
		if (!isTaggedError(sample) || !sample._tag.trim()) throw invalid()
		if (Object.hasOwn(reservedCommandTags, sample._tag))
			throw new CommandConfigError({
				message: 'Reserved command error tag ' + sample._tag,
				details: { field: 'errors' },
			})
	}
}
