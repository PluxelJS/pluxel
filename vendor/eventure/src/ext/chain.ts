import { isCapturedError, toPromise, ORIGFUNC } from '../core/listener'
import type { Awaitable, EventArgs, EventDescriptor, EventListener, EventResult } from '../types'
import { dispatchListener, SKIPPED } from './limitSingle'

/** Returning PASS lets the next listener in a chain try the same arguments. */
export const PASS: unique symbol = Symbol.for('eventure:pass')

export type ChainResult<D extends EventDescriptor> =
	| { readonly handled: false }
	| {
			readonly handled: true
			readonly value: Exclude<Awaited<EventResult<D>>, typeof PASS>
			readonly fn: EventListener<D>
	  }

const unhandled = Object.freeze({ handled: false } as const)

function claimed<D extends EventDescriptor>(fn: EventListener<D>, value: unknown): ChainResult<D> {
	if (isCapturedError(value)) throw value.error
	return {
		handled: true,
		value: value as Exclude<Awaited<EventResult<D>>, typeof PASS>,
		fn: (fn as EventListener<D> & { [ORIGFUNC]?: EventListener<D> })[ORIGFUNC] ?? fn,
	}
}

export function runChain<D extends EventDescriptor>(
	listeners: readonly EventListener<D>[],
	args: EventArgs<D>,
): Awaitable<ChainResult<D>> {
	for (let i = 0; i < listeners.length; i++) {
		const fn = listeners[i]!
		const value = dispatchListener(fn)(...args)
		if (value === SKIPPED || value === PASS) continue
		const pending = toPromise(value)
		if (pending) return continueAsync(listeners, args, i, pending)
		return claimed(fn, value)
	}
	return unhandled
}

async function continueAsync<D extends EventDescriptor>(
	listeners: readonly EventListener<D>[],
	args: EventArgs<D>,
	index: number,
	pending: Promise<unknown>,
): Promise<ChainResult<D>> {
	const first = await pending
	if (first !== PASS) return claimed(listeners[index]!, first)

	for (let i = index + 1; i < listeners.length; i++) {
		const fn = listeners[i]!
		const result = dispatchListener(fn)(...args)
		if (result === SKIPPED || result === PASS) continue
		const next = toPromise(result)
		// eslint-disable-next-line no-await-in-loop -- Each claim decides whether the next listener runs.
		const value = next ? await next : result
		if (value !== PASS) return claimed(fn, value)
	}
	return unhandled
}

export function chainFrom<F extends (...args: any[]) => any>(
	listeners: readonly F[],
	...args: Parameters<NoInfer<F>>
): Awaitable<ChainResult<F>> {
	return runChain<F>(listeners, args)
}
