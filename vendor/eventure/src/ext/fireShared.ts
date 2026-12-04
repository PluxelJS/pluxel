import { ORIGFUNC, isCapturedError, toPromise, unwrapCapturedError } from '../core/listener'
import { dispatchListener, SKIPPED } from './limitSingle'
import type { EventArgs, EventDescriptor, EventListener, EventResult } from '../types'

export type FireSyncRecord<D extends EventDescriptor> =
	| { type: 'success'; fn: EventListener<D>; result: Exclude<EventResult<D>, PromiseLike<unknown>> }
	| { type: 'error'; fn: EventListener<D>; error: unknown }
	| { type: 'async'; fn: EventListener<D>; promise: Promise<Awaited<EventResult<D>>> }

export type FireAsyncRecord<D extends EventDescriptor> =
	| {
			type: 'success'
			fn: EventListener<D>
			result: Awaited<EventResult<D>>
	  }
	| { type: 'error'; fn: EventListener<D>; error: unknown }

export function* fireFromListeners<D extends EventDescriptor>(
	listeners: readonly EventListener<D>[],
	args: EventArgs<D>,
): Generator<FireSyncRecord<D>> {
	const len = listeners.length
	for (let i = 0; i < len; i++) {
		const fn = listeners[i]!
		const recordFn = ((fn as any)[ORIGFUNC] ?? fn) as EventListener<D>
		try {
			const result = dispatchListener(fn)(...args)
			if (result === SKIPPED) continue
			const pending = toPromise(result)
			if (pending) {
				yield {
					type: 'async',
					fn: recordFn,
					promise: pending.then(unwrapCapturedError),
				}
				continue
			}
			if (isCapturedError(result)) {
				yield { type: 'error', fn: recordFn, error: result.error }
				continue
			}
			yield {
				type: 'success',
				fn: recordFn,
				result: result as Exclude<EventResult<D>, PromiseLike<unknown>>,
			}
		} catch (error) {
			yield { type: 'error', fn: recordFn, error }
		}
	}
}

export async function* fireAsyncFromListeners<D extends EventDescriptor>(
	listeners: readonly EventListener<D>[],
	args: EventArgs<D>,
): AsyncGenerator<FireAsyncRecord<D>> {
	const len = listeners.length
	for (let i = 0; i < len; i++) {
		const fn = listeners[i]!
		const recordFn = ((fn as any)[ORIGFUNC] ?? fn) as EventListener<D>
		try {
			const invoked = dispatchListener(fn)(...args)
			if (invoked === SKIPPED) continue
			const result = (await invoked) as Awaited<EventResult<D>>
			if (isCapturedError(result)) {
				yield { type: 'error', fn: recordFn, error: result.error }
				continue
			}
			yield { type: 'success', fn: recordFn, result }
		} catch (error) {
			yield { type: 'error', fn: recordFn, error }
		}
	}
}

export function fireFrom<F extends (...args: any[]) => any>(
	listeners: readonly F[],
	...args: Parameters<NoInfer<F>>
): Generator<FireSyncRecord<F>> {
	return fireFromListeners<F>(listeners, args)
}

export function fireAsyncFrom<F extends (...args: any[]) => any>(
	listeners: readonly F[],
	...args: Parameters<NoInfer<F>>
): AsyncGenerator<FireAsyncRecord<F>> {
	return fireAsyncFromListeners<F>(listeners, args)
}
