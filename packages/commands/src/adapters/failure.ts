import { DEFAULT_MAX_DEPTH } from 'capnweb'
import type { AnyTaggedError } from 'better-result'
import { isCommandReason, type CommandErrorClass } from '../failures'
import { cloneJsonValue } from '../internal/json'
import { isCommandFailureData, type CommandFailureData } from '../internal/result'
import type { CommandJsonValue, ReadonlyWire } from '../types'
import { assertDataField } from './rpc-schema'

type DomainDetails = { readonly [key: string]: CommandJsonValue }

type DomainFailure = {
	readonly _tag: 'CommandDomainError'
	readonly reason: string
	readonly message: string
	readonly details?: DomainDetails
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

type DomainProjection<E> = E extends { readonly _tag: infer Reason extends string }
	? ProjectFailure<Reason, DomainFields<E>>
	: never

type ProjectFailure<Reason extends string, Detail> = Omit<DomainFailure, 'reason' | 'details'> & {
	readonly reason: Reason
} & (Detail extends DomainDetails
		? keyof Detail extends never
			? {}
			: {} extends Detail
				? { readonly details?: Detail }
				: { readonly details: Detail }
		: { readonly details?: DomainDetails })

/** Public wire failures declared by this command. Standard command failures are implicit. */
export type CommandDomainFailure<Definition> = 'errors' extends keyof Definition
	? Definition extends { readonly errors?: readonly CommandErrorClass<infer E>[] }
		? DomainProjection<E>
		: never
	: never

export type CapnwebCommandFailure<Failures extends DomainFailure = DomainFailure> =
	| CommandFailureData
	| Failures

const wireChecks = {
	maxDepth: DEFAULT_MAX_DEPTH,
	onKey: (key: string) => assertDataField(key, 'output', true),
}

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
					: { details: cloneJsonValue(failure.details, wireChecks) as CommandJsonValue }),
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

function domainFailure(
	reason: string,
	message: string,
	details: DomainDetails | undefined,
): DomainFailure {
	return {
		_tag: 'CommandDomainError',
		reason,
		message,
		...(details === undefined
			? {}
			: { details: cloneJsonValue(details, wireChecks) as DomainDetails }),
	}
}

function projectDomainFailure(failure: AnyTaggedError): DomainFailure {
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
	return domainFailure(
		failure._tag,
		failure.message,
		Object.keys(details).length > 0 ? details : undefined,
	)
}

function isDomainFailure(value: unknown): value is DomainFailure {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const record = value as Record<string, unknown>
	return (
		record._tag === 'CommandDomainError' &&
		isCommandReason(record.reason) &&
		typeof record.message === 'string' &&
		(record.details === undefined ||
			(record.details !== null &&
				typeof record.details === 'object' &&
				!Array.isArray(record.details)))
	)
}

function wireError(failure: CapnwebCommandFailure): Error {
	const error = Object.assign(new Error(failure.message), { commandFailure: failure })
	error.stack = undefined
	return error
}

export function rejected(failure: AnyTaggedError): Error {
	return wireError(
		isCommandFailureData(failure) ? projectFailure(failure) : projectDomainFailure(failure),
	)
}

/**
 * Read the public JSON failure carried by an RPC rejection. Supply the issuing method's declared
 * failure type to narrow its domain details. The decoder validates the envelope and JSON data.
 */
export function readCommandFailure<Failures extends DomainFailure = DomainFailure>(
	error: unknown,
): CapnwebCommandFailure<Failures> | undefined
export function readCommandFailure(error: unknown): CapnwebCommandFailure | undefined {
	if (!error || typeof error !== 'object') return undefined
	try {
		const dto = Object.getOwnPropertyDescriptor(error, 'commandFailure')?.value
		if (dto === undefined) return undefined
		const value = cloneJsonValue(dto)
		if (isCommandFailureData(value)) return projectFailure(value)
		if (isDomainFailure(value)) return domainFailure(value.reason, value.message, value.details)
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
