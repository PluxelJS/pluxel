import type { EventArgs, EventDescriptor, EventListener, EventResult } from '../types'

export type GuardResult = boolean | undefined | void
export type GuardPredicate<D extends EventDescriptor> = (...args: EventArgs<D>) => GuardResult

export function normalizeTimes(times: number): number {
	if (!Number.isInteger(times) || times < 1) {
		throw new RangeError('times must be a positive integer')
	}
	return times
}

export function assertGuardPredicate(predicate: unknown): void {
	if (typeof predicate !== 'function') throw new TypeError('when requires a predicate function')
}

export function combineGuardPredicate<D extends EventDescriptor>(
	left: GuardPredicate<D> | undefined,
	right: GuardPredicate<D>,
): GuardPredicate<D> {
	assertGuardPredicate(right)
	if (left === undefined) return right
	return (...args) => {
		const matched = left(...args)
		return matched === false || matched === undefined ? false : right(...args)
	}
}

/** Result-aware dispatch distinguishes a skipped registration from a listener returning void. */
export const SKIPPED: unique symbol = Symbol.for('eventure:skipped') as never
export const DISPATCH: unique symbol = Symbol.for('eventure:dispatch') as never

type DispatchListener<D extends EventDescriptor> = (
	...args: EventArgs<D>
) => EventResult<D> | typeof SKIPPED

export type RegisteredListener<D extends EventDescriptor> = EventListener<D> & {
	[DISPATCH]?: DispatchListener<D> | typeof SKIPPED
}

export function dispatchListener<D extends EventDescriptor>(
	listener: RegisteredListener<D>,
): DispatchListener<D> {
	const dispatch = listener[DISPATCH]
	if (dispatch === undefined) return listener
	if (dispatch !== SKIPPED) return dispatch
	// Waiters only need this adapter when a caller collects listener results.
	return (...args) => {
		listener(...args)
		return SKIPPED
	}
}

// Both entry points close over the same quota. Plain calls expose the normal void result.
function registerDispatch<D extends EventDescriptor>(
	withMiss: (
		miss?: typeof SKIPPED,
	) => (...args: EventArgs<D>) => EventResult<D> | typeof SKIPPED | undefined,
): EventListener<D> {
	const listener = withMiss()
	Object.defineProperty(listener, DISPATCH, { value: withMiss(SKIPPED) })
	return listener as EventListener<D>
}

// Message channels usually dispatch one payload. Forward that arity without building an argv.
function persistentGuard<R>(
	predicate: (...args: any[]) => GuardResult,
	wrapped: (...args: any[]) => R,
	miss?: typeof SKIPPED,
): (...args: any[]) => R | typeof SKIPPED | undefined {
	return function (first?: unknown) {
		const single = arguments.length === 1
		const matched = single ? predicate(first) : Reflect.apply(predicate, undefined, arguments)
		if (matched === false || matched === undefined) return miss
		return single ? wrapped(first) : Reflect.apply(wrapped, undefined, arguments)
	}
}

export function createLimitedListener<D extends EventDescriptor>(
	wrapped: EventListener<D>,
	times: number,
	predicate: GuardPredicate<D> | undefined,
	unsubscribe: () => void,
): EventListener<D> {
	// Specialize persistent guards at registration so emit never reads a quota for them.
	if (times === 0) {
		if (!predicate) return wrapped
		return registerDispatch<D>((miss) => persistentGuard(predicate, wrapped, miss))
	}

	let left = times
	return registerDispatch<D>((miss) => (...args) => {
		if (left === 0) return miss
		if (predicate) {
			const matched = predicate(...args)
			if (matched === false || matched === undefined) return miss
			// A reentrant predicate may already have used the last invocation.
			if (left === 0) return miss
		}
		if (--left === 0) unsubscribe()
		return wrapped(...args)
	})
}
