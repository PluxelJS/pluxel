import type { PluginDefinitionAddress, PluginNodeAddress } from '@pluxel/core'
import type {
	PluginDependencyGraphEdge,
	PluginDependencyGraphSnapshot,
	PluginStatusSnapshot,
} from '@pluxel/services/management/client'
import { describe, expect, it } from 'vitest'
import { buildPluginDependencyGraphProjection } from '../../../src/app/plugins/pluginDependencyGraphModel'
import {
	buildPluginGraphVisualModel,
	describePluginGraphNode,
	findPluginGraphFocusTarget,
	pluginGraphSelectionKey,
	pluginGraphPluginNodeId,
	rebasePluginGraphSelection,
	resolvePluginGraphFocus,
} from '../../../src/app/plugin-graph/pluginGraphModel'
import {
	buildPluginGraphEdgeHref,
	parsePluginGraphFocus,
} from '../../../src/app/plugin-graph/pluginGraphRoute'
import {
	clearPluginGraphLayoutCacheForTests,
	layoutPluginGraph,
} from '../../../src/app/plugin-graph/pluginGraphLayout'

const provider = node('ProviderPlugin')
const consumer = node('ConsumerPlugin')
const isolated = node('IsolatedPlugin')
const inactiveA = node('InactiveA')
const inactiveB = node('InactiveB')
const absentOptional = node('AbsentOptional')
const unresolved = definition('UnresolvedRequirement')

