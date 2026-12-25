import { expectTypeOf, test } from 'vitest'
import { createResourcePool, SharedRequest, type ResourcePool } from '@pluxel/kit/resource'

test('SharedRequest and ResourcePool return exact value types and satisfy Disposable', () => {
	const request = new SharedRequest(async () => 42)
	expectTypeOf(request.join()).toEqualTypeOf<Promise<number>>()
	expectTypeOf(request[Symbol.dispose]()).toEqualTypeOf<void>()
	expectTypeOf(request).toExtend<Disposable>()

	const pool = createResourcePool<string, number>()
	expectTypeOf(pool).toEqualTypeOf<ResourcePool<string, number>>()
	expectTypeOf(pool.load('k', async () => 1)).toEqualTypeOf<Promise<number>>()
	expectTypeOf(pool[Symbol.dispose]()).toEqualTypeOf<void>()
	expectTypeOf(pool).toExtend<Disposable>()

	const nullablePool = createResourcePool<string, number | undefined>()
	expectTypeOf(nullablePool.load('k', async () => undefined)).toEqualTypeOf<
		Promise<number | undefined>
	>()
})
