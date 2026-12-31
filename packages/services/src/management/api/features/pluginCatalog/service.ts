import { resolveContextService } from '@pluxel/core/internal'

import { CatalogLayout } from '../../../token'
import { pluginDefinitionIndexKey, type Context } from '@pluxel/core'
import {
	hostPluginCatalogEntriesFromView,
	type HostPluginCatalogEntry,
	type PluginCatalogSnapshot as HostPluginCatalogSnapshot,
	type HostOperationOptions,
	requirePluginHostCoordinator,
	requireHostPolicyStore,
} from '@pluxel/host/internal'
import type {
	PluginCatalogLayoutInput,
	PluginCatalogSection,
	PluginCatalogSnapshot,
} from '../../../web/protocol'
import type { PluginCatalogLayoutEntry } from '../../../services/management/catalog-groups'
import { projectCommittedPluginCatalog } from '../../usecases/plugins'

export async function readPluginCatalog(
	ctx: Context,
	options?: HostOperationOptions,
): Promise<PluginCatalogSnapshot> {
	const layout = requirePluginCatalogLayout(ctx)
	const pinned = await requirePluginHostCoordinator(ctx).readCommitted((view) => {
		const projection = projectCommittedPluginCatalog(ctx, view)
		const policy = requireHostPolicyStore(ctx).configurationSnapshot()
		return {
			projection,
			entries: layoutEntries(view.catalog, projection.plugins),
			policy: Object.freeze({
				readonly: policy.readonly,
				managedRevision: policy.managedRevision,
				mode: Object.freeze({
					autoStart: policy.mode.autoStart,
					forks: policy.mode.forks,
					providerDefaults: policy.mode.providerDefaults,
					dependencyOverrides: policy.mode.dependencyOverrides,
				}),
				providerDefaultsSource: policy.sources.providerDefaults,
				providerDefaultsShadowed: policy.shadowedFields.includes('providerDefaults'),
				nodeModes: policy.nodeModes,
				selections: policy.selections,
			}),
		}
	}, options)
	const sections = await layout.listSections(pinned.entries, options)
	return Object.freeze({ ...pinned.projection, policy: pinned.policy, sections })
}

export async function writePluginCatalogLayout(
	ctx: Context,
	input: PluginCatalogLayoutInput,
	options?: HostOperationOptions,
): Promise<readonly PluginCatalogSection[]> {
	const layout = requirePluginCatalogLayout(ctx)
	const entries = await requirePluginHostCoordinator(ctx).readCommitted(
		(view) => layoutEntries(view.catalog, hostPluginCatalogEntriesFromView(view)),
		options,
	)
	return layout.updateSections(input.sections, entries, options)
}

function requirePluginCatalogLayout(ctx: Context) {
	const service = resolveContextService(ctx.root, CatalogLayout)
	if (!service) {
		throw new Error('[pluxel/runtime] Plugin catalog layout requires the management plane')
	}
	return service
}

function layoutEntries(
	catalog: HostPluginCatalogSnapshot,
	entries: readonly HostPluginCatalogEntry[],
): PluginCatalogLayoutEntry[] {
	return entries.map(({ address, displayName, category }) => {
		const declaration = catalog.declarations.get(pluginDefinitionIndexKey(address.definition))
		const resolvedCategory = category ?? declaration?.category
		return {
			address,
			displayName,
			...(resolvedCategory === undefined ? {} : { category: resolvedCategory }),
			requires: declaration?.requires ?? [],
			...(declaration?.provides === undefined ? {} : { provides: declaration.provides }),
		}
	})
}
