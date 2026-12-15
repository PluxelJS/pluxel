import {
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { pluginCatalogEntry, type PluginCatalogEntry, type PluginCatalogSnapshot } from './catalog'
import type { HostGraphPolicySnapshot } from './policy'

export type HostGraphPolicyIndex = Readonly<{
	autoStartKeys: ReadonlySet<string>
	forkIdsByDefinition: ReadonlyMap<string, readonly string[]>
	forkNodeKeys: ReadonlySet<string>
}>

const readIndexes = new WeakMap<HostGraphPolicySnapshot, HostGraphPolicyIndex>()

/** Builds immutable-state lookup indexes once per published snapshot identity. */
export function indexHostGraphPolicy(state: HostGraphPolicySnapshot): HostGraphPolicyIndex {
	const cached = readIndexes.get(state)
	if (cached) return cached
	const forkIdsByDefinition = new Map<string, string[]>()
	for (const node of state.forks) {
		if (node.variant !== 'fork') continue
		const key = pluginDefinitionIndexKey(node.definition)
		const ids = forkIdsByDefinition.get(key) ?? []
		ids.push(node.forkId)
		forkIdsByDefinition.set(key, ids)
	}
	const index: HostGraphPolicyIndex = Object.freeze({
		autoStartKeys: new Set(state.autoStart.map(pluginNodeIndexKey)),
		forkIdsByDefinition,
		forkNodeKeys: new Set(state.forks.map(pluginNodeIndexKey)),
	})
	readIndexes.set(state, index)
	return index
}

export function availablePluginCatalogEntry(
	catalog: PluginCatalogSnapshot,
	state: HostGraphPolicySnapshot,
	node: PluginNodeAddress,
): PluginCatalogEntry | undefined {
	const entry = pluginCatalogEntry(catalog, node.definition)
	if (!entry || node.variant === 'default') return entry
	return entry.candidate.declaration.forkable &&
		indexHostGraphPolicy(state).forkNodeKeys.has(pluginNodeIndexKey(node))
		? entry
		: undefined
}

export function isPluginAutoStartEnabled(
	state: HostGraphPolicySnapshot,
	node: PluginNodeAddress,
): boolean {
	return indexHostGraphPolicy(state).autoStartKeys.has(pluginNodeIndexKey(node))
}

export function listForkIds(
	state: HostGraphPolicySnapshot,
	definition: PluginDefinitionAddress,
): readonly string[] {
	return (
		indexHostGraphPolicy(state).forkIdsByDefinition.get(pluginDefinitionIndexKey(definition)) ?? []
	)
}
