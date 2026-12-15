import { baseLocale, type Locale } from '#i18n'
import { m } from '#i18n/messages'
import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	pluginDefinitionIndexKey,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import type {
	PluginDependencyGraphEdge,
	PluginDependencyGraphNode,
} from '@pluxel/services/management/client'
import type { PluginDependencyGraphProjection } from '../plugins/pluginDependencyGraphModel'
import { describePluginStatus } from '../plugins/pluginOverviewModel'
import type { PluginGraphEdgeIdentity, PluginGraphFocus } from './pluginGraphRoute'

export type PluginGraphView = 'effective' | 'declaration'
export type PluginGraphModeFilter = 'all' | 'required' | 'optional'

export type PluginGraphVisualNode =
	| Readonly<{
			id: string
			kind: 'plugin'
			address: PluginNodeAddress
			label: string
			qualifier?: string
			reference: string
			effective: boolean
			node: PluginDependencyGraphNode
	  }>
	| Readonly<{
			id: string
			kind: 'absent-provider'
			address: PluginNodeAddress
			label: string
			qualifier?: never
			reference: string
			effective: false
	  }>
	| Readonly<{
			id: string
			kind: 'unresolved-requirement'
			requirement: PluginDefinitionAddress
			label: string
			qualifier?: never
			reference: string
			effective: false
	  }>

export type PluginGraphVisualEdge = Readonly<{
	id: string
	source: string
	target: string
	mode: PluginDependencyGraphEdge['mode']
	effective: boolean
	edge: PluginDependencyGraphEdge
}>

export type PluginGraphComponent = Readonly<{
	id: string
	nodes: readonly PluginGraphVisualNode[]
	edges: readonly PluginGraphVisualEdge[]
}>

export type PluginGraphVisualModel = Readonly<{
	view: PluginGraphView
	mode: PluginGraphModeFilter
	problemCount: number
	hiddenDeclarationProblemCount: number
	nodes: readonly PluginGraphVisualNode[]
	edges: readonly PluginGraphVisualEdge[]
	connectedNodes: readonly PluginGraphVisualNode[]
	isolatedNodes: readonly PluginGraphVisualNode[]
	components: readonly PluginGraphComponent[]
	byId: ReadonlyMap<string, PluginGraphVisualNode>
	edgeById: ReadonlyMap<string, PluginGraphVisualEdge>
	incomingById: ReadonlyMap<string, readonly PluginGraphVisualEdge[]>
	outgoingById: ReadonlyMap<string, readonly PluginGraphVisualEdge[]>
	searchTextById: ReadonlyMap<string, string>
	topologyKey: string
}>

export type PluginGraphSelection =
	| Readonly<{ kind: 'node'; node: PluginGraphVisualNode }>
	| Readonly<{ kind: 'edge'; edge: PluginGraphVisualEdge }>

export type PluginGraphSelectionKey =
	| Readonly<{ kind: 'node'; id: string }>
	| Readonly<{ kind: 'edge'; id: string }>

export type ManualPluginGraphSelection = PluginGraphSelectionKey | null | undefined

export type RebasedPluginGraphSelection = Readonly<{
	manualSelectionKey: ManualPluginGraphSelection
	selection: PluginGraphSelection | null
}>

export type PluginGraphNodePresentation = Readonly<{
	state: 'running' | 'attention' | 'error' | 'stopped' | 'unavailable' | 'missing'
	stateLabel: string
	policyLabel: string | null
	priority: number
	hasBlockingIssue: boolean
}>

export function pluginGraphPluginNodeId(address: PluginNodeAddress): string {
	return `plugin:${pluginNodeIndexKey(address)}`
}

function pluginGraphEdgeId({ consumer, requirement, mode }: PluginGraphEdgeIdentity): string {
	return `edge:${pluginNodeIndexKey(consumer)}:${pluginDefinitionIndexKey(requirement)}:${mode}`
}

function absentProviderNodeId(address: PluginNodeAddress): string {
	return `absent-provider:${pluginNodeIndexKey(address)}`
}

function unresolvedRequirementNodeId(requirement: PluginDefinitionAddress): string {
	return `unresolved-requirement:${pluginDefinitionIndexKey(requirement)}`
}

