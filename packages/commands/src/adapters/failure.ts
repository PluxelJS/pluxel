import type { AnyTaggedError } from 'better-result'
import { isCommandReason, type CommandErrorClass } from '../failures'
import { cloneJsonValue } from '../internal/json'
import { isCommandFailureData, type CommandFailureData } from '../internal/result'
import type { CommandJsonValue, ReadonlyWire } from '../types'
import { wireJsonChecks } from './rpc-schema'

type RejectionDetails = { readonly [key: string]: CommandJsonValue }

export type GenericCommandRejection = Extract<
	CommandFailureData,
	{ readonly _tag: 'CommandRejectedError' }
>

export type CommandRejectionData = {
	readonly _tag: 'CommandRejectedError'
	readonly reason: string
	readonly message: string
	readonly details?: CommandJsonValue
}

const errorInternals = [
	'_tag',
	'code',
	'name',
	'message',
	'cause',
	'stack',
	'match',
	'toJSON',
] as const
const privateErrorFields = new Set<string>(errorInternals)
type DomainFields<E> = ReadonlyWire<Omit<E, (typeof errorInternals)[number] | symbol>>

type RejectionProjection<E> = E extends { readonly _tag: infer Reason extends string }
	? ProjectRejection<Reason, DomainFields<E>>
	: never

type ProjectRejection<Reason extends string, Detail> = Omit<
	CommandRejectionData,
	'reason' | 'details'
> & {
	readonly reason: Reason
} & (Detail extends RejectionDetails
		? keyof Detail extends never
			? {}
			: {} extends Detail
				? { readonly details?: Detail }
				: { readonly details: Detail }
		: { readonly details?: RejectionDetails })

/** Public wire rejections declared by this command. All business rejections share CommandRejectedError. */
export type CommandRejectionFailure<Definition> = 'errors' extends keyof Definition
	? Definition extends { readonly errors?: readonly CommandErrorClass<infer E>[] }
		? RejectionProjection<E>
		: never
	: never

/**
 * Public command failure union returned by `readCommandFailure`.
 * Passing a command's `CommandApiErrors<typeof appApi>['path']` narrows `CommandRejectedError` to
 * the command's declared `errors: [...]` contract; omitting the type argument (or when a command
 * declares no `errors`) returns open `GenericCommandRejection` for ad-hoc business rejections.
 */
export type CommandPublicFailure<
	Rejections extends CommandRejectionData = GenericCommandRejection,
> =
	| Exclude<CommandFailureData, { readonly _tag: 'CommandRejectedError' }>
	| ([Rejections] extends [never] ? GenericCommandRejection : Rejections)

function projectFailure(failure: CommandFailureData): CommandFailureData {
	const { _tag, message } = failure
	switch (_tag) {
		case 'InputValidationError':
			return {
				_tag,
				message,
				issues: failure.issues.map(({ path, code, message: issueMessage }) => ({
					message: issueMessage,
					...(path === undefined ? {} : { path: [...path] }),
					...(code === undefined ? {} : { code }),
				})),
			}
		case 'CommandRejectedError':
			return {
				_tag,
				message,
				reason: failure.reason,
				...(failure.details === undefined
					? {}
					: { details: cloneJsonValue(failure.details, wireJsonChecks) as CommandJsonValue }),
			}
		case 'InternalCommandError':
			return { _tag, message: 'Command failed' }
		case 'DependencyError':
		case 'ForbiddenError':
		case 'TimeoutError':
			return {
				_tag,
				message: _tag === 'DependencyError' ? 'Command dependency unavailable' : message,
				...(failure.retryable === undefined ? {} : { retryable: failure.retryable }),
			}
		case 'PublicationGoneError':
			return {
				_tag,
				message,
				...(failure.expectedDigest ? { expectedDigest: failure.expectedDigest } : {}),
			}
		case 'ContextRequiredError':
			return { _tag, message, missing: [...failure.missing] }
		default:
			return { _tag, message }
	}
}

function projectDomainFailure(failure: AnyTaggedError): CommandFailureData {
	if (!isCommandReason(failure._tag)) throw new TypeError('Expected a snake_case domain error tag')
	const details = Object.create(null) as Record<string, CommandJsonValue>
	for (const key of Reflect.ownKeys(failure)) {
		if (typeof key === 'string' && privateErrorFields.has(key)) continue
		const field = Object.getOwnPropertyDescriptor(failure, key)!
		if (!field.enumerable) continue
		if (typeof key !== 'string' || !('value' in field))
			throw new TypeError('Command failure details must be enumerable JSON data properties')
		details[key] = field.value
	}
	return projectFailure({
		_tag: 'CommandRejectedError',
		reason: failure._tag,
		message: failure.message,
		...(Object.keys(details).length > 0 ? { details } : {}),
	})
}

/** Project any command failure into its sanitized public wire representation. */
export function projectPublicFailure(
	failure: AnyTaggedError | CommandFailureData,
): CommandFailureData {
	return isCommandFailureData(failure) ? projectFailure(failure) : projectDomainFailure(failure)
}

export function wireError(failure: CommandFailureData): Error {
	const error = Object.assign(new Error(failure.message), { commandFailure: failure })
	error.stack = undefined
	return error
}

export function rejected(failure: AnyTaggedError | CommandFailureData): Error {
	return wireError(projectPublicFailure(failure))
}

/**
 * Read the public JSON failure carried by an RPC rejection. Supply the issuing method's declared
 * rejection type to narrow `CommandRejectedError` reasons and details.
 */
export function readCommandFailure<
	Rejections extends GenericCommandRejection = GenericCommandRejection,
>(error: unknown): CommandPublicFailure<Rejections> | undefined
export function readCommandFailure(error: unknown): CommandFailureData | undefined {
	if (!error || typeof error !== 'object') return undefined
	try {
		const dto = Object.getOwnPropertyDescriptor(error, 'commandFailure')?.value
		if (dto === undefined) return undefined
		const value = cloneJsonValue(dto)
		if (isCommandFailureData(value)) return projectFailure(value)
		return undefined
	} catch {
		return undefined
	}
}

/** An onSendError hook that preserves public failures and discards other diagnostic data. */
export function sanitizeCommandRpcError(error: unknown): Error {
	const failure = readCommandFailure(error)
	if (failure) return wireError(failure)
	const sanitized = new Error('Command request failed')
	sanitized.stack = undefined
	return sanitized
}
