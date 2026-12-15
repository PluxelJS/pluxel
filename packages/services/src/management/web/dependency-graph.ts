import {
	comparePluginDefinitionAddress,
	comparePluginNodeAddress,
	pluginDefinitionAddressEqual,
	pluginNodeIndexKey,
} from '@pluxel/core'
import type {
	PluginDependencyGraphEdge,
	PluginDependencyGraphNode,
	PluginDependencyGraphSnapshot,
} from './protocol'
import { RuntimeProtocolValidationError } from './validation'

export function comparePluginDependencyEdges(
	left: PluginDependencyGraphEdge,
	right: PluginDependencyGraphEdge,
): number {
	return (
		comparePluginNodeAddress(left.consumer, right.consumer) ||
		comparePluginDefinitionAddress(left.requirement, right.requirement)
	)
}

type Vertex = { effective: boolean; incoming: number; consumers: Vertex[] }

/** Both projection and wire decoding supply frozen records in canonical order. Only effective edges must form a DAG. */
export function finalizePluginDependencyGraph(
	nodes: PluginDependencyGraphNode[],
	edges: PluginDependencyGraphEdge[],
): PluginDependencyGraphSnapshot {
	const vertices = new Map<string, Vertex>()
	let previousNode: PluginDependencyGraphNode | undefined
	for (const node of nodes) {
		const { status, effective } = node
		if (effective && (status.desiredState !== 'running' || status.availability !== 'available'))
			fail('effective node must be desired running and available')
		if (previousNode) {
			const order = comparePluginNodeAddress(previousNode.status.address, status.address)
			if (order === 0) fail('nodes contain a duplicate node address')
			if (order > 0) fail('nodes must be sorted by canonical node identity')
		}
		previousNode = node
		vertices.set(pluginNodeIndexKey(status.address), { effective, incoming: 0, consumers: [] })
	}
	let previousEdge: PluginDependencyGraphEdge | undefined
	for (const edge of edges) {
		if (previousEdge) {
			const order = comparePluginDependencyEdges(previousEdge, edge)
			if (order === 0) fail('edges contain a duplicate consumer and requirement')
			if (order > 0) fail('edges must be sorted by canonical consumer and requirement identity')
		}
		previousEdge = edge
		const consumer = vertices.get(pluginNodeIndexKey(edge.consumer))
		if (!consumer) fail('edge consumer must exist in nodes')
		if (edge.resolution.state === 'unresolved') continue
		const { provider: address, via } = edge.resolution
		if (
			via === 'direct' &&
			(address.variant !== 'default' ||
				!pluginDefinitionAddressEqual(address.definition, edge.requirement))
		)
			fail('direct edge must target the default node of its requirement')
		const provider = vertices.get(pluginNodeIndexKey(address))
		if (!provider && edge.mode === 'required')
			fail('resolved required edge provider must exist in nodes')
		if (!edge.effective) continue
		if (!consumer.effective) fail('effective edge consumer must be an effective node')
		if (!provider?.effective) fail('effective edge provider must be an effective node')
		consumer.incoming++
		provider.consumers.push(consumer)
	}
	const ready: Vertex[] = []
	for (const vertex of vertices.values()) if (vertex.incoming === 0) ready.push(vertex)
	for (const vertex of ready) {
		for (const consumer of vertex.consumers) if (--consumer.incoming === 0) ready.push(consumer)
	}
	if (ready.length !== vertices.size) fail('effective node and edge subset must be a DAG')
	return Object.freeze({ nodes: Object.freeze(nodes), edges: Object.freeze(edges) })
}

function fail(message: string): never {
	throw new RuntimeProtocolValidationError(`plugin dependency graph ${message}`)
}
