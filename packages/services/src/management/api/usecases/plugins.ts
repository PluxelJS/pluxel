import {
	buildPluginNodeLabels,
	formatPluginNodeReference,
	formatPluginNodeRoute,
	parsePluginNodeAddress,
	pluginNodeIndexKey,
	type Context,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	captureHostPluginCatalogIdentity,
	committedHostPluginStatusView,
	hostPluginCatalogEntriesFromView,
	hostPluginStatusFromView,
	hostPluginStatusOverviewFromView,
	requirePluginHostCoordinator,
	type HostOperationOptions,
	type HostPluginCatalogEntry,
	type HostPluginGraphCommittedView,
	type HostPluginStatusSnapshot,
} from '@pluxel/host/internal'
import { readManagementHostOptions } from '../../host-options'
import type { PluginCatalogSnapshot, PluginStatusSnapshot } from '../../web/protocol'

type StatusView = ReturnType<typeof committedHostPluginStatusView>
type CatalogPresentation = {
	readonly matches: ReturnType<typeof captureHostPluginCatalogIdentity>
	readonly byAddress: ReadonlyMap<
		string,
		Pick<PluginStatusSnapshot, 'address' | 'reference' | 'route' | 'label'>
	>
}

const presentationByRoot = new WeakMap<Context, CatalogPresentation>()

/** One node needs the label inventory, but no status projection for its neighbours. */
export function pluginStatus(
	ctx: Context,
	address: PluginNodeAddress,
	options?: HostOperationOptions,
): Promise<PluginStatusSnapshot | null> {
	return requirePluginHostCoordinator(ctx).readCommitted((committed) => {
		const view = committedHostPluginStatusView(
			ctx,
			committed,
			readManagementHostOptions(ctx)?.recentUpdate,
		)
		const status = hostPluginStatusFromView(view, address)
		return status ? presentStatus(status, catalogPresentation(ctx.root, view)) : null
	}, options)
}

export function projectCommittedPluginCatalog(
	ctx: Context,
	committed: HostPluginGraphCommittedView,
): Pick<PluginCatalogSnapshot, 'plugins' | 'summary'> {
	const view = committedHostPluginStatusView(
		ctx,
		committed,
		readManagementHostOptions(ctx)?.recentUpdate,
	)
	const { statuses, summary } = hostPluginStatusOverviewFromView(view)
	const presentation = catalogPresentation(ctx.root, view, statuses)
	return {
		plugins: Object.freeze(statuses.map((status) => presentStatus(status, presentation))),
		summary: Object.freeze(summary),
	}
}

function presentStatus(
	status: HostPluginStatusSnapshot,
	presentation: CatalogPresentation,
): PluginStatusSnapshot {
	const fields = presentation.byAddress.get(pluginNodeIndexKey(status.address))
	if (!fields) throw new Error('[management] Plugin status is missing its catalog entry')
	return Object.freeze({ ...status, ...fields })
}

/** Only identity and labels survive a read. Core membership is pinned by the applied map. */
function catalogPresentation(
	root: Context,
	view: StatusView,
	statuses?: readonly HostPluginCatalogEntry[],
): CatalogPresentation {
	const cached = presentationByRoot.get(root)
	if (cached?.matches(view)) return cached

	const inventory = statuses ?? hostPluginCatalogEntriesFromView(view)
	const labels = buildPluginNodeLabels(
		inventory.map(({ address, displayName }) => ({ nodeAddress: address, displayName })),
	)
	const byAddress = new Map(
		inventory.map(({ address }) => {
			const nodeKey = pluginNodeIndexKey(address)
			return [
				nodeKey,
				Object.freeze({
					address: parsePluginNodeAddress(address),
					reference: formatPluginNodeReference(address),
					route: formatPluginNodeRoute(address),
					label: labels.get(nodeKey)!,
				}),
			] as const
		}),
	)
	const projection = Object.freeze({
		matches: captureHostPluginCatalogIdentity(view),
		byAddress,
	})
	presentationByRoot.set(root, projection)
	return projection
}
