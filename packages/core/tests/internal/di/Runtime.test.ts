import { expect, it } from 'vitest'
import { DraftGraph, Runtime } from '../../../src/internal/di'

it('shares retained instances by node and rebuilds only withdrawn generations', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'provider', tokens: ['service'], create: () => ({}) })
	draft.put({ key: 'consumer', deps: ['service'], create: (service) => ({ service }) })
	draft.put({ key: 'isolated', create: () => ({}) })
	const built = draft.build()
	if (built.ok === false) throw built.err
	const graph = built.val.commit()
	const observer = new Runtime(graph, draft.instances)
	const mutator = new Runtime(graph, draft.instances)
	const first = observer.ensureByKey<{ service: unknown }>('consumer')
	const isolated = observer.ensureByKey('isolated')
	expect(first.service).toBe(mutator.ensureByKey('provider'))

	mutator.deleteMany(new Set(['provider', 'consumer']).values())
	expect(observer.peekByKey('provider')).toBeUndefined()
	expect(observer.peekByKey('consumer')).toBeUndefined()
	const second = mutator.ensureByKey<{ service: unknown }>('consumer')
	expect(second.service).not.toBe(first.service)
	expect(observer.ensureByKey('consumer')).toBe(second)
	expect(observer.ensureByKey('isolated')).toBe(isolated)
})
