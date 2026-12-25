import { createCache, type CacheOptions } from '../cache/index'
import { SharedRequest } from './shared'

export { SharedRequest, type RequestOptions, type RequestOutcome } from './shared'

export interface ResourcePoolOptions<K, V> {
	/** Omit to share in-flight work only. Undefined results are never retained. */
	readonly cache?: CacheOptions<K, V>
	/** Only successful, defined results reach this synchronous admission check. */
	readonly retain?: (value: V, key: K) => boolean
}

export interface ResourceLoadOptions<V> {
	readonly signal?: AbortSignal | undefined
	/** Operation deadline and fallback belong to the first loader for a key. */
	readonly timeoutMs?: number | undefined
	/** Fallback value resolved on timeout instead of rejecting with `TimeoutError`. Omit or pass `undefined` to reject on timeout. */
	readonly timeoutValue?: V | undefined
	/** Override expiry at publication. A function sees the retained result once. Zero disables expiry. */
	readonly ttlMs?: number | ((value: V) => number)
}

export interface ResourcePool<K, V> {
	/** Number of stored results. Pending requests are counted separately. */
	readonly size: number
	readonly pending: number
	get(key: K): V | undefined
	isLoading(key: K): boolean
	load(
		key: K,
		load: (signal: AbortSignal) => Promise<V>,
		options?: ResourceLoadOptions<V>,
	): Promise<V>
	/** Detach matching work without interrupting readers that hold an older snapshot. */
	invalidate(matches: (key: K) => boolean): void
	/** Drop retained results and cancel all active readers. The pool remains reusable. */
	clear(): void
	/** Alias of `clear()` for `using` and `Disposable` ownership. */
	[Symbol.dispose](): void
}

/**
 * One pool per resource scope. Equal keys must imply equivalent access rights,
 * output and policy. A reader may stop waiting independently. Once all readers
 * leave, a retry may start immediately even if the old loader ignores cancellation.
 */
export function createResourcePool<K, V>(
	options: ResourcePoolOptions<K, V> = {},
): ResourcePool<K, V> {
	const { retain } = options
	const cache = options.cache && createCache<K, V>(options.cache)
	const pending = new Map<K, SharedRequest<V>>()
	function clear(): void {
		cache?.clear()
		const active = Array.from(pending.values())
		pending.clear()
		for (const request of active) request.cancel()
	}

	return {
		get size() {
			return cache?.size ?? 0
		},
		get pending() {
			return pending.size
		},
		get(key) {
			return cache?.get(key)
		},
		isLoading(key) {
			return pending.has(key)
		},
		load(key, load, { signal, timeoutMs, timeoutValue, ttlMs } = {}) {
			if (signal?.aborted) return Promise.reject(signal.reason)
			if (
				ttlMs !== undefined &&
				typeof ttlMs !== 'function' &&
				(!Number.isFinite(ttlMs) || ttlMs < 0)
			)
				throw new RangeError('ttlMs must be a non-negative finite number')
			const hit = cache?.get(key)
			if (hit !== undefined) return Promise.resolve(hit)
			const active = pending.get(key)
			if (active) return active.join(signal)
			const request: SharedRequest<V> = new SharedRequest(load, {
				timeoutMs,
				timeoutValue,
				settle(outcome) {
					if (pending.get(key) !== request) return
					try {
						if (!cache || outcome.state !== 'completed' || outcome.value === undefined) return
						if (retain && !retain(outcome.value, key)) return
						if (pending.get(key) !== request) return
						const duration = typeof ttlMs === 'function' ? ttlMs(outcome.value) : ttlMs
						if (
							typeof ttlMs === 'function' &&
							(duration === undefined || !Number.isFinite(duration) || duration < 0)
						)
							throw new RangeError('ttlMs must return a non-negative finite number')
						if (pending.get(key) === request)
							cache.set(
								key,
								outcome.value,
								duration === undefined ? undefined : { ttlMs: duration },
							)
					} finally {
						if (pending.get(key) === request) pending.delete(key)
					}
				},
			})
			pending.set(key, request)
			return request.join(signal)
		},
		invalidate(matches) {
			if (cache) for (const key of cache.keys()) if (matches(key)) cache.delete(key)
			for (const key of pending.keys()) if (matches(key)) pending.delete(key)
		},
		clear,
		[Symbol.dispose]: clear,
	}
}
