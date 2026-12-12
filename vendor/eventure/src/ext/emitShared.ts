import { ORIGFUNC, isCapturedError, toPromise } from '../core/listener'
import { dispatchListener, SKIPPED } from './limitSingle'
import type {
	EventArgs,
	EventDescriptor,
	EventListener,
	EventResult,
	EmitSettledRecord,
} from '../types'

export async function emitAllFromListeners<D extends EventDescriptor>(
	listeners: readonly EventListener<D>[] | undefined,
	args: EventArgs<D>,
): Promise<Awaited<EventResult<D>>[]> {
	if (!listeners || listeners.length === 0) return []

	const len = listeners.length
	const results = new Array<Awaited<EventResult<D>>>(len)
	let pending: Promise<void>[] | null = null
	let skipped = 0

	for (let i = 0; i < len; i++) {
		const fn = listeners[i]!
		const index = i - skipped
		try {
			const r = dispatchListener(fn)(...args)
			if (r === SKIPPED) {
				skipped++
				continue
			}
			if (isCapturedError(r)) throw r.error
			const promise = toPromise(r)
			if (promise) {
				pending ??= []
				pending.push(
					promise.then((v: any) => {
						if (isCapturedError(v)) throw v.error
						return void (results[index] = v)
					}),
				)
				continue
			}
			results[index] = r as Awaited<EventResult<D>>
		} catch (err) {
			if (pending !== null) void Promise.allSettled(pending)
			throw err
		}
	}

	if (skipped > 0) results.length = len - skipped
	if (pending !== null) await Promise.all(pending)
	return results
}

export async function emitSettledFromListeners<D extends EventDescriptor>(
	listeners: readonly EventListener<D>[] | undefined,
	args: EventArgs<D>,
): Promise<EmitSettledRecord<EventListener<D>, Awaited<EventResult<D>>>[]> {
	if (!listeners || listeners.length === 0) return []

	const len = listeners.length
	const results = new Array<EmitSettledRecord<EventListener<D>, Awaited<EventResult<D>>>>(len)
	let pending: Promise<void>[] | null = null
	let skipped = 0

	for (let i = 0; i < len; i++) {
		const fn = listeners[i]!
		const index = i - skipped
		const recordFn = ((fn as any)[ORIGFUNC] ?? fn) as EventListener<D>
		try {
			const r = dispatchListener(fn)(...args)
			if (r === SKIPPED) {
				skipped++
				continue
			}
			if (isCapturedError(r)) {
				results[index] = { fn: recordFn, status: 'rejected', reason: r.error }
				continue
			}
			const promise = toPromise(r)
			if (promise) {
				pending ??= []
				pending.push(
					promise.then(
						(v: any) => {
							if (isCapturedError(v)) {
								return void (results[index] = {
									fn: recordFn,
									status: 'rejected',
									reason: v.error,
								})
							}
							return void (results[index] = {
								fn: recordFn,
								status: 'fulfilled',
								value: v,
							})
						},
						(reason: unknown) => {
							return void (results[index] = {
								fn: recordFn,
								status: 'rejected',
								reason,
							})
						},
					),
				)
				continue
			}
			results[index] = { fn: recordFn, status: 'fulfilled', value: r as Awaited<EventResult<D>> }
		} catch (reason) {
			results[index] = { fn: recordFn, status: 'rejected', reason }
		}
	}

	if (skipped > 0) results.length = len - skipped
	if (pending !== null) await Promise.all(pending)
	return results
}
