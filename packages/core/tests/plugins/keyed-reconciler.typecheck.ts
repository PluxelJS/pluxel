import {
	createKeyedReconciler,
	type Context,
	type KeyedItemContext,
	type KeyedReconciler,
} from '@pluxel/core'
import { expectTypeOf } from 'vitest'

declare const ctx: Context
type Spec = { url: string }
type Summary = { connected: boolean }

const withSummary = createKeyedReconciler(ctx, {
	name: 'with summary',
	async run(_id, spec: Spec, item: KeyedItemContext<unknown>) {
		item.signal.throwIfAborted()
		return { state: 'ready', handle: spec.url, summary: { connected: true } }
	},
})
expectTypeOf(withSummary).toEqualTypeOf<KeyedReconciler<Spec, string, Summary>>()

const inferred = createKeyedReconciler(ctx, {
	name: 'infer from spec and return value',
	async run(_id, spec: Spec) {
		return { state: 'ready', handle: spec.url, summary: { connected: true } }
	},
})
expectTypeOf(inferred).toEqualTypeOf<KeyedReconciler<Spec, string, Summary>>()

const withStatus = createKeyedReconciler(ctx, {
	name: 'report status from run',
	async run(_id, spec: Spec, item): Promise<{ state: 'ready'; handle: string; summary: Summary }> {
		item.setStatus({ state: 'ready', summary: { connected: false } })
		// @ts-expect-error Status summaries use the shape returned from run.
		item.setStatus({ state: 'ready', summary: { connected: 'no' } })
		return { state: 'ready', handle: spec.url, summary: { connected: true } }
	},
})
expectTypeOf(withStatus).toEqualTypeOf<KeyedReconciler<Spec, string, Summary>>()

const withoutSummary = createKeyedReconciler(ctx, {
	name: 'without summary',
	async run(_id, spec: Spec, item) {
		item.setStatus({ state: 'ready', summary: 'runtime status' })
		return { state: 'ready', handle: spec.url }
	},
})
expectTypeOf(withoutSummary).toEqualTypeOf<KeyedReconciler<Spec, string, unknown>>()

export async function reconcilerSignalTypes(signal: AbortSignal): Promise<void> {
	await withSummary.reconcile({ a: { url: 'https://example.test' } }, { signal })
	await withSummary.retry('a', { signal })
}
