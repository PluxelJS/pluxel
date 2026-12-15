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
	const observer = new Runtime(graph)
	draft.put({ key: 'added', create: () => ({}) })
	const next = draft.build()
	if (next.ok === false) throw next.err
	const mutator = observer.forGraph(next.val.commit())
	expect(() => observer.ensureByKey('added')).toThrow('Unknown node key')
	expect(mutator.ensureByKey('added')).toEqual({})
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

it('resolves a deep chain from a cold graph without using the JavaScript call stack', () => {
	const draft = new DraftGraph()
	const keys = Array.from({ length: 12_000 }, () => Symbol())
	for (const [index, key] of keys.entries()) {
		draft.put({
			key,
			deps: index === 0 ? [] : [keys[index - 1]!],
			create: (depth) => (depth === undefined ? 1 : Number(depth) + 1),
		})
	}
	const built = draft.build()
	if (built.ok === false) throw built.err
	const runtime = new Runtime(built.val.commit())
	expect(runtime.ensureByKey(keys.at(-1)!)).toBe(keys.length)
})

it('retries a failed construction without losing cached undefined or repeating shared inputs', () => {
	const draft = new DraftGraph()
	const calls: string[] = []
	const failure = new Error('provider unavailable')
	let fail = true
	draft.put({
		key: 'empty',
		create: () => {
			calls.push('empty')
		},
	})
	draft.put({
		key: 'value',
		tokens: ['alias'],
		deps: ['empty'],
		create: () => {
			calls.push('value')
			if (fail) throw failure
			return {}
		},
	})
	draft.put({
		key: 'observer',
		create: () => {
			throw new Error('unexpected optional activation')
		},
	})
	draft.put({
		key: 'consumer',
		deps: ['empty', 'alias', 'value', 'empty'],
		optionalDeps: ['observer'],
		create: (...inputs) => inputs,
	})
	const built = draft.build()
	if (built.ok === false) throw built.err
	const runtime = new Runtime(built.val.commit())
	expect(() => runtime.ensureByKey('consumer')).toThrow(failure)
	fail = false
	const inputs = runtime.ensureByKey<unknown[]>('consumer')
	expect(inputs).toEqual([undefined, {}, {}, undefined])
	expect(inputs[1]).toBe(inputs[2])
	expect(calls).toEqual(['empty', 'value', 'value'])
})
