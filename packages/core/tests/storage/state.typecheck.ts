import type { StateInitial, StateService } from '@pluxel/core'
import type { Store } from '@pluxel/core/store'
import * as v from 'valibot'

interface Counters {
	counts: { reads: number }[]
}

export async function managedState(service: StateService) {
	const initial: Counters = { counts: [{ reads: 1 }] }
	const store: Store<Counters> = await service.open(initial)
	store.setState((current) => ({ counts: [...current.counts, { reads: 2 }] }))
	// @ts-expect-error Initial state is a value.
	await service.open(() => initial)
	// @ts-expect-error StateInitial excludes undefined even with strictNullChecks disabled.
	const absent: StateInitial<undefined> = undefined
	void absent
	// @ts-expect-error A symbol root is not JSON.
	await service.open(Symbol())
	// @ts-expect-error A bigint root is not JSON.
	await service.open(1n)
	// @ts-expect-error Persistence belongs to the service.
	await store.flush()
	const schema = v.object({ count: v.number() })
	const checked: Store<{ count: number }> = await service.open({ count: 0 }, { schema })
	// @ts-expect-error Initial state is checked against the schema input.
	await service.open({ count: 'bad' }, { schema })
	return checked
}
