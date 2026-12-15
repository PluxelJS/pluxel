import {
	formatPluginDefinitionReference,
	formatPluginNodeRoute,
	parsePluginDefinitionReference,
	parsePluginNodeRoute,
	type PluginNodeAddress,
} from '@pluxel/core'
import type { PluginDependencyGraphEdge } from '@pluxel/services/management/client'

export const PLUGIN_GRAPH_ROUTE = '/plugin-graph'

export type PluginGraphEdgeIdentity = Pick<
	PluginDependencyGraphEdge,
	'consumer' | 'requirement' | 'mode'
>

export type PluginGraphFocus =
	| Readonly<{ kind: 'node'; address: PluginNodeAddress }>
	| (Readonly<{ kind: 'edge' }> & PluginGraphEdgeIdentity)

export function buildPluginGraphNodeHref(address: PluginNodeAddress): string {
	return `${PLUGIN_GRAPH_ROUTE}/node/${formatPluginNodeRoute(address)}`
}

export function buildPluginGraphEdgeHref({
	consumer,
	requirement,
	mode,
}: PluginGraphEdgeIdentity): string {
	const relation = mode === 'required' ? 'requires' : 'optional'
	return `${PLUGIN_GRAPH_ROUTE}/edge/${formatPluginNodeRoute(consumer)}/${relation}/${encodeURIComponent(formatPluginDefinitionReference(requirement))}`
}

export function parsePluginGraphFocus(pathname: string): PluginGraphFocus | null {
	try {
		if (
			!pathname.startsWith('/') ||
			pathname.endsWith('/') ||
			pathname.includes('//') ||
			pathname.includes('?') ||
			pathname.includes('#')
		) {
			return null
		}
		const segments = pathname.slice(1).split('/')
		if (segments[0] !== 'plugin-graph') return null
		const kind = segments[1]
		if (kind !== 'node' && kind !== 'edge') return null
		const parsedNode = parsePluginNodeRoute(segments.slice(2))
		const offset = 2 + parsedNode.consumedSegments
		const rawNodeRoute = segments.slice(2, offset).join('/')
		if (formatPluginNodeRoute(parsedNode.nodeAddress) !== rawNodeRoute) return null
		if (kind === 'node') {
			return offset === segments.length
				? Object.freeze({ kind: 'node', address: parsedNode.nodeAddress })
				: null
		}
		const relation = segments[offset]
		if ((relation !== 'requires' && relation !== 'optional') || offset + 2 !== segments.length)
			return null
		const rawRequirement = segments[offset + 1] ?? ''
		const requirement = parsePluginDefinitionReference(decodeURIComponent(rawRequirement))
		if (encodeURIComponent(formatPluginDefinitionReference(requirement)) !== rawRequirement) {
			return null
		}
		return Object.freeze({
			kind: 'edge',
			consumer: parsedNode.nodeAddress,
			requirement,
			mode: relation === 'requires' ? 'required' : 'optional',
		})
	} catch {
		return null
	}
}
