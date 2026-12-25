import { expect, it } from 'vitest'
import {
	dependencyOrder,
	startPluginsTopo,
	stopPluginsTopo,
} from '../../src/plugins/runtime/commit'

it.each([1, 2])(
	'stops every remaining node once even with a cycle (concurrency %i)',
	async (concurrency) => {
		const graph = new Map([
			['a', ['b']],
			['b', ['a']],
			['provider', ['consumer']],
			['consumer', []],
		])
		const stopped: string[] = []
		await stopPluginsTopo(
			(id) => graph.get(id)!,
			new Set(graph.keys()),
			async (id) => {
				stopped.push(id)
				if (id === 'consumer') throw new Error('cleanup failed')
			},
			{ concurrency },
		)
		expect(stopped).toEqual(['consumer', 'provider', 'a', 'b'])
	},
)

it('keeps stopping independent nodes if a stop callback throws before returning a promise', async () => {
	const stopped: number[] = []
	await stopPluginsTopo(
		() => [],
		new Set([1, 2, 3]),
		(id) => {
			stopped.push(id)
			if (id === 1) throw new Error('synchronous failure')
			return Promise.resolve()
		},
		{ concurrency: 2 },
	)
	expect(stopped).toEqual([1, 2, 3])
})

it('releases ordering-only edges of an already failed provider without starting it again', async () => {
	const deps = new Map([
		['provider', []],
		['required', ['provider']],
		['observer', ['provider']],
		['child', ['observer']],
	])
	const started: string[] = []
	const failed = await startPluginsTopo(
		(id) => deps.get(id)!,
		new Set(deps.keys()),
		async (id) => {
			started.push(id)
			return true
		},
		{ previousFailures: ['provider'], blocks: (id) => id !== 'observer' },
	)
	expect(failed).toEqual(new Set(['provider', 'required']))
	expect(started).toEqual(['observer', 'child'])
})

it('starts new dependents as slots open without waiting for an unrelated slow branch', async () => {
	const release = Promise.withResolvers<void>()
	const started: number[] = []
	let active = 0
	let peak = 0
	const failed = await startPluginsTopo(
		(id) => (id >= 2 ? [1] : []),
		new Set([0, 1, 2, 3]),
		async (id) => {
			started.push(id)
			peak = Math.max(peak, ++active)
			if (id === 0) await release.promise
			if (id === 3) release.resolve()
			active--
			return true
		},
		{ concurrency: 2 },
	)
	expect(failed.size).toBe(0)
	expect(started).toEqual([0, 1, 2, 3])
	expect(peak).toBe(2)
})

it('fills the concurrency limit after a single provider unlocks a wide branch', async () => {
	let active = 0
	let peak = 0
	const failed = await startPluginsTopo(
		(id) => (id === 0 ? [] : [0]),
		new Set([0, 1, 2, 3, 4]),
		async (id) => {
			if (id === 0) return true
			peak = Math.max(peak, ++active)
			await Promise.resolve()
			active--
			return true
		},
		{ concurrency: 3 },
	)
	expect(peak).toBe(3)
	expect(failed.size).toBe(0)
})

it('isolates a rejected start in single-node and larger plans alike', async () => {
	for (const ids of [[1], [1, 2]]) {
		const failed = await startPluginsTopo(
			() => [],
			new Set(ids),
			async (id) => {
				if (id === 1) throw new Error('failed to start')
				return true
			},
		)
		expect(failed).toEqual(new Set([1]))
	}
})

it('orders publication by complete dependency layers and breaks ties within each layer', () => {
	const dependencies = new Map([
		[5, [1]],
		[4, [2]],
		[0, [4, 5]],
		[2, []],
		[1, [99]],
	])
	expect(
		dependencyOrder(
			new Set(dependencies.keys()),
			(id) => dependencies.get(id)!,
			(a, b) => a - b,
		),
	).toEqual([1, 2, 4, 5, 0])
})

it('propagates an earlier failure across the selected nodes while releasing optional edges', async () => {
	const dependencies = new Map([
		[3, [2]],
		[2, [1]],
		[1, [0]],
		[4, [3]],
	])
	const started: number[] = []
	const failed = await startPluginsTopo(
		(id) => dependencies.get(id)!,
		new Set(dependencies.keys()),
		async (id) => {
			started.push(id)
			return true
		},
		{ previousFailures: [0], blocks: (id) => id !== 3 },
	)
	expect(started).toEqual([3, 4])
	expect(failed).toEqual(new Set([0, 1, 2]))
})

it('reports earlier failures in dependency order even if the consumer was selected first', async () => {
	const deps = new Map([
		[3, [1, 0]],
		[2, [0]],
		[1, []],
	])
	const blocked: number[] = []
	await startPluginsTopo(
		(id) => deps.get(id)!,
		new Set(deps.keys()),
		async () => true,
		{ previousFailures: [0], onDependencyBlocked: (id) => blocked.push(id) },
	)
	expect(blocked).toEqual([2, 3])
})

it('reports cyclic nodes via onUnscheduled even when previousFailures is non-empty and reads dependencies once per node', async () => {
	const deps = new Map([
		['a', ['b']],
		['b', ['a']],
		['blocked', ['previous']],
		['healthy', []],
	])
	let dependencyReads = 0
	const started: string[] = []
	const blocked: Array<[string, string]> = []
	const unscheduled: string[] = []
	const failed = await startPluginsTopo(
		(id) => {
			dependencyReads++
			return deps.get(id)!
		},
		new Set(deps.keys()),
		async (id) => {
			started.push(id)
			return true
		},
		{
			previousFailures: ['previous'],
			onDependencyBlocked: (id, dep) => blocked.push([id, dep]),
			onUnscheduled: (id) => unscheduled.push(id),
		},
	)
	expect(dependencyReads).toBe(deps.size)
	expect(started).toEqual(['healthy'])
	expect(blocked).toEqual([['blocked', 'previous']])
	expect(unscheduled).toEqual(['a', 'b'])
	expect(failed).toEqual(new Set(['previous', 'blocked', 'a', 'b']))
})
