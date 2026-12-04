import type { Result as BetterResult } from 'better-result'
import type { CommandFailure } from '../types'

/** Shared execution-boundary check; callers supervise throwing property access. */
export function isCommandResult(value: unknown): value is BetterResult<unknown, CommandFailure> {
	return isResult(value) && (value.status === 'ok' || isCommandFailure(value.error))
}

export function isCommandFailure(value: unknown): value is CommandFailure {
	if (!value || typeof value !== 'object') return false
	const record = value as Record<string, unknown>
	if (typeof record.message !== 'string') return false
	switch (record.code) {
		case 'INPUT_VALIDATION':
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
		case 'REJECTED':
			return typeof record.reason === 'string'
		case 'FORBIDDEN':
		case 'TIMEOUT':
		case 'DEPENDENCY':
			return record.retryable === undefined || typeof record.retryable === 'boolean'
		case 'PUBLICATION_GONE':
			return (
				record.expectedDigest === undefined ||
				(typeof record.expectedDigest === 'string' && /^[0-9a-f]{64}$/.test(record.expectedDigest))
			)
		case 'COMMAND_NOT_FOUND':
		case 'CALLER_REQUIRED':
		case 'ABORTED':
		case 'INTERNAL':
		case 'OUTPUT_ENCODING':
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
