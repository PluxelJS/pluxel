import {
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	freezeTrustedHostGraphPolicy,
	type HostDependencyOverride,
	type HostProviderDefault,
	type HostGraphPolicySnapshot,
} from './policy'

export type HostGraphPolicyPatchOperation =
	| Readonly<{ type: 'set-auto-start'; node: PluginNodeAddress; autoStart: boolean }>
	| Readonly<{
			type: 'ensure-fork'
			node: PluginForkNodeAddress
	  }>
	| Readonly<{
			type: 'remove-fork'
			node: PluginForkNodeAddress
	  }>
	| Readonly<{
			type: 'set-provider-default'
			token: PluginDefinitionAddress
			provider: PluginNodeAddress | null
	  }>
	| Readonly<{
			type: 'set-dependency-override'
			consumer: PluginNodeAddress
			requirement: PluginDefinitionAddress
			provider: PluginNodeAddress | null
	  }>
	| Readonly<{ type: 'remove-node-policy'; node: PluginNodeAddress }>

export type HostGraphPolicyPatch = Readonly<{
	operations: readonly HostGraphPolicyPatchOperation[]
}>

export const EMPTY_HOST_GRAPH_POLICY_PATCH: HostGraphPolicyPatch = Object.freeze({
	operations: Object.freeze([]),
})

export function hostGraphPolicyPatch(
	...operations: readonly HostGraphPolicyPatchOperation[]
): HostGraphPolicyPatch {
	return Object.freeze({ operations: Object.freeze([...operations]) })
}

export function appendHostGraphPolicyPatch(
	left: HostGraphPolicyPatch | undefined,
	right: HostGraphPolicyPatch | undefined,
): HostGraphPolicyPatch | undefined {
	if (!left || left.operations.length === 0) return right
	if (!right || right.operations.length === 0) return left
	return hostGraphPolicyPatch(...left.operations, ...right.operations)
}

export function applyHostGraphPolicyPatch(
	state: HostGraphPolicySnapshot,
	patch: HostGraphPolicyPatch | undefined,
): HostGraphPolicySnapshot {
	if (!patch || patch.operations.length === 0) return state

	const autoStart = new Map(state.autoStart.map((node) => [pluginNodeIndexKey(node), node]))
	const forks = new Map(state.forks.map((node) => [pluginNodeIndexKey(node), node]))
	const providerDefaults = new Map(
		state.providerDefaults.map((entry) => [pluginDefinitionIndexKey(entry.token), entry]),
	)
	const dependencyOverrides = new Map(
		state.dependencyOverrides.map((entry) => [overrideKey(entry), entry]),
	)
	const overrideKeysByConsumer = new Map<string, Set<string>>()
	for (const entry of state.dependencyOverrides) {
		addIndex(overrideKeysByConsumer, pluginNodeIndexKey(entry.consumer), overrideKey(entry))
	}
	const deleteOverride = (key: string): void => {
		const previous = dependencyOverrides.get(key)
		if (!previous) return
		dependencyOverrides.delete(key)
		deleteIndex(overrideKeysByConsumer, pluginNodeIndexKey(previous.consumer), key)
	}

	for (const operation of patch.operations) {
		switch (operation.type) {
			case 'set-auto-start': {
				const key = pluginNodeIndexKey(operation.node)
				if (operation.autoStart) autoStart.set(key, operation.node)
				else autoStart.delete(key)
				break
			}
			case 'ensure-fork': {
				const { node } = operation
				forks.set(pluginNodeIndexKey(node), node)
				break
			}
			case 'remove-fork': {
				forks.delete(pluginNodeIndexKey(operation.node))
				break
			}
			case 'set-provider-default': {
				const key = pluginDefinitionIndexKey(operation.token)
				if (operation.provider) {
					providerDefaults.set(key, {
						token: operation.token,
						provider: operation.provider,
					})
				} else {
					providerDefaults.delete(key)
				}
				break
			}
			case 'set-dependency-override': {
				const key = overrideKey({
					consumer: operation.consumer,
					requirement: operation.requirement,
				})
				if (operation.provider) {
					const next = {
						consumer: operation.consumer,
						requirement: operation.requirement,
						provider: operation.provider,
					}
					dependencyOverrides.set(key, next)
					addIndex(overrideKeysByConsumer, pluginNodeIndexKey(operation.consumer), key)
				} else {
					deleteOverride(key)
				}
				break
			}
			case 'remove-node-policy': {
				const nodeKey = pluginNodeIndexKey(operation.node)
				autoStart.delete(nodeKey)
				for (const key of overrideKeysByConsumer.get(nodeKey) ?? []) {
					deleteOverride(key)
				}
				break
			}
		}
	}

	return freezeTrustedHostGraphPolicy({
		autoStart: [...autoStart.values()],
		forks: [...forks.values()],
		providerDefaults: [...providerDefaults.values()],
		dependencyOverrides: [...dependencyOverrides.values()],
	})
}

export function hostGraphPolicyEqual(
	left: HostGraphPolicySnapshot,
	right: HostGraphPolicySnapshot,
): boolean {
	return (
		orderedKeysEqual(
			left.autoStart.map(pluginNodeIndexKey),
			right.autoStart.map(pluginNodeIndexKey),
		) &&
		orderedKeysEqual(left.forks.map(pluginNodeIndexKey), right.forks.map(pluginNodeIndexKey)) &&
		orderedKeysEqual(
			left.providerDefaults.map(providerKey),
			right.providerDefaults.map(providerKey),
		) &&
		orderedKeysEqual(
			left.dependencyOverrides.map(dependencyKey),
			right.dependencyOverrides.map(dependencyKey),
		)
	)
}

function overrideKey(entry: Pick<HostDependencyOverride, 'consumer' | 'requirement'>): string {
	return `${pluginNodeIndexKey(entry.consumer)}:${pluginDefinitionIndexKey(entry.requirement)}`
}

function providerKey(entry: HostProviderDefault): string {
	return `${pluginDefinitionIndexKey(entry.token)}:${pluginNodeIndexKey(entry.provider)}`
}

function dependencyKey(entry: HostDependencyOverride): string {
	return `${overrideKey(entry)}:${pluginNodeIndexKey(entry.provider)}`
}

function orderedKeysEqual(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false
	return left.every((value, index) => value === right[index])
}

function addIndex(index: Map<string, Set<string>>, address: string, key: string): void {
	const keys = index.get(address) ?? new Set<string>()
	keys.add(key)
	index.set(address, keys)
}

function deleteIndex(index: Map<string, Set<string>>, address: string, key: string): void {
	const keys = index.get(address)
	if (!keys) return
	keys.delete(key)
	if (keys.size === 0) index.delete(address)
}
