import { pluginNodeIndexKey, type Context, type PluginNodeAddress } from '@pluxel/core'
import {
	requirePluginHostCoordinator,
	readHostPluginLifecycleIssues,
	type HostOperationOptions,
	type HostPluginGraphCommittedView,
} from '@pluxel/host/internal'
import { readManagementHostOptions } from '../../host-options'
import type { PluginStatusSnapshot } from '../../web/protocol'
import {
	projectPluginCatalogFromView,
	projectPluginStatusFromView,
	type PluginCatalogProjection,
} from '../features/plugins/catalog-projection'

export async function pluginStatus(
	ctx: Context,
	address: PluginNodeAddress,
	options?: HostOperationOptions,
): Promise<PluginStatusSnapshot | null> {
	const projected = await requirePluginHostCoordinator(ctx).readCommitted(
		(view) => pluginStatusFromView(ctx, view, address),
		options,
	)
	return projected
}

export function pluginStatusFromView(
	ctx: Context,
	view: HostPluginGraphCommittedView,
	address: PluginNodeAddress,
): PluginStatusSnapshot | null {
	const projected = projectPluginStatusFromView(ctx.root, committedStatusView(ctx, view), address)
	return projected ? portablePluginStatus(projected) : null
}

export type PluginStatusOverview = Readonly<{
	plugins: readonly PluginStatusSnapshot[]
	summary: Readonly<{ total: number; running: number; stopped: number; autoStart: number }>
}>

export async function pluginStatusOverview(
	ctx: Context,
	options?: HostOperationOptions,
): Promise<PluginStatusOverview> {
	const overview = await requirePluginHostCoordinator(ctx).readCommitted(
		(view) => projectCommittedPluginCatalog(ctx, view),
		options,
	)
	return {
		plugins: overview.entries.map(portablePluginStatus),
		summary: overview.summary,
	}
}

export function portablePluginStatus(
	entry: import('../features/plugins/catalog-projection').PluginCatalogProjectionEntry,
): PluginStatusSnapshot {
	const { nodeKey: _nodeKey, issues, ...snapshot } = entry
	return {
		...snapshot,
		issues: [...issues],
	}
}

export function projectCommittedPluginCatalog(
	ctx: Context,
	view: HostPluginGraphCommittedView,
): PluginCatalogProjection {
	return projectPluginCatalogFromView(ctx.root, committedStatusView(ctx, view))
}

function committedStatusView(ctx: Context, view: HostPluginGraphCommittedView) {
	return {
		catalog: view.catalog,
		declaredNodes: view.declaredNodes,
		applied: view.applied,
		state: view.graphPolicy.snapshot,
		reconciliation: view.reconciliation,
		lifecycleIssues: readHostPluginLifecycleIssues(ctx),
		sessionIntents: view.sessionIntents,
		desiredControl: view.desiredControl,
		coreNodes: view.coreAdjacency.nodes,
		runningNodeKeys: new Set(view.runningNodes.map(pluginNodeIndexKey)),
		recentUpdate: readManagementHostOptions(ctx)?.recentUpdate,
	}
}