function declarationRelations(graph: PluginDependencyGraphProjection, mode: PluginGraphModeFilter) {
	const edges: PluginGraphVisualEdge[] = []
	const byId = new Map<string, PluginGraphVisualNode>()

	for (const node of graph.snapshot.nodes) {
		const visualNode = Object.freeze({
			id: pluginGraphPluginNodeId(node.status.address),
			kind: 'plugin' as const,
			address: node.status.address,
			label: node.status.label.title || node.status.label.text,
			...(node.status.label.qualifier ? { qualifier: node.status.label.qualifier } : {}),
			reference: node.status.reference,
			effective: node.effective,
			node,
		})
		byId.set(visualNode.id, visualNode)
	}

	for (const edge of graph.snapshot.edges) {
		if (mode !== 'all' && edge.mode !== mode) continue

		const consumerId = pluginGraphPluginNodeId(edge.consumer)
		if (!byId.has(consumerId)) continue
		let providerId: string
		if (edge.resolution.state === 'unresolved') {
			providerId = unresolvedRequirementNodeId(edge.requirement)
			if (!byId.has(providerId)) {
				const reference = formatPluginDefinitionReference(edge.requirement)
				const placeholder = Object.freeze({
					id: providerId,
					kind: 'unresolved-requirement' as const,
					requirement: edge.requirement,
					label: edge.requirement.exportName,
					reference,
					effective: false as const,
				})
				byId.set(providerId, placeholder)
			}
		} else {
			providerId = pluginGraphPluginNodeId(edge.resolution.provider)
			if (!byId.has(providerId)) {
				providerId = absentProviderNodeId(edge.resolution.provider)
				if (!byId.has(providerId)) {
					const reference = formatPluginNodeReference(edge.resolution.provider)
					const placeholder = Object.freeze({
						id: providerId,
						kind: 'absent-provider' as const,
						address: edge.resolution.provider,
						label: edge.resolution.provider.definition.exportName,
						reference,
						effective: false as const,
					})
					byId.set(providerId, placeholder)
				}
			}
		}

		const visualEdge = Object.freeze({
			id: pluginGraphEdgeId(edge),
			source: providerId,
			target: consumerId,
			mode: edge.mode,
			effective: edge.effective,
			edge,
		})
		edges.push(visualEdge)
	}

	return { byId, edges }
}

export function buildPluginGraphVisualModel(
	graph: PluginDependencyGraphProjection,
	view: PluginGraphView,
	mode: PluginGraphModeFilter,
	onlyProblems = false,
): PluginGraphVisualModel {
	// Count hidden problems in the same declarations, before indexing the visible graph.
	const { byId, edges: declared } = declarationRelations(graph, mode)
	const problems = new Set<string>()
	let hiddenDeclarationProblemCount = 0
	for (const [id, node] of byId) {
		const hidden = view === 'effective' && !node.effective
		const status =
			node.kind === 'plugin' ? describePluginStatus(node.node.status).status : 'missing'
		if (status !== 'running' && status !== 'stopped') {
			if (hidden) hiddenDeclarationProblemCount++
			else problems.add(id)
		}
		if (hidden) byId.delete(id)
	}

	let edges =
		view === 'effective'
			? declared.filter((edge) => edge.effective && byId.has(edge.source) && byId.has(edge.target))
			: declared
	if (onlyProblems) {
		// Test against the original set so neighbours never expand transitively.
		const keep = new Set(problems)
		for (const { source, target } of edges) {
			if (problems.has(source)) keep.add(target)
			if (problems.has(target)) keep.add(source)
		}
		for (const id of byId.keys()) if (!keep.has(id)) byId.delete(id)
		edges = edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target))
	}

	const nodes = [...byId.values()]
	const edgeById = new Map(edges.map((edge) => [edge.id, edge] as const))
	const incomingById = buildEdgeIndex(edges, (edge) => edge.target)
	const outgoingById = buildEdgeIndex(edges, (edge) => edge.source)
	const connectedNodes: PluginGraphVisualNode[] = []
	const isolatedNodes: PluginGraphVisualNode[] = []
	for (const node of nodes) {
		if (incomingById.has(node.id) || outgoingById.has(node.id)) connectedNodes.push(node)
		else isolatedNodes.push(node)
	}
	const components = buildConnectedComponents(connectedNodes, edges, incomingById, outgoingById)
	const searchTextById = new Map(
		nodes.map(
			(node) =>
				[
					node.id,
					normalizeSearchText(`${node.label}\n${node.qualifier ?? ''}\n${node.reference}`),
				] as const,
		),
	)
	const topologyKey = buildTopologyKey(view, mode, connectedNodes, edges)
	return Object.freeze({
		view,
		mode,
		problemCount: problems.size,
		hiddenDeclarationProblemCount,
		nodes: Object.freeze(nodes),
		edges: Object.freeze(edges),
		connectedNodes: Object.freeze(connectedNodes),
		isolatedNodes: Object.freeze(isolatedNodes),
		components,
		byId,
		edgeById,
		incomingById,
		outgoingById,
		searchTextById,
		topologyKey,
	})
}