describe('plugin graph visual model', () => {
	it('projects provider-to-consumer effective edges and retains isolated effective nodes', () => {
		const model = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(snapshot()),
			'effective',
			'all',
		)

		expect(model.nodes.map((item) => item.id)).toContain(pluginGraphPluginNodeId(isolated))
		expect(model.isolatedNodes.map((item) => item.id)).toEqual([pluginGraphPluginNodeId(isolated)])
		expect(model.connectedNodes.map((item) => item.id)).toEqual(
			expect.arrayContaining([
				pluginGraphPluginNodeId(provider),
				pluginGraphPluginNodeId(consumer),
			]),
		)
		expect(model.components).toHaveLength(1)
		expect(model.nodes.every((item) => item.kind === 'plugin' && item.effective)).toBe(true)
		expect(model.edges).toHaveLength(1)
		expect(model.edges[0]).toMatchObject({
			source: pluginGraphPluginNodeId(provider),
			target: pluginGraphPluginNodeId(consumer),
			mode: 'required',
			effective: true,
		})
		expect(model.incomingById.get(pluginGraphPluginNodeId(consumer))).toEqual(model.edges)
		expect(model.outgoingById.get(pluginGraphPluginNodeId(provider))).toEqual(model.edges)
	})

	it('adds namespaced hollow placeholders only to declaration relations', () => {
		const model = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(snapshot()),
			'declaration',
			'all',
		)

		expect(model.nodes.filter((item) => item.kind === 'plugin')).toHaveLength(5)
		expect(model.nodes.filter((item) => item.kind === 'absent-provider')).toHaveLength(1)
		expect(model.nodes.filter((item) => item.kind === 'unresolved-requirement')).toHaveLength(1)
		expect(model.nodes.map((item) => item.id)).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^plugin:/),
				expect.stringMatching(/^absent-provider:/),
				expect.stringMatching(/^unresolved-requirement:/),
			]),
		)
		expect(model.edges).toHaveLength(5)
		expect(
			model.components.map(({ nodes, edges }) => ({
				nodes: nodes.map((member) => member.label),
				edges: edges.map((edge) => model.edges.indexOf(edge)),
			})),
		).toEqual([
			{
				nodes: ['ConsumerPlugin', 'ProviderPlugin', 'AbsentOptional', 'UnresolvedRequirement'],
				edges: [0, 1, 2],
			},
			{ nodes: ['InactiveA', 'InactiveB'], edges: [3, 4] },
		])
	})

	it('filters edge modes without dropping status nodes', () => {
		const graph = buildPluginDependencyGraphProjection(snapshot())
		const required = buildPluginGraphVisualModel(graph, 'declaration', 'required')
		const optional = buildPluginGraphVisualModel(graph, 'declaration', 'optional')

		expect(required.nodes.filter((item) => item.kind === 'plugin')).toHaveLength(5)
		expect(optional.nodes.filter((item) => item.kind === 'plugin')).toHaveLength(5)
		expect(required.edges.every((item) => item.mode === 'required')).toBe(true)
		expect(optional.edges.every((item) => item.mode === 'optional')).toBe(true)
	})

	it('counts distinct hidden problems in the selected mode even when the filtered view is empty', () => {
		const source = snapshot()
		const graph = buildPluginDependencyGraphProjection({
			...source,
			edges: [...source.edges, resolvedEdge(isolated, absentOptional, 'optional', false)],
		})
		const effective = buildPluginGraphVisualModel(graph, 'effective', 'all', true)
		expect(effective.nodes).toHaveLength(0)
		expect(effective.hiddenDeclarationProblemCount).toBe(2)
		expect(
			buildPluginGraphVisualModel(graph, 'effective', 'optional').hiddenDeclarationProblemCount,
		).toBe(1)
		const declaration = buildPluginGraphVisualModel(graph, 'declaration', 'optional', true)
		expect(declaration.problemCount).toBe(1)
		expect(declaration.hiddenDeclarationProblemCount).toBe(0)
		expect(declaration.nodes.map((item) => item.label)).toEqual([
			'ConsumerPlugin',
			isolated.definition.exportName,
			'AbsentOptional',
		])
	})

	it('keeps links and layout distinct for a required fork and its optional default', () => {
		const fork = { definition: provider.definition, variant: 'fork', forkId: 'east' } as const
		const graph = buildPluginDependencyGraphProjection({
			nodes: [consumer, provider, fork].map((address) => ({
				status: status(address),
				effective: true,
			})),
			edges: [
				{
					consumer,
					requirement: provider.definition,
					mode: 'required',
					effective: true,
					resolution: { state: 'resolved', provider: fork, via: 'dependency-override' },
				},
				resolvedEdge(consumer, provider, 'optional', true),
			],
		})
		const model = buildPluginGraphVisualModel(graph, 'effective', 'all')
		expect(model.edgeById.size).toBe(2)
		expect(layoutPluginGraph(model).edges.size).toBe(2)
		for (const edge of model.edges) {
			const focus = parsePluginGraphFocus(buildPluginGraphEdgeHref(edge.edge))
			expect(resolvePluginGraphFocus(model, focus)).toEqual({ kind: 'edge', edge })
			const filtered = buildPluginGraphVisualModel(graph, 'effective', edge.mode)
			expect(resolvePluginGraphFocus(filtered, focus)).toEqual({ kind: 'edge', edge })
			const other = edge.mode === 'required' ? 'optional' : 'required'
			expect(
				resolvePluginGraphFocus(buildPluginGraphVisualModel(graph, 'effective', other), focus),
			).toBeNull()
			expect(findPluginGraphFocusTarget(graph, focus)).toEqual({
				kind: 'edge',
				effective: edge.effective,
				mode: edge.mode,
			})
		}
		expect(findPluginGraphFocusTarget(graph, { kind: 'node', address: fork })).toEqual({
			kind: 'node',
			effective: true,
		})
		expect(findPluginGraphFocusTarget(graph, { kind: 'node', address: isolated })).toBeNull()
	})

	it('keeps auto-start policy independent from observed lifecycle state', () => {
		const model = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(snapshot({ providerAutoStart: false })),
			'effective',
			'all',
		)
		const visual = model.byId.get(pluginGraphPluginNodeId(provider))
		expect(visual?.kind).toBe('plugin')
		if (!visual || visual.kind !== 'plugin') throw new Error('expected provider node')

		expect(describePluginGraphNode(visual)).toMatchObject({
			state: 'running',
			stateLabel: '运行中',
			policyLabel: '本次会话启动',
			hasBlockingIssue: false,
		})
	})

	it('distinguishes blocking lifecycle failures from non-blocking assembly notices on running nodes', () => {
		const failedNode: PluginStatusSnapshot = {
			...status(consumer, false, true),
			issues: [{ id: 'start', code: 'start_failed', message: 'boom' }],
		}
		const healthyWithNotice: PluginStatusSnapshot = {
			...status(provider, true, true),
			issues: [{ id: 'dts', code: 'control_analysis_failed', message: 'dts failed' }],
		}
		const graph = buildPluginDependencyGraphProjection({
			nodes: [
				{ status: healthyWithNotice, effective: true },
				{ status: failedNode, effective: true },
			],
			edges: [resolvedEdge(consumer, provider, 'required', true)],
		})
		const model = buildPluginGraphVisualModel(graph, 'effective', 'all')
		const failedVisual = model.byId.get(pluginGraphPluginNodeId(consumer))!
		const healthyVisual = model.byId.get(pluginGraphPluginNodeId(provider))!
		expect(describePluginGraphNode(failedVisual, 'en')).toMatchObject({
			state: 'error',
			hasBlockingIssue: true,
		})
		expect(describePluginGraphNode(healthyVisual, 'en')).toMatchObject({
			state: 'running',
			hasBlockingIssue: false,
		})
	})

	it('lays out a latent declaration cycle deterministically and reuses pure-status layout', () => {
		clearPluginGraphLayoutCacheForTests()
		const firstModel = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(snapshot()),
			'declaration',
			'all',
		)
		const firstLayout = layoutPluginGraph(firstModel)
		const statusOnlyRefresh = snapshot({ providerRunning: false })
		const secondModel = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(statusOnlyRefresh),
			'declaration',
			'all',
		)
		const secondLayout = layoutPluginGraph(secondModel)
		const withAnotherIsolate = snapshot()
		const thirdModel = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(
				Object.freeze({
					...withAnotherIsolate,
					nodes: Object.freeze([
						...withAnotherIsolate.nodes,
						Object.freeze({ status: status(node('AnotherIsolate')), effective: true }),
					]),
				}),
			),
			'declaration',
			'all',
		)
		const thirdLayout = layoutPluginGraph(thirdModel)
		clearPluginGraphLayoutCacheForTests()
		const recomputedLayout = layoutPluginGraph(firstModel)

		expect(secondModel.topologyKey).toBe(firstModel.topologyKey)
		expect(secondLayout).toBe(firstLayout)
		expect(thirdModel.topologyKey).toBe(firstModel.topologyKey)
		expect(thirdLayout).toBe(firstLayout)
		expect(recomputedLayout).not.toBe(firstLayout)
		expect([...recomputedLayout.positions]).toEqual([...firstLayout.positions])
		expect(firstLayout.positions.has(pluginGraphPluginNodeId(isolated))).toBe(false)
		expect(firstLayout.components).toHaveLength(firstModel.components.length)
		expect(new Set(firstLayout.components.map((component) => component.x)).size).toBe(2)
		expect(new Set(firstLayout.components.map((component) => component.y)).size).toBe(1)
		expect(firstLayout.edges.size).toBe(firstModel.edges.length)
		expect(
			[...firstLayout.positions.values()].every(
				(position) => Number.isFinite(position.x) && Number.isFinite(position.y),
			),
		).toBe(true)
	})

	it('rebases manual selection by stable ID after refresh and clears missing selections', () => {
		const firstModel = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(snapshot()),
			'declaration',
			'all',
		)
		const providerId = pluginGraphPluginNodeId(provider)
		const firstProvider = firstModel.byId.get(providerId)
		expect(firstProvider?.kind).toBe('plugin')
		if (!firstProvider) throw new Error('expected provider node')
		const selectionKey = pluginGraphSelectionKey({ kind: 'node', node: firstProvider })

		const refreshedModel = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(snapshot({ providerRunning: false })),
			'declaration',
			'all',
		)
		const refreshed = rebasePluginGraphSelection(refreshedModel, selectionKey, null)
		expect(refreshed.manualSelectionKey).toBe(selectionKey)
		expect(refreshed.selection?.kind).toBe('node')
		if (refreshed.selection?.kind !== 'node' || refreshed.selection.node.kind !== 'plugin') {
			throw new Error('expected refreshed provider selection')
		}
		expect(refreshed.selection.node).not.toBe(firstProvider)
		expect(refreshed.selection.node.node.status.lifecycleState).toBe('stopped')

		const filteredModel = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(snapshot()),
			'effective',
			'all',
		)
		const inactive = firstModel.byId.get(pluginGraphPluginNodeId(inactiveA))
		expect(inactive).toBeDefined()
		if (!inactive) throw new Error('expected inactive node')
		const missing = rebasePluginGraphSelection(
			filteredModel,
			pluginGraphSelectionKey({ kind: 'node', node: inactive }),
			null,
		)
		expect(missing).toEqual({ manualSelectionKey: null, selection: null })
	})

	it('keeps explicit close closed while undefined manual selection follows route focus', () => {
		const model = buildPluginGraphVisualModel(
			buildPluginDependencyGraphProjection(snapshot()),
			'effective',
			'all',
		)
		const routeNode = model.byId.get(pluginGraphPluginNodeId(provider))
		expect(routeNode).toBeDefined()
		if (!routeNode) throw new Error('expected route node')
		const routeSelection = Object.freeze({ kind: 'node' as const, node: routeNode })

		expect(rebasePluginGraphSelection(model, undefined, routeSelection)).toEqual({
			manualSelectionKey: undefined,
			selection: routeSelection,
		})
		expect(rebasePluginGraphSelection(model, null, routeSelection)).toEqual({
			manualSelectionKey: null,
			selection: null,
		})
	})
})

