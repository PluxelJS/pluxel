import assert from 'node:assert/strict'
import { test } from 'vitest'
import { report } from './report.ts'
import { createCache } from '@pluxel/kit/cache'

const capacity = 1024
const batch = 256
const hot = 32
const ttlMs = 60_000
const measurement = { time: 300, iterations: 100, warmupTime: 150, warmupIterations: 20 }

// Small count-bounded reference model. Both paths use the same keys and wall-clock TTL.
function mapLru() {
	const entries = new Map<number, { value: number; expiresAt: number }>()
	return {
		get(key: number) {
			const entry = entries.get(key)
			if (!entry) return undefined
			entries.delete(key)
			if (entry.expiresAt <= Date.now()) return undefined
			entries.set(key, entry)
			return entry.value
		},
		set(key: number, value: number) {
			entries.delete(key)
			if (entries.size === capacity) entries.delete(entries.keys().next().value!)
			entries.set(key, { value, expiresAt: Date.now() + ttlMs })
		},
	}
}

function setup(cache: {
	get(key: number): number | undefined
	set(key: number, value: number): void
}) {
	let next = capacity
	for (let i = 0; i < capacity; i++) cache.set(i, i)
	return {
		hits() {
			let sum = 0
			for (let i = 0; i < batch; i++) sum += cache.get(i % hot)!
			return sum
		},
		write() {
			for (let i = 0; i < batch; i++) {
				cache.set(next, next)
				next++
			}
		},
		hotCount() {
			let hits = 0
			for (let i = 0; i < hot; i++) if (cache.get(i) !== undefined) hits++
			return hits
		},
	}
}

test('Local cache with TTL, 256 lookups across 32 hot keys', async ({ bench }) => {
	const sieve = setup(createCache<number, number>({ maxEntries: capacity, ttlMs }))
	const lru = setup(mapLru())
	assert.equal(lru.hits(), sieve.hits())
	let sum = 0
	const results = await bench.compare(
		bench('SIEVE', () => {
			sum = sieve.hits()
		}),
		bench('Map LRU', () => {
			sum = lru.hits()
		}),
		measurement,
	)
	report('cache: 256 hits over 32 hot keys', [results.get('SIEVE'), results.get('Map LRU')])
	assert.equal(sum, (batch * (hot - 1)) / 2)
})

test('Local cache with TTL, 256 sequential inserts at capacity', async ({ bench }) => {
	const sieve = setup(createCache<number, number>({ maxEntries: capacity, ttlMs }))
	const lru = setup(mapLru())
	sieve.hits()
	lru.hits()
	for (let i = 0; i < capacity / batch; i++) {
		sieve.write()
		lru.write()
	}
	assert.equal(sieve.hotCount(), hot)
	assert.equal(lru.hotCount(), 0)
	const results = await bench.compare(
		bench('SIEVE', sieve.write),
		bench('Map LRU', lru.write),
		measurement,
	)
	report('cache: 256 inserts at capacity', [results.get('SIEVE'), results.get('Map LRU')])
})