/**
 * Projects the five independent runtime control facts into one primary visual state plus one
 * secondary activation-policy label. In particular, autoStart-off is never treated as disabled.
 */
export function describePluginGraphNode(
	visual: PluginGraphVisualNode,
	locale: Locale = baseLocale,
): PluginGraphNodePresentation {
	if (visual.kind === 'absent-provider') {
		return Object.freeze({
			state: 'missing',
			stateLabel: m['graph.providerMissing']({}, { locale }),
			policyLabel: null,
			priority: 0,
			hasBlockingIssue: true,
		})
	}
	if (visual.kind === 'unresolved-requirement') {
		return Object.freeze({
			state: 'missing',
			stateLabel: m['graph.unresolved']({}, { locale }),
			policyLabel: null,
			priority: 0,
			hasBlockingIssue: true,
		})
	}

	const status = visual.node.status
	const presentation = describePluginStatus(status, locale)
	const state = presentation.status === 'pending' ? 'attention' : presentation.status
	const policyLabel =
		state === 'stopped' || state === 'unavailable'
			? status.autoStart
				? m['plugin.summaryAutoStartOn']({}, { locale })
				: m['graph.onDemand']({}, { locale })
			: status.activationReason === 'dependency'
				? m['graph.byDependency']({}, { locale })
				: status.activationReason === 'session'
					? m['graph.sessionStart']({}, { locale })
					: status.activationReason === 'auto-start' || status.autoStart
						? m['plugin.autoStart']({}, { locale })
						: m['graph.onDemand']({}, { locale })
	return Object.freeze({
		state,
		stateLabel: presentation.label,
		policyLabel,
		priority: presentation.blocking ? 0 : state === 'running' ? 3 : 2,
		hasBlockingIssue: presentation.blocking,
	})
}

export type PluginGraphFocusTarget =
	| Readonly<{ kind: 'node'; effective: boolean }>
	| Readonly<{ kind: 'edge'; effective: boolean; mode: PluginDependencyGraphEdge['mode'] }>

/** Locate a deep-link target directly in the snapshot without indexing the full declaration graph. */
export function findPluginGraphFocusTarget(
	graph: PluginDependencyGraphProjection,
	focus: PluginGraphFocus | null,
): PluginGraphFocusTarget | null {
	if (!focus) return null
	if (focus.kind === 'node') {
		const node = graph.snapshot.nodes.find((candidate) =>
			pluginNodeAddressEqual(candidate.status.address, focus.address),
		)
		return node ? Object.freeze({ kind: 'node', effective: node.effective }) : null
	}
	const consumerKey = pluginNodeIndexKey(focus.consumer)
	if (
		!graph.snapshot.nodes.some((node) => pluginNodeIndexKey(node.status.address) === consumerKey)
	) {
		return null
	}
	const requirementKey = pluginDefinitionIndexKey(focus.requirement)
	const edge = graph.snapshot.edges.find(
		(candidate) =>
			candidate.mode === focus.mode &&
			pluginNodeIndexKey(candidate.consumer) === consumerKey &&
			pluginDefinitionIndexKey(candidate.requirement) === requirementKey,
	)
	return edge ? Object.freeze({ kind: 'edge', effective: edge.effective, mode: edge.mode }) : null
}

export function resolvePluginGraphFocus(
	model: PluginGraphVisualModel,
	focus: PluginGraphFocus | null,
): PluginGraphSelection | null {
	if (!focus) return null
	if (focus.kind === 'node') {
		const node = model.byId.get(pluginGraphPluginNodeId(focus.address))
		return node ? Object.freeze({ kind: 'node', node }) : null
	}
	const edge = model.edgeById.get(pluginGraphEdgeId(focus))
	return edge ? Object.freeze({ kind: 'edge', edge }) : null
}

