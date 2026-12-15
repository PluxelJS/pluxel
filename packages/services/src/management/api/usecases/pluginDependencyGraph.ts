import {
	parsePluginNodeAddress,
	parsePluginDefinitionAddress,
	comparePluginNodeAddress,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type Context,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	requirePluginHostCoordinator,
	type CorePluginDependencyAdjacencyEdge,
	type HostPluginGraphCommittedView,
	type HostOperationOptions,
} from '@pluxel/host/internal'
import { projectCommittedPluginCatalog } from './plugins'
import { selectPluginRequirement } from './pluginDependencies'
import {
	comparePluginDependencyEdges,
	finalizePluginDependencyGraph,
	isDefaultTarget,
} from '../../web/dependency-graph'
import type { PluginDependencyGraphEdge, PluginDependencyGraphSnapshot } from '../../web/protocol'

export function pluginDependencyGraph(
	ctx: Context,
	options?: HostOperationOptions,
): Promise<PluginDependencyGraphSnapshot> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.readCommitted((view) => projectPluginDependencyGraph(ctx, view), options)
}

/** @internal Pure presenter over one coordinator-pinned committed process view. */
export function projectPluginDependencyGraph(
	ctx: Context,
	view: HostPluginGraphCommittedView,
): PluginDependencyGraphSnapshot {
	const catalog = projectCommittedPluginCatalog(ctx, view)
	const applied = view.applied.nodes
	const coreAdjacency = view.readCommittedDependencyAdjacency()
	const coreNodes = new Set(coreAdjacency.nodes.map(pluginNodeIndexKey))
	if (
		applied.size !== coreNodes.size ||
		coreNodes.size !== coreAdjacency.nodes.length ||
		[...applied.keys()].some((key) => !coreNodes.has(key))
	)
		throw new Error(
			'[runtime:dependency-graph] Runtime and Core committed node membership diverged',
		)

	const nodes = catalog.plugins
		.map((status) =>
			Object.freeze({
				status,
				effective: applied.has(pluginNodeIndexKey(status.address)),
			}),
		)
		.sort((left, right) => comparePluginNodeAddress(left.status.address, right.status.address))
	const requiredAdjacency = trackAdjacency(coreAdjacency.required, 'required')
	const optionalAdjacency = trackAdjacency(coreAdjacency.optional, 'optional')
	const edges: PluginDependencyGraphEdge[] = []
	for (const { status } of nodes) {
		if (status.availability !== 'available') continue
		const consumer = status.address
		const declaration = view.catalog.declarations.get(
			pluginDefinitionIndexKey(consumer.definition),
		)!
		// The aggregate optional list omits requests also made by a constructor.
		// Deduplicate root and Part requests only after resolving this consumer's override.
		const optional = new Map<string, PluginDefinitionAddress>()
		for (const request of declaration.dependencyRequests) {
			if (request.mode === 'optional')
				optional.set(pluginDefinitionIndexKey(request.definition), request.definition)
		}
		for (const requirement of declaration.requires) {
			const { override, inherited, direct } = selectPluginRequirement(view, consumer, requirement)
			if (!override || isDefaultTarget(requirement, override))
				optional.delete(pluginDefinitionIndexKey(requirement))
			const provider = override ?? inherited
			const identity = {
				consumer,
				requirement: parsePluginDefinitionAddress(requirement),
				mode: 'required' as const,
			}
			if (!provider) {
				edges.push(
					Object.freeze({
						...identity,
						resolution: Object.freeze({ state: 'unresolved' as const }),
						effective: false as const,
					}),
				)
				continue
			}
			const via = override ? 'dependency-override' : direct ? 'direct' : 'provider-default'
			edges.push(
				Object.freeze({
					...identity,
					resolution: Object.freeze({
						state: 'resolved' as const,
						provider: parsePluginNodeAddress(provider),
						via,
					}),
					effective: requiredAdjacency.match(consumer, provider),
				}),
			)
		}
		for (const requirement of optional.values()) {
			const provider = parsePluginNodeAddress({ definition: requirement, variant: 'default' })
			edges.push(
				Object.freeze({
					consumer,
					requirement: provider.definition,
					mode: 'optional' as const,
					resolution: Object.freeze({
						state: 'resolved' as const,
						provider,
						via: 'direct' as const,
					}),
					effective: optionalAdjacency.match(consumer, provider),
				}),
			)
		}
	}
	edges.sort(comparePluginDependencyEdges)
	requiredAdjacency.assertCovered()
	optionalAdjacency.assertCovered()
	return finalizePluginDependencyGraph(nodes, edges)
}

/** Several requirements can share one Core link. A match covers that link without consuming it. */
function trackAdjacency(
	edges: readonly CorePluginDependencyAdjacencyEdge[],
	mode: PluginDependencyGraphEdge['mode'],
) {
	const covered = new Map<string, boolean>()
	for (const { consumer, provider } of edges) covered.set(adjacencyKey(consumer, provider), false)
	return {
		match(consumer: PluginNodeAddress, provider: PluginNodeAddress): boolean {
			const key = adjacencyKey(consumer, provider)
			if (!covered.has(key)) return false
			covered.set(key, true)
			return true
		},
		assertCovered(): void {
			for (const matched of covered.values()) {
				if (!matched)
					throw new Error(
						`[runtime:dependency-graph] Core and projected ${mode} adjacency diverged`,
					)
			}
		},
	}
}

function adjacencyKey(consumer: PluginNodeAddress, provider: PluginNodeAddress): string {
	return `${pluginNodeIndexKey(consumer)}:${pluginNodeIndexKey(provider)}`
}
