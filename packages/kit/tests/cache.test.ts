import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createCache } from '@pluxel/kit/cache'

test('SIEVE hits keep insertion order, survive a scan and advance the hand on invalidation', () => {
	const cache = createCache<string, number>({ maxEntries: 3 })
	cache.set('a', 1)
	cache.set('b', 2)
	cache.set('c', 3)
	assert.equal(cache.get('a'), 1)
	assert.deepEqual([...cache.keys()], ['a', 'b', 'c'])
	cache.set('d', 4)
	assert.deepEqual([...cache.keys()], ['a', 'c', 'd'])
	assert.equal(cache.delete('c'), true)
	cache.set('e', 5)
	cache.set('f', 6)
	assert.deepEqual([...cache.keys()], ['a', 'e', 'f'])
	assert.equal(cache.evictions, 2)
	assert.equal(cache.delete('d'), false)
	cache.clear()
	assert.equal(cache.size, 0)
	assert.equal(cache.evictions, 2)
	cache.set('a', 7)
	assert.equal(cache.get('a'), 7)
})

test('touching all entries wraps the hand, admits new data and retains the configured bound', () => {
	const cache = createCache<object, number>({ maxEntries: 1 })
	const first = {}
	const second = {}
	cache.set(first, 1)
	assert.ok(cache.has(first))
	assert.ok(cache.set(second, 2))
	assert.deepEqual([...cache.keys()], [second])
	assert.equal(cache.has(first), false)
	assert.equal(cache.get(second), 2)
	assert.equal(cache.evictions, 1)
})

test('weights enforce a byte limit, remove superseded values and never evict for an oversized item', () => {
	const cache = createCache<string, string>({
		maxEntries: 4,
		maxBytes: 6,
		weight: (value, key) => key.length + value.length,
	})
	cache.set('a', '1')
	cache.set('b', '2')
	cache.set('c', '3')
	assert.equal(cache.bytes, 6)
	cache.set('b', '')
	assert.equal(cache.bytes, 5)
	assert.equal(cache.set('c', 'oversized'), false)
	assert.deepEqual([...cache.keys()], ['a', 'b'])
	assert.equal(cache.bytes, 3)
	assert.equal(cache.evictions, 0)
	cache.set('d', '12345')
	assert.equal(cache.evictions, 2)
	assert.deepEqual([...cache.keys()], ['d'])
	assert.equal(cache.bytes, 6)
	cache.clear()
	assert.equal(cache.bytes, 0)

	const disabled = createCache<number, null>({ maxEntries: 0 })
	assert.equal(disabled.set(0, null), false)
	const free = createCache<number, null>({ maxEntries: 1, maxBytes: 0, weight: () => 0 })
	assert.equal(free.set(0, null), true)
	assert.equal(free.get(0), null)
})

test('lazy expiration retains absolute deadlines, supports fractional TTLs and drops expired entries without counting evictions', () => {
	let time = 1
	const cache = createCache<number, string>({
		maxEntries: 3,
		maxBytes: 3,
		weight: (v) => v.length,
		ttlMs: 0.5,
		now: () => time,
	})
	cache.set(1, 'a')
	cache.set(2, 'b', { ttlMs: 0 })
	cache.set(3, 'c', { expiresAt: 3 })
	const entry = cache.getEntry(1)!
	assert.deepEqual(entry, { key: 1, value: 'a', expiresAt: 1.5 })
	Object.assign(entry, { value: 'changed', expiresAt: 0 })
	assert.equal(cache.get(1), 'a')
	time = 1.5
	cache.set(4, 'd')
	assert.equal(cache.has(1), false)
	assert.equal(cache.evictions, 0)
	time = 2
	assert.equal(cache.size, 3)
	assert.deepEqual(
		[...cache.entries()],
		[
			{ key: 2, value: 'b', expiresAt: 0 },
			{ key: 3, value: 'c', expiresAt: 3 },
		],
	)
	assert.equal(cache.bytes, 2)
	assert.equal(cache.set(3, 'c', { expiresAt: time }), false)
	assert.equal(cache.getEntry(3), undefined)
	time = 400
	assert.equal(cache.get(2), 'b')
	cache.set(5, 'e')
	time++
	assert.equal(cache.get(5), undefined)
	assert.equal(cache.size, 1)
})

test('invalid inputs and throwing weights leave the previous entry and capacity intact', () => {
	for (const n of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => createCache({ maxEntries: n }), /maxEntries/)
		assert.throws(() => createCache({ maxEntries: 1, maxBytes: n, weight: () => 0 }), /maxBytes/)
	}
	const cache = createCache<string, number>({
		maxEntries: 2,
		maxBytes: 2,
		weight(v) {
			if (v === 17) throw Error('bad payload')
			return v
		},
	})
	cache.set('key', 1)
	assert.throws(() => cache.set('key', -1), /weight/)
	assert.throws(() => cache.set('key', 17), /bad payload/)
	assert.throws(() => cache.set('key', 1, { ttlMs: NaN }), /ttlMs/)
	assert.throws(() => cache.set('key', 1, { expiresAt: -1 }), /expiresAt/)
	assert.throws(() => cache.set('key', 1, { ttlMs: 1, expiresAt: 7 } as never), /Choose/)
	assert.throws(() => cache.set('key', undefined as never), /undefined/)
	assert.equal(cache.get('key'), 1)
	assert.equal(cache.bytes, 1)
})

test('key iteration supports direct invalidation and keeps accounting consistent', () => {
	const cache = createCache<number, number>({ maxEntries: 15, maxBytes: 19, weight: (v) => v })
	for (let i = 0; i < 2000; i++) {
		const key = i % 23
		cache.set(key, i % 7)
		if (i % 2 === 0) cache.has((key + 22) % 23)
		if (i % 7 === 0) cache.delete((key + 20) % 23)
		if (i % 17 === 0) for (const k of cache.keys()) if (k % 5 === 0) cache.delete(k)
		const records = [...cache.entries()]
		assert.equal(records.length, cache.size)
		assert.equal(
			records.reduce((n, entry) => n + entry.value, 0),
			cache.bytes,
		)
		assert.ok(cache.size <= 15 && cache.bytes <= 19)
	}
})
