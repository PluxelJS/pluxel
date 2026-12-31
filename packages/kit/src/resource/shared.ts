/** A result belongs to one generation. Only completed work may populate a cache. */
export type RequestOutcome<T> =
	| { readonly state: 'completed'; readonly value: T }
	| { readonly state: 'failed'; readonly error: unknown }
	| { readonly state: 'cancelled' | 'timeout' }

export interface RequestOptions<T> {
	readonly timeoutMs?: number | undefined
	/** Fallback value resolved on timeout instead of rejecting with `TimeoutError`. Omit or pass `undefined` to reject on timeout. */
	readonly timeoutValue?: T | undefined
	/** Remove the request from the owner's registry before callers can retry. */
	readonly settle?: (outcome: RequestOutcome<T>) => void
}

function checkTimeout(ms: number | undefined): void {
	if (ms !== undefined && (!Number.isFinite(ms) || ms <= 0 || ms > 2_147_483_647))
		throw new RangeError('timeoutMs must be positive and at most 2147483647')
}

type Reader<T> = (outcome: RequestOutcome<T>, last: boolean, reason: unknown) => void

/**
 * One execution with independent subscribers. Register it before calling join().
 * The last departing reader releases the slot synchronously, even if the underlying
 * operation ignores abort. Only readers present at completion receive the result.
 */
export class SharedRequest<T> {
	private readonly controller = new AbortController()
	private readonly readers = new Set<Reader<T>>()
	private readonly timeoutMs: number | undefined
	private readonly timeoutValue: T | undefined
	private readonly settle: ((outcome: RequestOutcome<T>) => void) | undefined
	private timer: ReturnType<typeof setTimeout> | undefined
	private closed = false
	private closedReason: unknown

	constructor(
		private readonly run: (signal: AbortSignal) => Promise<T>,
		options: RequestOptions<T> = {},
	) {
		const { timeoutMs, timeoutValue, settle } = options
		checkTimeout(timeoutMs)
		this.timeoutMs = timeoutMs
		this.timeoutValue = timeoutValue
		this.settle = settle
	}

	join(signal?: AbortSignal, select?: (value: T, last: boolean) => T): Promise<T> {
		if (signal?.aborted) {
			if (!this.closed && this.readers.size === 0) this.cancel(signal.reason)
			return Promise.reject(signal.reason)
		}
		if (this.closed) {
			return Promise.reject(
				this.closedReason !== undefined
					? this.closedReason
					: new DOMException('Request is already closed', 'AbortError'),
			)
		}
		return new Promise<T>((resolve, reject) => {
			const leave = () => {
				this.readers.delete(deliver)
				if (this.readers.size === 0) this.cancel(signal?.reason)
				reject(signal?.reason)
			}
			const deliver: Reader<T> = (outcome, last, reason) => {
				signal?.removeEventListener('abort', leave)
				if (signal?.aborted) return reject(signal.reason)
				if (outcome.state === 'failed') return reject(outcome.error)
				if (outcome.state === 'timeout') {
					if (this.timeoutValue !== undefined) return resolve(this.timeoutValue)
					return reject(reason)
				}
				if (outcome.state !== 'completed') return reject(reason)
				let value: T
				try {
					value = select ? select(outcome.value, last) : outcome.value
				} catch (error) {
					return reject(error)
				}
				resolve(value)
			}
			this.readers.add(deliver)
			signal?.addEventListener('abort', leave, { once: true })
			if (this.readers.size === 1) this.start()
		})
	}

	cancel(reason?: unknown): void {
		if (this.closed) return
		const cancelReason =
			reason !== undefined ? reason : new DOMException('Request cancelled', 'AbortError')
		this.finish({ state: 'cancelled' }, cancelReason)
		this.controller.abort(cancelReason)
	}

	/** Alias of `cancel()` for `using` and `Disposable` ownership. */
	[Symbol.dispose](): void {
		this.cancel()
	}

	private start() {
		if (this.timeoutMs && this.timeoutMs > 0) {
			this.timer = setTimeout(() => {
				const timeoutError = new DOMException('Request timed out', 'TimeoutError')
				this.finish({ state: 'timeout' }, timeoutError)
				this.controller.abort(timeoutError)
			}, this.timeoutMs)
		}
		try {
			void this.run(this.controller.signal).then(
				(value) => this.finish({ state: 'completed', value }),
				(error: unknown) => this.finish({ state: 'failed', error }),
			)
		} catch (error) {
			this.finish({ state: 'failed', error })
		}
	}

	private finish(outcome: RequestOutcome<T>, reason?: unknown) {
		if (this.closed) return
		this.closed = true
		this.closedReason = reason
		clearTimeout(this.timer)
		let result = outcome
		try {
			this.settle?.(outcome)
		} catch (error) {
			result = { state: 'failed', error }
		}
		for (const reader of this.readers) {
			this.readers.delete(reader)
			reader(result, this.readers.size === 0, reason)
		}
	}
}
