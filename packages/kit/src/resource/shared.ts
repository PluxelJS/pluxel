/** A result belongs to one generation. Only completed work may populate a cache. */
export type RequestOutcome<T> =
	| { readonly state: 'completed'; readonly value: T }
	| { readonly state: 'failed'; readonly error: unknown }
	| { readonly state: 'cancelled' | 'timeout' }

export interface RequestOptions<T> {
	readonly timeoutMs?: number | undefined
	readonly timeoutValue?: T | undefined
	/** Remove the request from the owner's registry before callers can retry. */
	readonly settle?: (outcome: RequestOutcome<T>) => void
}

function checkTimeout(ms: number | undefined): void {
	if (ms !== undefined && (!Number.isFinite(ms) || ms <= 0 || ms > 2_147_483_647))
		throw new RangeError('timeoutMs must be positive and at most 2147483647')
}

type Reader<T> = (outcome: RequestOutcome<T>, last: boolean) => void

/**
 * One execution with independent subscribers. Register it before calling join().
 * The last departing reader releases the slot synchronously, even if the underlying
 * operation ignores abort. Only readers present at completion receive the result.
 */
export class SharedRequest<T> {
	private readonly controller = new AbortController()
	private readonly readers = new Set<Reader<T>>()
	private timer?: ReturnType<typeof setTimeout>
	private closed = false

	constructor(
		private readonly run: (signal: AbortSignal) => Promise<T>,
		private readonly options: RequestOptions<T> = {},
	) {
		checkTimeout(options.timeoutMs)
	}

	join(signal?: AbortSignal, select?: (value: T, last: boolean) => T): Promise<T | undefined> {
		if (this.closed) return Promise.resolve(undefined)
		if (signal?.aborted) {
			if (this.readers.size === 0) this.cancel(signal.reason)
			return Promise.resolve(undefined)
		}
		return new Promise((resolve, reject) => {
			const leave = () => {
				this.readers.delete(deliver)
				if (this.readers.size === 0) this.cancel(signal?.reason)
				resolve(undefined)
			}
			const deliver: Reader<T> = (outcome, last) => {
				signal?.removeEventListener('abort', leave)
				if (signal?.aborted) return resolve(undefined)
				if (outcome.state === 'failed') return reject(outcome.error)
				if (outcome.state === 'timeout') return resolve(this.options.timeoutValue)
				if (outcome.state !== 'completed') return resolve(undefined)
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
		this.finish({ state: 'cancelled' })
		this.controller.abort(reason)
	}

	private start() {
		const { timeoutMs } = this.options
		if (timeoutMs && timeoutMs > 0) {
			this.timer = setTimeout(() => {
				this.finish({ state: 'timeout' })
				this.controller.abort(new DOMException('Request timed out', 'TimeoutError'))
			}, timeoutMs)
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

	private finish(outcome: RequestOutcome<T>) {
		if (this.closed) return
		this.closed = true
		clearTimeout(this.timer)
		let result = outcome
		try {
			this.options.settle?.(outcome)
		} catch (error) {
			result = { state: 'failed', error }
		}
		for (const reader of this.readers) {
			this.readers.delete(reader)
			reader(result, this.readers.size === 0)
		}
	}
}
