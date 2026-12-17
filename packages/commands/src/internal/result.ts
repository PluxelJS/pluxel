import { isTaggedError, type AnyTaggedError, type Result as BetterResult } from 'better-result'
import { isCommandReason, type CommandFailure } from '../failures'

type FailureData<F extends CommandFailure> = F extends CommandFailure
	? Omit<F, 'code' | 'name' | 'stack' | 'cause' | 'match' | 'toJSON' | typeof Symbol.iterator>
	: never

export type CommandFailureData = FailureData<CommandFailure>

export type CommandPublicFailure = CommandFailureData & {
	/** Canonical public path, present only when the gateway matched a command. */
	readonly path?: string
}

/** Shared execution-boundary check; callers supervise throwing property access. */
export function isCommandResult(value: unknown): value is BetterResult<unknown, AnyTaggedError> {
	return (
		isResult(value) &&
		(value.status === 'ok' ||
			(isTaggedError(value.error) &&
				typeof value.error.message === 'string' &&
				value.error._tag.length > 0))
	)
}

export function isCommandFailureData(value: unknown): value is CommandFailureData {
	if (!value || typeof value !== 'object') return false
	const record = value as Record<string, unknown>
	if (typeof record.message !== 'string') return false
	switch (record._tag) {
		case 'InputValidationError':
			return (
				Array.isArray(record.issues) &&
				record.issues.every((item: unknown) => {
					if (!item || typeof item !== 'object') return false
					const issue = item as Record<string, unknown>
					return (
						typeof issue.message === 'string' &&
						(issue.code === undefined || typeof issue.code === 'string') &&
						(issue.path === undefined ||
							(Array.isArray(issue.path) &&
								issue.path.every((part) => typeof part === 'string' || Number.isSafeInteger(part))))
					)
				})
			)
		case 'CommandRejectedError':
			return isCommandReason(record.reason)
		case 'ContextRequiredError':
			return (
				Array.isArray(record.missing) &&
				record.missing.length > 0 &&
				record.missing.every((name: unknown) => typeof name === 'string' && name.length > 0)
			)
		case 'ForbiddenError':
		case 'TimeoutError':
		case 'DependencyError':
			return record.retryable === undefined || typeof record.retryable === 'boolean'
		case 'PublicationGoneError':
			return (
				record.expectedDigest === undefined ||
				(typeof record.expectedDigest === 'string' && /^[0-9a-f]{64}$/.test(record.expectedDigest))
			)
		case 'CommandNotFoundError':
		case 'AbortedError':
		case 'InternalCommandError':
		case 'OutputEncodingError':
			return true
		default:
			return false
	}
}

function isResult(value: unknown): value is BetterResult<unknown, unknown> {
	if (!value || typeof value !== 'object') return false
	const result = value as Record<string, unknown>
	if (typeof result.isOk !== 'function' || typeof result.isErr !== 'function') return false
	if (result.status === 'ok') {
		return result.isOk() === true && result.isErr() === false && Object.hasOwn(result, 'value')
	}
	if (result.status === 'error') {
		return result.isOk() === false && result.isErr() === true && Object.hasOwn(result, 'error')
	}
	return false
}
