import { noopSubscription, observeSubscriptionEnd } from '../core/registration'
import type { EventArgs, EventDescriptor, EventListener, Unsubscribe } from '../types'
import { DISPATCH, SKIPPED, type RegisteredListener } from './limitSingle'

type RegisterWaitListener<D extends EventDescriptor> = (
	listener: EventListener<D>,
	signal?: AbortSignal,
) => Unsubscribe

export interface WaitForPromise<D extends EventDescriptor> extends Promise<EventArgs<D>> {
	cancel: Unsubscribe
}

export interface WaitForOptions<D extends EventDescriptor> {
	timeout?: number
	/** Aborting the wait rejects it with this signal's reason. */
	signal?: AbortSignal
	filter?: (...args: EventArgs<D>) => boolean
}

function assertValidWaitForTimeout(timeout: number | undefined): void {
	if (timeout === undefined) return
	if (!Number.isFinite(timeout) || timeout < 0) {
		throw new RangeError('timeout must be a non-negative finite number')
	}
}

const normalizeRejection = (reason: unknown) =>
	reason instanceof Error ? reason : new Error(String(reason))

const waitForMessage = (
	label: string | undefined,
	action: 'timeout' | 'cancelled',
	timeout?: number,
) => {
	const prefix = label === undefined || label.length === 0 ? 'waitFor' : `waitFor '${label}'`
	return timeout === undefined ? `${prefix} ${action}` : `${prefix} ${action} after ${timeout}ms`
}

export function waitForSingle<D extends EventDescriptor>(
	register: RegisterWaitListener<D>,
	options: WaitForOptions<D> = {},
	label?: string,
): WaitForPromise<D> {
	const { signal, filter, timeout } = options
	assertValidWaitForTimeout(timeout)
	let off = noopSubscription
	const pending = new Promise<EventArgs<D>>((resolve, reject) => {
		let settled = false
		let timer: ReturnType<typeof setTimeout> | undefined
		function finish() {
			settled = true
			if (timer !== undefined) clearTimeout(timer)
			off()
		}

		function onEvent(...args: EventArgs<D>) {
			if (settled) return
			try {
				if (filter && !filter(...args)) return
			} catch (error) {
				reject(normalizeRejection(error))
				finish()
				return
			}
			resolve(args)
			finish()
		}

		const observer = onEvent as RegisteredListener<D>
		observer[DISPATCH] = SKIPPED
		off = register(observer, signal)
		// A registration warning can synchronously emit before register returns its handle.
		if (settled) {
			off()
			return
		}
		observeSubscriptionEnd(off, () => {
			if (settled) return
			reject(signal?.aborted ? signal.reason : new Error(waitForMessage(label, 'cancelled')))
			finish()
		})
		if (!settled && timeout !== undefined) {
			timer = setTimeout(() => {
				reject(new Error(waitForMessage(label, 'timeout', timeout)))
				finish()
			}, timeout)
		}
	}) as WaitForPromise<D>

	pending.cancel = off
	return pending
}
