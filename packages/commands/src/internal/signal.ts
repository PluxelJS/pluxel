const getAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!
const getReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')!.get!

export function isSignalAborted(signal: AbortSignal): boolean {
	return getAborted.call(signal)
}

export function signalReason(signal: AbortSignal): unknown {
	return getReason.call(signal)
}

export function isSignalError(signal: AbortSignal | undefined, error: unknown): boolean {
	if (!signal || !isSignalAborted(signal)) return false
	const reason = signalReason(signal)
	if (Object.is(error, reason)) return true
	if (!error || typeof error !== 'object') return false
	try {
		const { name, code, cause } = error as { name?: unknown; code?: unknown; cause?: unknown }
		return (
			(name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR') &&
			(cause === undefined || Object.is(cause, reason))
		)
	} catch {
		return false
	}
}

export function abortSignalFailure(signal: AbortSignal): AbortedError | TimeoutError {
	const reason = signalReason(signal)
	try {
		if (reason && typeof reason === 'object' && (reason as Error).name === 'TimeoutError')
			return new TimeoutError({ message: 'Command timed out', cause: reason })
	} catch {
		// The reason is application data and can contain accessors.
	}
	return new AbortedError({ message: 'Command cancelled', cause: reason })
}

export function linkAbortSignals(...inputs: readonly (AbortSignal | undefined)[]): {
	signal: AbortSignal | undefined
	dispose(): void
} {
	const signals = new Set(inputs)
	signals.delete(undefined)
	if (signals.size <= 1) return { signal: signals.values().next().value, dispose() {} }
	const controller = new AbortController()
	const cleanups: (() => void)[] = []
	function dispose() {
		for (const cleanup of cleanups) cleanup()
		cleanups.length = 0
	}
	try {
		for (const signal of signals) {
			const abort = () => {
				controller.abort(signalReason(signal!))
				dispose()
			}
			if (isSignalAborted(signal!)) {
				abort()
				break
			}
			EventTarget.prototype.addEventListener.call(signal, 'abort', abort, { once: true })
			cleanups.push(() => EventTarget.prototype.removeEventListener.call(signal, 'abort', abort))
		}
	} catch (error) {
		dispose()
		throw error
	}
	return { signal: controller.signal, dispose }
}
import { AbortedError, TimeoutError } from '../failures'
