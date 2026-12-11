import type { PluginNodeAddress } from '@pluxel/core'
import type { ConcretePluginDefinitionCandidate } from '@pluxel/core/internal'
import {
	listForkIds,
	pluginCatalogEntry,
	type HostPluginGraphCommittedView,
} from '@pluxel/host/internal'

export class PluginNodeUnavailableError extends Error {
	override readonly name = 'PluginNodeUnavailableError'
	readonly code = 'node_unavailable'

	constructor() {
		super('Plugin node is unavailable in the committed runtime graph policy')
	}
}

export function requireAvailablePluginNode(
	view: HostPluginGraphCommittedView,
	address: PluginNodeAddress,
): ConcretePluginDefinitionCandidate {
	const entry = pluginCatalogEntry(view.catalog, address.definition)
	if (!entry) throw new PluginNodeUnavailableError()
	if (
		address.variant === 'fork' &&
		(!entry.candidate.declaration.forkable ||
			!listForkIds(view.graphPolicy.snapshot, address.definition).includes(address.forkId))
	) {
		throw new PluginNodeUnavailableError()
	}
	return entry.candidate
}
