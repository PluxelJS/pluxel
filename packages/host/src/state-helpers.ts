import {
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { pluginCatalogEntry, type PluginCatalogEntry, type PluginCatalogSnapshot } from './catalog'
import type { HostGraphPolicySnapshot } from './policy'
import { nodePolicyKey } from './policy-input'

export type HostGraphPolicyIndex = Readonly<{
	autoStartKeys: ReadonlySet<string>
	forkIdsByDefinition: ReadonlyMap<string, readonly string[]>
	forkNodeKeys: ReadonlySet<string>
	/** Explicit policy choices only. Inferred providers are recorded in the applied graph. */
	providerDefaults: ReadonlyMap<string, PluginNodeAddress>
	dependencyOverrides: ReadonlyMap<string, PluginNodeAddress>
	bindingNodes: ReadonlyMap<string, PluginNodeAddress>
}>

const readIndexes = new WeakMap<HostGraphPolicySnapshot, HostGraphPolicyIndex>()

/** Builds immutable-state lookup indexes once per published snapshot identity. */
export function indexHostGraphPolicy(state: HostGraphPolicySnapshot): HostGraphPolicyIndex {
	const cached = readIndexes.get(state)
	if (cached) return cached
	const forkNodeKeys = new Set<string>()
	const forkIdsByDefinition = new Map<string, string[]>()
	for (const node of state.forks) {
		forkNodeKeys.add(pluginNodeIndexKey(node))
		const key = pluginDefinitionIndexKey(node.definition)
		const ids = forkIdsByDefinition.get(key) ?? []
		ids.push(node.forkId)
		forkIdsByDefinition.set(key, ids)
	}
	const providerDefaults = new Map<string, PluginNodeAddress>()
	const dependencyOverrides = new Map<string, PluginNodeAddress>()
	const bindingNodes = new Map<string, PluginNodeAddress>()
	for (const { token, provider } of state.providerDefaults) {
		providerDefaults.set(pluginDefinitionIndexKey(token), provider)
		bindingNodes.set(pluginNodeIndexKey(provider), provider)
	}
	for (const binding of state.dependencyOverrides) {
		dependencyOverrides.set(nodePolicyKey(binding), binding.provider)
		bindingNodes.set(pluginNodeIndexKey(binding.consumer), binding.consumer)
		bindingNodes.set(pluginNodeIndexKey(binding.provider), binding.provider)
	}
	const index: HostGraphPolicyIndex = Object.freeze({
		autoStartKeys: new Set(state.autoStart.map(pluginNodeIndexKey)),
		forkIdsByDefinition,
		forkNodeKeys,
		providerDefaults,
		dependencyOverrides,
		bindingNodes,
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

export function listForkIds(
	state: HostGraphPolicySnapshot,
	definition: PluginDefinitionAddress,
): readonly string[] {
	return (
		indexHostGraphPolicy(state).forkIdsByDefinition.get(pluginDefinitionIndexKey(definition)) ?? []
	)
}
