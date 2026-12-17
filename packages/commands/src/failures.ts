import { TaggedError, isTaggedError, type AnyTaggedError } from 'better-result'
import { compareStrings } from './internal/compare'
import type { CommandJsonValue } from './types'

export type ArgumentSyntaxReason =
	| 'input_too_long'
	| 'invalid_literal_span'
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

const ArgumentSyntaxErrorBase: ReturnType<typeof TaggedError<'ArgumentSyntaxError'>> =
	/* @__PURE__ */ TaggedError('ArgumentSyntaxError')

export class ArgumentSyntaxError extends ArgumentSyntaxErrorBase<{
	readonly message: string
	readonly details: ArgumentSyntaxDetails
	readonly cause?: unknown
}> {
	override readonly name = 'ArgumentSyntaxError'
	readonly code = 'argument_syntax'
}

const CommandConfigErrorBase: ReturnType<typeof TaggedError<'CommandConfigError'>> =
	/* @__PURE__ */ TaggedError('CommandConfigError')

export class CommandConfigError extends CommandConfigErrorBase<{
	readonly message: string
	readonly details?: CommandConfigErrorDetails
	readonly cause?: unknown
}> {
	override readonly name = 'CommandConfigError'
	readonly code = 'command_config'
}

const InputValidationErrorBase: ReturnType<typeof TaggedError<'InputValidationError'>> =
	/* @__PURE__ */ TaggedError('InputValidationError')

export class InputValidationError extends InputValidationErrorBase<{
	readonly message: string
	readonly issues: readonly {
		readonly path?: readonly (string | number)[]
		readonly code?: string
		readonly message: string
	}[]
	readonly cause?: unknown
}> {
	override readonly name = 'InputValidationError'
	readonly code = 'input_validation'
}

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

export { ForbiddenError } from '@pluxel/core/better-result'

type ForbiddenFailure = AnyTaggedError & RetryableFailureProps & { readonly _tag: 'ForbiddenError' }

const ContextRequiredErrorBase: ReturnType<typeof TaggedError<'ContextRequiredError'>> =
	/* @__PURE__ */ TaggedError('ContextRequiredError')

export class ContextRequiredError extends ContextRequiredErrorBase<{
	readonly message: string
	readonly missing: readonly string[]
}> {
	override readonly name = 'ContextRequiredError'
	readonly code = 'context_required'
}

type CommandRejection = {
	readonly reason: string
	readonly message: string
	readonly details?: CommandJsonValue
}

export function isCommandReason(value: unknown): value is string {
	return typeof value === 'string' && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(value)
}

const CommandRejectedErrorBase: ReturnType<typeof TaggedError<'CommandRejectedError'>> =
	/* @__PURE__ */ TaggedError('CommandRejectedError')

export class CommandRejectedError extends CommandRejectedErrorBase<CommandRejection> {
	override readonly name = 'CommandRejectedError'
	readonly code = 'command_rejected'

	constructor(rejection: CommandRejection) {
		if (!isCommandReason(rejection.reason))
			throw new TypeError('Expected a snake_case command rejection reason')
		super(rejection)
	}
}

const CommandNotFoundErrorBase: ReturnType<typeof TaggedError<'CommandNotFoundError'>> =
	/* @__PURE__ */ TaggedError('CommandNotFoundError')

export class CommandNotFoundError extends CommandNotFoundErrorBase<{
	readonly message: string
}> {
	override readonly name = 'CommandNotFoundError'
	readonly code = 'command_not_found'
}

const DependencyErrorBase: ReturnType<typeof TaggedError<'DependencyError'>> =
	/* @__PURE__ */ TaggedError('DependencyError')

export class DependencyError extends DependencyErrorBase<
	RetryableFailureProps & { readonly cause?: unknown }
