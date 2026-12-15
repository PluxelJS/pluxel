import { expectTypeOf } from 'vitest'
import type { WorkbenchPortableValue, WorkbenchPortableValueErrorCode } from '@pluxel/workbench'
import { consumeWorkbenchValue, type WorkbenchSnapshot } from '@pluxel/workbench/client'

const detached = consumeWorkbenchValue({ nested: { value: 'safe' }, items: [1, 2] })
expectTypeOf(detached).toEqualTypeOf<{
	readonly nested: { readonly value: string }
	readonly items: readonly number[]
}>()

const asynchronous = consumeWorkbenchValue(Promise.resolve({ nested: { value: 'safe' } }))
expectTypeOf(asynchronous).toEqualTypeOf<Promise<{ readonly nested: { readonly value: string } }>>()

expectTypeOf<WorkbenchSnapshot<{ value: { count: number } }>>().toEqualTypeOf<{
	readonly value: { readonly count: number }
}>()
expectTypeOf<WorkbenchSnapshot<[string, { count: number }]>>().toEqualTypeOf<
	readonly [string, { readonly count: number }]
>()
expectTypeOf<WorkbenchPortableValueErrorCode>().toEqualTypeOf<
	| 'workbench_non_portable_value'
	| 'workbench_portable_value_too_deep'
	| 'workbench_portable_value_too_large'
	| 'workbench_transport_dispose_failed'
>()
expectTypeOf<WorkbenchPortableValue>().toMatchTypeOf<
	null | boolean | number | string | readonly WorkbenchPortableValue[] | object
>()
