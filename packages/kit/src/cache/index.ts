/** Weights are measured once on admission. Budgeted values must keep that weight until replaced. */
export type CacheOptions<Key, Value> = {
	/** Zero disables retention. */
	readonly maxEntries: number
	/** Default lifetime in milliseconds. Zero (the default) retains entries until removal. */
	readonly ttlMs?: number
	/** Millisecond clock, also used for absolute deadlines. Defaults to Date.now. */
	readonly now?: () => number
} & (
	| {
			readonly maxBytes: number
			readonly weight: (value: Value, key: Key) => number
	  }
	| { readonly maxBytes?: never; readonly weight?: never }
)

/** Absolute deadlines allow persisted entries to keep their original expiry after restart. */
export type CacheWriteOptions =
	| { readonly ttlMs: number; readonly expiresAt?: never }
	| { readonly expiresAt: number; readonly ttlMs?: never }

/** A detached record. Values and keys retain their original identity. Zero means no expiry. */
export interface CacheEntry<Key, Value> {
	readonly key: Key
	readonly value: Value
	readonly expiresAt: number
}

export interface LocalCache<Key, Value> {
	/** Retained entries, including expired records awaiting lazy removal. */
	readonly size: number
	/** Sum of declared weights, zero for count-only caches. */
	readonly bytes: number
	/** Lifetime capacity evictions. Expiration, explicit deletion and replacement are excluded. */
	readonly evictions: number
	get(key: Key): Value | undefined
	getEntry(key: Key): CacheEntry<Key, Value> | undefined
	has(key: Key): boolean
	/** Returns false for a disabled cache, oversized values or expired deadlines. Removes any previous value for that key. */
	set(key: Key, value: Value, options?: CacheWriteOptions): boolean
	delete(key: Key): boolean
	clear(): void
	/** Live insertion-order views. Iteration drops expired entries without marking hits. */
	keys(): IterableIterator<Key>
	entries(): IterableIterator<CacheEntry<Key, Value>>
}

interface Link<K, V> extends CacheEntry<K, V> {
	readonly weight: number
	visited: boolean
	newer: Link<K, V> | undefined
	older: Link<K, V> | undefined
}

function checkCount(n: number, name: string): void {
	if (!Number.isSafeInteger(n) || n < 0)
		throw new RangeError(name + ' must be a non-negative safe integer')
}

function checkTime(ms: number, name: string): number {
	if (!Number.isFinite(ms) || ms < 0)
		throw new RangeError(name + ' must be a non-negative finite number')
	return ms
}

/**
 * Bounded, synchronous SIEVE cache using Map key equality. Hits set one bit without
 * moving a node. The eviction hand clears visited bits and advances towards newer
 * entries, wrapping to the oldest. No per-entry timers or background cleanup.
 */
export function createCache<Key, Value>(options: CacheOptions<Key, Value>): LocalCache<Key, Value> {
	const { maxEntries, maxBytes, weight, ttlMs = 0, now = Date.now } = options
	checkCount(maxEntries, 'maxEntries')
	checkTime(ttlMs, 'ttlMs')
	if (typeof now !== 'function') throw new TypeError('now must be a function')
	if (maxBytes !== undefined || weight !== undefined) {
		if (maxBytes === undefined || typeof weight !== 'function') {
			throw new TypeError('maxBytes and weight must be supplied together')
		}
		checkCount(maxBytes, 'maxBytes')
	}

	type Node = Link<Key, Value>
	const items = new Map<Key, Node>()
	let newest: Node | undefined
	let oldest: Node | undefined
	let hand: Node | undefined
	let bytes = 0
	let evictions = 0

	function remove(node: Node): void {
		const { newer, older } = node
		if (newer) newer.older = older
		else newest = older
		if (older) older.newer = newer
		else oldest = newer
		if (hand === node) hand = newer ?? oldest
		items.delete(node.key)
		bytes -= node.weight
	}

	function live(node: Node): boolean {
		if (node.expiresAt === 0 || node.expiresAt > now()) return true
		remove(node)
		return false
	}

	function read(key: Key): Node | undefined {
		const node = items.get(key)
		if (!node || !live(node)) return undefined
		node.visited = true
		return node
	}

	function evict(): void {
		// Only called on a non-empty cache. Every skipped node consumes a previous hit.
		while (hand) {
			const candidate = hand
			if (!live(candidate)) return
			if (!candidate.visited) {
				remove(candidate)
				evictions++
				return
			}
			candidate.visited = false
			hand = candidate.newer ?? oldest
		}
	}

	function record({ key, value, expiresAt }: Node): CacheEntry<Key, Value> {
		return { key, value, expiresAt }
	}

	return {
		get size() {
			return items.size
		},
		get bytes() {
			return bytes
		},
		get evictions() {
			return evictions
		},
		get(key) {
			return read(key)?.value
		},
		getEntry(key) {
			const node = read(key)
			return node && record(node)
		},
		has(key) {
			return read(key) !== undefined
		},
		set(key, value, write) {
			if (value === undefined) throw new TypeError('Cache values cannot be undefined')
			const cost = weight ? weight(value, key) : 0
			if (weight) checkCount(cost, 'weight')
			let expiresAt = 0
			let expired = false
			if (write?.expiresAt !== undefined) {
				if (write.ttlMs !== undefined) throw new TypeError('Choose ttlMs or expiresAt')
				expiresAt = checkTime(write.expiresAt, 'expiresAt')
				expired = expiresAt !== 0 && expiresAt <= now()
			} else {
				const duration = write ? checkTime(write.ttlMs, 'ttlMs') : ttlMs
				if (duration) expiresAt = checkTime(now() + duration, 'expiresAt')
			}
			const previous = items.get(key)
			if (previous) remove(previous)
			if (!maxEntries || expired || (maxBytes !== undefined && cost > maxBytes)) return false
			while (items.size >= maxEntries || (maxBytes !== undefined && bytes > maxBytes - cost))
				evict()
			const node: Node = {
				key,
				value,
				expiresAt,
				weight: cost,
				visited: false,
				newer: undefined,
				older: newest,
			}
			if (newest) newest.newer = node
			else oldest = node
			newest = node
			hand ??= node
			items.set(key, node)
			bytes += cost
			return true
		},
		delete(key) {
			const node = items.get(key)
			if (!node) return false
			remove(node)
			return true
		},
		clear() {
			items.clear()
			hand = newest = oldest = undefined
			bytes = 0
		},
		*keys() {
			for (const node of items.values()) if (live(node)) yield node.key
		},
		*entries() {
			for (const node of items.values()) if (live(node)) yield record(node)
		},
	}
}
