import { expectTypeOf, test } from 'vitest'
import { createCache, type LocalCache, type CacheEntry } from '@pluxel/kit/cache'

test('cache preserves key/value types and requires a weight when setting a byte budget', () => {
	const cache = createCache<string, Uint8Array>({
		maxEntries: 6,
		maxBytes: 1024,
		weight: (value, key) => value.byteLength + key.length,
	})
	expectTypeOf(cache).toEqualTypeOf<LocalCache<string, Uint8Array>>()
	expectTypeOf(cache.get('a')).toEqualTypeOf<Uint8Array | undefined>()
	expectTypeOf(cache.getEntry('a')).toEqualTypeOf<CacheEntry<string, Uint8Array> | undefined>()
	// @ts-expect-error domain is fixed at construction
	cache.set(1, new Uint8Array(2))
	// @ts-expect-error absolute and relative deadlines are mutually exclusive
	cache.set('k', new Uint8Array(2), { ttlMs: 1, expiresAt: 2 })
	// @ts-expect-error byte budgets require declared weights
	createCache({ maxEntries: 1, maxBytes: 2 })
	// @ts-expect-error weights require a byte budget
	createCache({ maxEntries: 1, weight: () => 1 })
})
