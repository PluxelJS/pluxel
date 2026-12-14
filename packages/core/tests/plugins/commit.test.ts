import { expect, it } from 'vitest'
import {
	computeInitPlan,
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
	const plan = computeInitPlan(deps.keys(), (id) => deps.get(id)!)
	const failed = await startPluginsTopo(
		plan,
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
	const plan = computeInitPlan([0, 1, 2, 3], (id) => (id >= 2 ? [1] : []))
	const release = Promise.withResolvers<void>()
	const started: number[] = []
	let active = 0
	let peak = 0
	const failed = await startPluginsTopo(
		plan,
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
	const plan = computeInitPlan([0, 1, 2, 3, 4], (id) => (id === 0 ? [] : [0]))
	let active = 0
	let peak = 0
	const failed = await startPluginsTopo(
		plan,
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
		const plan = computeInitPlan(ids, () => [])
		const failed = await startPluginsTopo(plan, async (id) => {
			if (id === 1) throw new Error('failed to start')
			return true
		})
		expect(failed).toEqual(new Set([1]))
	}
})