> {
	override readonly name = 'DependencyError'
	readonly code = 'dependency'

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

const TimeoutErrorBase: ReturnType<typeof TaggedError<'TimeoutError'>> =
	/* @__PURE__ */ TaggedError('TimeoutError')

export class TimeoutError extends TimeoutErrorBase<{
	readonly message: string
	readonly retryable?: boolean | undefined
	readonly cause?: unknown
}> {
	override readonly name = 'TimeoutError'
	readonly code = 'timeout'
}

const AbortedErrorBase: ReturnType<typeof TaggedError<'AbortedError'>> =
	/* @__PURE__ */ TaggedError('AbortedError')

export class AbortedError extends AbortedErrorBase<{
	readonly message: string
	readonly cause?: unknown
}> {
	override readonly name = 'AbortedError'
	readonly code = 'aborted'
}

const PublicationGoneErrorBase: ReturnType<typeof TaggedError<'PublicationGoneError'>> =
	/* @__PURE__ */ TaggedError('PublicationGoneError')

export class PublicationGoneError extends PublicationGoneErrorBase<{
	readonly message: string
	readonly expectedDigest?: string
}> {
	override readonly name = 'PublicationGoneError'
	readonly code = 'publication_gone'
}

const InternalCommandErrorBase: ReturnType<typeof TaggedError<'InternalCommandError'>> =
	/* @__PURE__ */ TaggedError('InternalCommandError')

export class InternalCommandError extends InternalCommandErrorBase<{
	readonly message: string
	readonly cause?: unknown
}> {
	override readonly name = 'InternalCommandError'
	readonly code = 'internal_command'
}

const OutputEncodingErrorBase: ReturnType<typeof TaggedError<'OutputEncodingError'>> =
	/* @__PURE__ */ TaggedError('OutputEncodingError')

export class OutputEncodingError extends OutputEncodingErrorBase<{
	readonly message: string
	readonly cause?: unknown
}> {
	override readonly name = 'OutputEncodingError'
	readonly code = 'output_encoding'
}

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
} satisfies Record<CommandFailure['_tag'] | 'ArgumentSyntaxError' | 'CommandConfigError', true>

/** Capture class identities for execution and canonical tags for the descriptor. */
export function captureDomainErrors<E extends AnyTaggedError>(
	errors: readonly CommandErrorClass<E>[] | undefined,
):
	| { classes: readonly CommandErrorClass<E>[]; reasons: readonly string[] | undefined }
	| undefined {
	if (errors === undefined) return undefined
	const invalid = () =>
		new CommandConfigError({
			message: 'Expected domain error classes derived from TaggedError',
			details: { field: 'errors' },
		})
	if (!Array.isArray(errors) || Reflect.ownKeys(errors).length !== errors.length + 1)
		throw invalid()
	const classes: CommandErrorClass<E>[] = []
	const reasons = new Set<string>()
	for (let index = 0; index < errors.length; index++) {
		const item = Object.getOwnPropertyDescriptor(errors, index)
		if (!item?.enumerable || !('value' in item))
			throw new CommandConfigError({
				message: 'Expected an enumerable data property at errors.' + index,
				details: { field: 'errors', path: [index] },
			})
		const error = item.value as CommandErrorClass<E>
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
		if (!isCommandReason(sample._tag))
			throw new CommandConfigError({
				message: 'Expected a snake_case domain error tag',
				details: { field: 'errors' },
			})
		classes.push(error)
		reasons.add(sample._tag)
	}
	return {
		classes: Object.freeze(classes),
		reasons: reasons.size > 0 ? Object.freeze([...reasons].sort(compareStrings)) : undefined,
	}
}

/** Verify canonical sorted unique snake_case error reasons on detached manifest entries. */
export function assertErrorReasons(value: unknown, path: string): void {
	if (value === undefined) return
	if (!Array.isArray(value) || value.length === 0) {
		throw new TypeError(`Expected a nonempty sorted array at ${path}.errorReasons`)
	}
	let previous: string | undefined
	for (const reason of value) {
		if (!isCommandReason(reason)) {
			throw new TypeError(`Expected a snake_case error reason at ${path}.errorReasons`)
		}
		if (previous !== undefined && compareStrings(previous, reason) >= 0) {
			throw new TypeError(`Expected sorted unique error reasons at ${path}.errorReasons`)
		}
		previous = reason
	}
}