function snapshot(
	options: { providerRunning?: boolean; providerAutoStart?: boolean } = {},
): PluginDependencyGraphSnapshot {
	const edges: PluginDependencyGraphEdge[] = [
		resolvedEdge(consumer, provider, 'required', true),
		resolvedEdge(consumer, absentOptional, 'optional', false),
		{
			consumer,
			requirement: unresolved,
			mode: 'required',
			resolution: { state: 'unresolved' },
			effective: false,
		},
		resolvedEdge(inactiveA, inactiveB, 'required', false),
		resolvedEdge(inactiveB, inactiveA, 'required', false),
	]
	return Object.freeze({
		nodes: Object.freeze([
			Object.freeze({ status: status(consumer), effective: true }),
			Object.freeze({ status: status(inactiveA, false, false), effective: false }),
			Object.freeze({ status: status(inactiveB, false, false), effective: false }),
			Object.freeze({ status: status(isolated), effective: true }),
			Object.freeze({
				status: status(
					provider,
					options.providerRunning ?? true,
					options.providerAutoStart ?? true,
				),
				effective: true,
			}),
		]),
		edges: Object.freeze(edges),
	})
}

function resolvedEdge<M extends PluginDependencyGraphEdge['mode']>(
	consumerAddress: PluginNodeAddress,
	providerAddress: PluginNodeAddress,
	mode: M,
	effective: boolean,
) {
	return {
		consumer: consumerAddress,
		requirement: providerAddress.definition,
		mode,
		resolution: { state: 'resolved', provider: providerAddress, via: 'direct' } as const,
		effective,
	}
}

function definition(exportName: string): PluginDefinitionAddress {
	return {
		entry: { kind: 'package-root', packageName: '@fixture/plugin-graph' },
		exportName,
	}
}

function node(exportName: string): PluginNodeAddress {
	return { definition: definition(exportName), variant: 'default' }
}

function status(
	address: PluginNodeAddress,
	running = true,
	autoStart = true,
): PluginStatusSnapshot {
	const name = address.definition.exportName
	return {
		address,
		reference: `package:@fixture/plugin-graph::${name}`,
		route: `v1/package/${name}/@fixture/plugin-graph`,
		displayName: name,
		label: { title: name, text: name },
		rootExportName: name,
		autoStart,
		sessionIntent: running && !autoStart ? 'run' : 'inherit',
		desiredState: running || autoStart ? 'running' : 'stopped',
		activationReason: autoStart ? 'auto-start' : running ? 'session' : null,
		lifecycleState: running ? 'running' : 'stopped',
		availability: 'available',
		issues: [],
		execution: {
			kind: 'unreported',
			artifact: { kind: 'unreported' },
			update: { kind: 'unreported' },
		},
		recentUpdate: null,
	}
}