export function pluginGraphSelectionKey(
	selection: PluginGraphSelection | null,
): PluginGraphSelectionKey | null {
	if (!selection) return null
	return selection.kind === 'node'
		? Object.freeze({ kind: 'node', id: selection.node.id })
		: Object.freeze({ kind: 'edge', id: selection.edge.id })
}

export function rebasePluginGraphSelection(
	model: PluginGraphVisualModel,
	manualSelectionKey: ManualPluginGraphSelection,
	routeSelection: PluginGraphSelection | null,
): RebasedPluginGraphSelection {
	if (manualSelectionKey === undefined) {
		return Object.freeze({ manualSelectionKey, selection: routeSelection })
	}
	if (manualSelectionKey === null) {
		return Object.freeze({ manualSelectionKey, selection: null })
	}

	const selection = resolvePluginGraphSelectionKey(model, manualSelectionKey)
	return Object.freeze({
		manualSelectionKey: selection ? manualSelectionKey : null,
		selection,
	})
}

export function searchPluginGraphNodes(
	model: PluginGraphVisualModel,
	query: string,
): readonly PluginGraphVisualNode[] {
	const normalized = normalizeSearchText(query)
	if (!normalized) return model.nodes
	return Object.freeze(
		model.nodes.filter((node) => model.searchTextById.get(node.id)?.includes(normalized)),
	)
}

function buildTopologyKey(
	view: PluginGraphView,
	mode: PluginGraphModeFilter,
	nodes: readonly PluginGraphVisualNode[],
	edges: readonly PluginGraphVisualEdge[],
): string {
	return [
		view,
		mode,
		...nodes.map((node) => `n:${node.id}`),
		...edges.map(
			(edge) => `e:${edge.id}:${edge.source}:${edge.target}:${edge.edge.resolution.state}`,
		),
	].join('|')
}

function buildEdgeIndex(
	edges: readonly PluginGraphVisualEdge[],
	keyOf: (edge: PluginGraphVisualEdge) => string,
): ReadonlyMap<string, readonly PluginGraphVisualEdge[]> {
	const index = new Map<string, PluginGraphVisualEdge[]>()
	for (const edge of edges) {
		const key = keyOf(edge)
		const current = index.get(key)
		if (current) current.push(edge)
		else index.set(key, [edge])
	}
	for (const group of index.values()) Object.freeze(group)
	return index
}

function buildConnectedComponents(
	nodes: readonly PluginGraphVisualNode[],
	edges: readonly PluginGraphVisualEdge[],
	incoming: PluginGraphVisualModel['incomingById'],
	outgoing: PluginGraphVisualModel['outgoingById'],
): readonly PluginGraphComponent[] {
	type Component = { id: string; nodes: PluginGraphVisualNode[]; edges: PluginGraphVisualEdge[] }
	const components: Component[] = []
	const membership = new Map<string, Component>()
	// Discover each component once, then append members in snapshot order for stable layouts.
	for (const node of nodes) {
		let group = membership.get(node.id)
		if (!group) {
			group = { id: `component:${node.id}`, nodes: [], edges: [] }
			components.push(group)
			const pending = new Set([node.id])
			for (const id of pending) {
				membership.set(id, group)
				for (const edge of incoming.get(id) ?? []) pending.add(edge.source)
				for (const edge of outgoing.get(id) ?? []) pending.add(edge.target)
			}
		}
		group.nodes.push(node)
	}
	for (const edge of edges) membership.get(edge.source)!.edges.push(edge)
	for (const group of components) {
		Object.freeze(group.nodes)
		Object.freeze(group.edges)
		Object.freeze(group)
	}
	return Object.freeze(components)
}

function normalizeSearchText(value: string): string {
	return value.trim().toLocaleLowerCase()
}

function resolvePluginGraphSelectionKey(
	model: PluginGraphVisualModel,
	selection: PluginGraphSelectionKey,
): PluginGraphSelection | null {
	if (selection.kind === 'node') {
		const node = model.byId.get(selection.id)
		return node ? Object.freeze({ kind: 'node', node }) : null
	}
	const edge = model.edgeById.get(selection.id)
	return edge ? Object.freeze({ kind: 'edge', edge }) : null
}
