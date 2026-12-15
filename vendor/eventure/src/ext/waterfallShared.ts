import { toPromise, unwrapCapturedError } from '../core/listener'
import { dispatchListener, SKIPPED } from './limitSingle'
import type { EventDescriptor, EventListener, EventResult } from '../types'

export type WaterfallArgs<D extends EventDescriptor> = D extends (...args: infer Args) => any
	? Extract<Args, [...unknown[], (...args: any[]) => any]>
	: never

type WaterfallTerminal<D extends EventDescriptor> =
	WaterfallArgs<D> extends [...unknown[], infer Next extends (...args: any[]) => any] ? Next : never

export type WaterfallResult<D extends EventDescriptor> =
	| { ok: true; value: EventResult<D> | ReturnType<WaterfallTerminal<D>> }
	| { ok: false; value: EventResult<D> }

export function waterfallFrom<F extends (...args: any[]) => any>(
	listeners: readonly F[],
	...args: WaterfallArgs<NoInfer<F>>
): WaterfallResult<F> {
	return runWaterfall<F>(listeners, args)
}

export function runWaterfall<D extends EventDescriptor>(
	listeners: readonly EventListener<D>[],
	args: WaterfallArgs<D>,
): WaterfallResult<D> {
	const terminal = args.pop()
	if (typeof terminal !== 'function')
		throw new TypeError('waterfall requires a terminal function as the last argument')

	const inner = terminal
	let idx = 0
	let interrupted = false
	const listenerCount = listeners.length

	function dispatch(this: any): any {
		while (idx < listenerCount) {
			const listener = dispatchListener(listeners[idx++]!) as any
			let nextOpen = true
			function next(this: any) {
				if (!nextOpen)
					throw new Error(
						'waterfall next() may only be called once, synchronously during its listener',
					)
				nextOpen = false
				return dispatch.apply(undefined, arguments as any)
			}

			let ret: any
			try {
				switch (arguments.length) {
					case 0:
						ret = listener(next)
						break
					case 1:
						ret = listener(arguments[0], next)
						break
					case 2:
						ret = listener(arguments[0], arguments[1], next)
						break
					case 3:
						ret = listener(arguments[0], arguments[1], arguments[2], next)
						break
					case 4:
						ret = listener(arguments[0], arguments[1], arguments[2], arguments[3], next)
						break
					default: {
						const argc = arguments.length
						const argv = new Array(argc + 1)
						for (let i = 0; i < argc; i++) argv[i] = arguments[i]
						argv[argc] = next
						ret = listener.apply(undefined, argv)
					}
				}
			} catch (error) {
				if (nextOpen) interrupted = true
				nextOpen = false
				throw error
			}

			if (nextOpen) {
				nextOpen = false
				if (ret === SKIPPED) continue
				interrupted = true
			}
			// Only objects and functions can carry a captured failure or a thenable.
			if (ret === null || (typeof ret !== 'object' && typeof ret !== 'function')) return ret
			const pending = toPromise(ret)
			return pending ? pending.then(unwrapCapturedError) : unwrapCapturedError(ret)
		}

		switch (arguments.length) {
			case 0:
				return inner()
			case 1:
				return inner(arguments[0])
			case 2:
				return inner(arguments[0], arguments[1])
			case 3:
				return inner(arguments[0], arguments[1], arguments[2])
			case 4:
				return inner(arguments[0], arguments[1], arguments[2], arguments[3])
			default:
				return inner.apply(undefined, arguments as any)
		}
	}

	const result = Reflect.apply(dispatch, undefined, args)
	return { ok: !interrupted, value: result }
}
