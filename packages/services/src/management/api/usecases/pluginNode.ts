import type { PluginNodeAddress } from '@pluxel/core'
import type { ConcretePluginDefinitionCandidate } from '@pluxel/core/internal'
import {
	availablePluginCatalogEntry,
	type HostPluginGraphCommittedState,
} from '@pluxel/host/internal'

export class PluginNodeUnavailableError extends Error {
	override readonly name = 'PluginNodeUnavailableError'
	readonly code = 'node_unavailable'

	constructor() {
		super('Plugin node is unavailable in the committed runtime graph policy')
	}
}

export function requireAvailablePluginNode(
	view: HostPluginGraphCommittedState,
	address: PluginNodeAddress,
): ConcretePluginDefinitionCandidate {
	const entry = availablePluginCatalogEntry(view.catalog, view.graphPolicy.snapshot, address)
	if (!entry) throw new PluginNodeUnavailableError()
	return entry.candidate
}
