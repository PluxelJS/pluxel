import type { Logger } from '../logger'
import type { ErrorPolicy, EventureOptions } from '../types'

export const ORIGFUNC: unique symbol = Symbol.for('eventure:orig') as never
export const CAPTURED_ERROR: unique symbol = Symbol.for('eventure:captured_error') as never
export const EMPTY_LISTENERS: readonly never[] = []

export type CapturedError = {
	readonly [CAPTURED_ERROR]: true
	readonly error: unknown
}

export function isNativeAsync(fn: { constructor: { name: string } }): boolean {
	return fn.constructor.name === 'AsyncFunction'
}

function usesPromiseThen(value: object): boolean {
	try {
		return value instanceof Promise && !Object.hasOwn(value, 'then')
	} catch {
		// A proxy may refuse prototype inspection while exposing an ordinary then property.
		return false
	}
}

/** Adopt a thenable using the same method that identified it. Ordinary results stay synchronous. */
export function toPromise<T>(value: T): Promise<Awaited<T>> | undefined {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined
	if (usesPromiseThen(value)) return Promise.resolve(value)
	const then = (value as { then?: unknown }).then
	if (typeof then !== 'function') return undefined
	return Promise.resolve({
		// eslint-disable-next-line unicorn/no-thenable -- Let Promise adopt the method we already read.
		then(resolve, reject) {
			Reflect.apply(then, value, [resolve, reject])
		},
	} as PromiseLike<Awaited<T>>)
}

export function captureError(error: unknown): CapturedError {
	return { [CAPTURED_ERROR]: true, error }
}

export function isCapturedError(value: unknown): value is CapturedError {
	return value !== null && typeof value === 'object' && (value as any)[CAPTURED_ERROR] === true
}

export function unwrapCapturedError<T>(value: T): T {
	if (isCapturedError(value)) throw value.error
	return value
}

export function onSyncError(err: unknown, policy: ErrorPolicy, logger: Logger): void {
	switch (policy) {
		case 'log':
			logger.error(err)
			return
		case 'throw':
			throw err
		case 'silent':
			break
	}
}

export function resolveEventureOptions(options: EventureOptions = {}): Required<EventureOptions> {
	for (const key of Object.keys(options)) {
		if (key !== 'captureRejections' && key !== 'errorPolicy' && key !== 'logger')
			throw new TypeError(`Unknown Eventure option '${key}'`)
	}
	const { captureRejections = 'native-async', errorPolicy = 'log', logger = console } = options
	if (
		captureRejections !== 'none' &&
		captureRejections !== 'native-async' &&
		captureRejections !== 'all'
	)
		throw new TypeError('captureRejections must be none, native-async or all')
	if (errorPolicy !== 'silent' && errorPolicy !== 'log' && errorPolicy !== 'throw')
		throw new TypeError('errorPolicy must be silent, log or throw')
	return { captureRejections, errorPolicy, logger }
}

export function createWrapHelper(
	options: Required<EventureOptions>,
): <T extends (...args: any[]) => any>(listener: T) => T {
	if (options.captureRejections === 'none') {
		return function identity<T extends (...args: any[]) => any>(listener: T): T {
			return listener
		}
	}

	const nativeOnly = options.captureRejections === 'native-async'
	const onError = (error: unknown) => {
		onSyncError(error, options.errorPolicy, options.logger)
		return captureError(error)
	}
	return function wrap<T extends (...args: any[]) => any>(listener: T): T {
		if ((listener as any)[ORIGFUNC] !== undefined || (nativeOnly && !isNativeAsync(listener)))
			return listener
		const wrapped = ((...args: Parameters<T>) => {
			try {
				const value = listener(...args)
				const promise = toPromise(value)
				return promise ? promise.then(undefined, onError) : value
			} catch (error) {
				return onError(error)
			}
		}) as T
		Object.defineProperty(wrapped, ORIGFUNC, { value: listener })
		return wrapped
	}
}

export function appendListenerCopy<T>(prev: readonly T[] | undefined, listener: T): T[] {
	if (!prev || prev.length === 0) return [listener]
	const len = prev.length
	const next = new Array<T>(len + 1)
	for (let i = 0; i < len; i++) next[i] = prev[i]!
	next[len] = listener
	return next
}

export function prependListenerCopy<T>(prev: readonly T[] | undefined, listener: T): T[] {
	if (!prev || prev.length === 0) return [listener]
	const len = prev.length
	const next = new Array<T>(len + 1)
	next[0] = listener
	for (let i = 0; i < len; i++) next[i + 1] = prev[i]!
	return next
}

export function copyWithoutIndex<T>(prev: readonly T[], removeIndex: number): T[] {
	const len = prev.length
	const next = new Array<T>(len - 1)
	for (let i = 0, j = 0; i < len; i++) {
		if (i === removeIndex) continue
		next[j++] = prev[i]!
	}
	return next
}

export function insertListenerCopy<T>(
	prev: readonly T[] | undefined,
	insertIndex: number,
	listener: T,
): T[] {
	if (!prev || prev.length === 0) return [listener]
	if (insertIndex <= 0) return prependListenerCopy(prev, listener)
	const len = prev.length
	if (insertIndex >= len) return appendListenerCopy(prev, listener)

	const next = new Array<T>(len + 1)
	for (let i = 0; i < insertIndex; i++) next[i] = prev[i]!
	next[insertIndex] = listener
	for (let i = insertIndex; i < len; i++) next[i + 1] = prev[i]!
	return next
}
