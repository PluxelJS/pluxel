import type {
	PluginDefinitionAddress,
	PluginForkNodeAddress,
	PluginNodeAddress,
} from '@pluxel/core'
import type { ConcretePluginDefinitionCandidate } from '@pluxel/core/internal'
import { test } from 'vitest'
import { createPluginCatalogSnapshot, reconcilePluginGraph } from '../src/internal'
import { applyHostPolicyMutation, validateHostPolicyChange } from '../src/mutation'
import { freezeTrustedHostGraphPolicy, hostGraphPolicyPatch } from '../src/state'
import type { HostGraphPolicySnapshot } from '../src/policy'

const definition = (name: string): PluginDefinitionAddress => ({
	entry: { kind: 'package-root', packageName: `@bench/${name}` },
	exportName: 'Plugin',
})

const Consumer = definition('consumer')
const Requirement = definition('requirement')
const provider: PluginNodeAddress = {
	definition: definition('provider'),
	variant: 'default',
}
const forkProjectionDefinition = definition('fork-projection')
const forkProjectionCandidate = Object.freeze({
	implementation: class ForkProjectionProvider {},
	declaration: Object.freeze({
		address: forkProjectionDefinition,
		displayName: 'ForkProjectionProvider',
		requires: Object.freeze([]),
		optional: Object.freeze([]),
		attachments: Object.freeze([]),
		parts: Object.freeze([]),
		forkable: true,
	}),
}) as unknown as ConcretePluginDefinitionCandidate
const forkProjectionCatalog = createPluginCatalogSnapshot(1, [
	{ candidate: forkProjectionCandidate },
])
const forkProjectionSizes = [1, 10, 100, 1_000] as const
const consumerCount = 5_000
const removalCount = 1_000
const consumers: PluginForkNodeAddress[] = Array.from({ length: consumerCount }, (_, index) => ({
	definition: Consumer,
	variant: 'fork',
	forkId: `consumer-${index}`,
}))
const state: HostGraphPolicySnapshot = Object.freeze({
	autoStart: Object.freeze([...consumers]),
	forks: Object.freeze([]),
	providerDefaults: Object.freeze([]),
	dependencyOverrides: Object.freeze(
		consumers.map((consumer) =>
			Object.freeze({
				consumer,
				requirement: Requirement,
				provider: provider,
			}),
		),
	),
})
const removal = hostGraphPolicyPatch(
	...consumers.slice(0, removalCount).map((node) => ({
		type: 'remove-node-policy' as const,
		node,
	})),
)

// oxlint-disable-next-line vitest/expect-expect -- A Vitest 5 benchmark test measures the registered work rather than asserting a result.
test('Host graph policy indexed mutation', async ({ bench }) => {
	const snapshot = freezeTrustedHostGraphPolicy({ ...state, forks: consumers })
	const reread = freezeTrustedHostGraphPolicy(structuredClone(snapshot))
	const catalog = createPluginCatalogSnapshot(1, [])
	const removeConsumers = (input: HostGraphPolicySnapshot) => {
		const next = applyHostPolicyMutation(catalog, input, removal)
		if (next.dependencyOverrides.length !== consumerCount - removalCount) {
			throw new Error('Host graph policy benchmark produced an invalid result')
		}
	}
	await bench('remove 1,000 consumers from 5,000 overrides', () => removeConsumers(state)).run({
		iterations: 5,
		warmupIterations: 1,
	})
	await bench('remove 1,000 consumers from a published snapshot', () =>
		removeConsumers(snapshot)).run({ iterations: 5, warmupIterations: 1 })
	await bench('validate a reread of 5,000 unchanged overrides', () => {
		validateHostPolicyChange(catalog, snapshot, reread)
	}).run({ iterations: 5, warmupIterations: 1 })
})

// oxlint-disable-next-line vitest/expect-expect -- A Vitest 5 benchmark test measures the registered work rather than asserting a result.
test('stopped durable fork projection', async ({ bench }) => {
	const projections = forkProjectionSizes.map((size) => {
		const graphPolicy: HostGraphPolicySnapshot = Object.freeze({
			autoStart: Object.freeze([]),
			forks: Object.freeze(
				Array.from({ length: size }, (_, index) =>
					Object.freeze({
						definition: forkProjectionDefinition,
						variant: 'fork' as const,
						forkId: `stopped-${index}`,
					}),
				),
			),
			providerDefaults: Object.freeze([]),
			dependencyOverrides: Object.freeze([]),
		})

		return bench(`project ${size} stopped durable fork${size === 1 ? '' : 's'} without Core operations`, () => {
			const plan = reconcilePluginGraph({
				catalog: forkProjectionCatalog,
				graphPolicy,
				policyRevision: 1,
			})
			if (
				plan.coreOperations.length > 0 ||
				plan.applied.nodes.size > 0 ||
				plan.blocked.length > 0
			) {
				throw new Error('Stopped durable fork projection allocated applied Core work')
			}
		})
	})

	await bench.compare(...projections, { iterations: 10, warmupIterations: 2 })
})
