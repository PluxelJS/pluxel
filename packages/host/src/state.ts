import {
	pluginDefinitionAddressEqual,
	pluginDefinitionIndexKey,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	freezePrekeyedHostGraphPolicy,
	isTrustedHostGraphPolicySnapshot,
	type HostDependencyOverride,
	type HostProviderDefault,
	type HostGraphPolicySnapshot,
	type PrekeyedPolicyColumn,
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

	const operations = patch.operations
	const trusted = isTrustedHostGraphPolicySnapshot(state)

	let touchesAutoStart = false
	let touchesForks = false
	let touchesProviderDefaults = false
	let touchesOverrides = false
	let hasSetAutoStart = false
	let hasSetOverride = false
	let hasRemoveNodePolicy = false

	for (let i = 0; i < operations.length; i++) {
		const operation = operations[i]!
		switch (operation.type) {
			case 'set-auto-start':
				touchesAutoStart = true
				if (operation.autoStart) hasSetAutoStart = true
				break
			case 'ensure-fork':
			case 'remove-fork':
				touchesForks = true
				break
			case 'set-provider-default':
				touchesProviderDefaults = true
				break
			case 'set-dependency-override':
				touchesOverrides = true
				if (operation.provider) hasSetOverride = true
				break
			case 'remove-node-policy':
				touchesAutoStart = true
				touchesOverrides = true
				hasRemoveNodePolicy = true
				break
		}
	}

	const nodeKeyCache = new Map<PluginNodeAddress, string>()
	const defKeyCache = new Map<PluginDefinitionAddress, string>()
	const nodeKeyOf = (node: PluginNodeAddress): string => {
		let key = nodeKeyCache.get(node)
		if (key === undefined) {
			key = pluginNodeIndexKey(node)
			nodeKeyCache.set(node, key)
		}
		return key
	}
	const defKeyOf = (definition: PluginDefinitionAddress): string => {
		let key = defKeyCache.get(definition)
		if (key === undefined) {
			key = pluginDefinitionIndexKey(definition)
			defKeyCache.set(definition, key)
		}
		return key
	}

	let autoStartColumn: PrekeyedPolicyColumn<PluginNodeAddress>
	if (!touchesAutoStart && trusted) {
		autoStartColumn = { kind: 'reuse', value: state.autoStart }
	} else if (!hasSetAutoStart) {
		const removedKeys = new Set<string>()
		for (let i = 0; i < operations.length; i++) {
			const operation = operations[i]!
			if (
				operation.type === 'remove-node-policy' ||
				(operation.type === 'set-auto-start' && !operation.autoStart)
			) {
				removedKeys.add(nodeKeyOf(operation.node))
			}
		}
		if (trusted) {
			const values: PluginNodeAddress[] = []
			const keys: string[] = []
			for (let i = 0; i < state.autoStart.length; i++) {
				const node = state.autoStart[i]!
				const key = nodeKeyOf(node)
				if (removedKeys.has(key)) continue
				values.push(node)
				keys.push(key)
			}
			autoStartColumn = { kind: 'keyed', values, keys, sorted: true }
		} else {
			const autoStart = new Map<string, PluginNodeAddress>()
			for (let i = 0; i < state.autoStart.length; i++) {
				const node = state.autoStart[i]!
				const key = nodeKeyOf(node)
				if (removedKeys.has(key)) continue
				autoStart.set(key, node)
			}
			autoStartColumn = mapToKeyedColumn(autoStart)
		}
	} else {
		const autoStart = new Map<string, PluginNodeAddress>()
		for (let i = 0; i < state.autoStart.length; i++) {
			const node = state.autoStart[i]!
			autoStart.set(nodeKeyOf(node), node)
		}
		for (let i = 0; i < operations.length; i++) {
			const operation = operations[i]!
			if (operation.type === 'set-auto-start') {
				const key = nodeKeyOf(operation.node)
				if (operation.autoStart) autoStart.set(key, operation.node)
				else autoStart.delete(key)
			} else if (operation.type === 'remove-node-policy') {
				autoStart.delete(nodeKeyOf(operation.node))
			}
		}
		autoStartColumn = mapToKeyedColumn(autoStart)
	}

	let forksColumn: PrekeyedPolicyColumn<PluginForkNodeAddress>
	if (!touchesForks && trusted) {
		forksColumn = { kind: 'reuse', value: state.forks }
	} else {
		const forks = new Map<string, PluginForkNodeAddress>()
		for (let i = 0; i < state.forks.length; i++) {
			const node = state.forks[i]!
			forks.set(nodeKeyOf(node), node)
		}
		if (touchesForks) {
			for (let i = 0; i < operations.length; i++) {
				const operation = operations[i]!
				if (operation.type === 'ensure-fork') {
					forks.set(nodeKeyOf(operation.node), operation.node)
				} else if (operation.type === 'remove-fork') {
					forks.delete(nodeKeyOf(operation.node))
				}
			}
		}
		forksColumn = mapToKeyedColumn(forks)
	}

	let providerDefaultsColumn: PrekeyedPolicyColumn<HostProviderDefault>
	if (!touchesProviderDefaults && trusted) {
		providerDefaultsColumn = { kind: 'reuse', value: state.providerDefaults }
	} else {
		const providerDefaults = new Map<string, HostProviderDefault>()
		for (let i = 0; i < state.providerDefaults.length; i++) {
			const entry = state.providerDefaults[i]!
			providerDefaults.set(defKeyOf(entry.token), entry)
		}
		if (touchesProviderDefaults) {
			for (let i = 0; i < operations.length; i++) {
				const operation = operations[i]!
				if (operation.type !== 'set-provider-default') continue
				const key = defKeyOf(operation.token)
				if (operation.provider) {
					providerDefaults.set(key, {
						token: operation.token,
						provider: operation.provider,
					})
				} else {
					providerDefaults.delete(key)
				}
			}
		}
		providerDefaultsColumn = mapToKeyedColumn(providerDefaults)
	}

	let dependencyOverridesColumn: PrekeyedPolicyColumn<HostDependencyOverride>
	if (!touchesOverrides && trusted) {
		dependencyOverridesColumn = { kind: 'reuse', value: state.dependencyOverrides }
	} else if (!hasSetOverride) {
		const removedConsumers = new Set<string>()
		const removedOverrideKeys = new Set<string>()
		for (let i = 0; i < operations.length; i++) {
			const operation = operations[i]!
			if (operation.type === 'remove-node-policy') {
				removedConsumers.add(nodeKeyOf(operation.node))
			} else if (operation.type === 'set-dependency-override' && !operation.provider) {
				removedOverrideKeys.add(
					`${nodeKeyOf(operation.consumer)}:${defKeyOf(operation.requirement)}`,
				)
			}
		}
		if (trusted) {
			const values: HostDependencyOverride[] = []
			const keys: string[] = []
			for (let i = 0; i < state.dependencyOverrides.length; i++) {
				const entry = state.dependencyOverrides[i]!
				const consumerKey = nodeKeyOf(entry.consumer)
				if (removedConsumers.has(consumerKey)) continue
				const key = `${consumerKey}:${defKeyOf(entry.requirement)}`
				if (removedOverrideKeys.size > 0 && removedOverrideKeys.has(key)) continue
				values.push(entry)
				keys.push(key)
			}
			dependencyOverridesColumn = { kind: 'keyed', values, keys, sorted: true }
		} else {
			const dependencyOverrides = new Map<string, HostDependencyOverride>()
			for (let i = 0; i < state.dependencyOverrides.length; i++) {
				const entry = state.dependencyOverrides[i]!
				const consumerKey = nodeKeyOf(entry.consumer)
				if (removedConsumers.has(consumerKey)) continue
				const key = `${consumerKey}:${defKeyOf(entry.requirement)}`
				if (removedOverrideKeys.size > 0 && removedOverrideKeys.has(key)) continue
				dependencyOverrides.set(key, entry)
			}
			dependencyOverridesColumn = mapToKeyedColumn(dependencyOverrides)
		}
	} else {
		const dependencyOverrides = new Map<string, HostDependencyOverride>()
		const overrideKeysByConsumer = hasRemoveNodePolicy
			? new Map<string, string | Set<string>>()
			: undefined
		for (let i = 0; i < state.dependencyOverrides.length; i++) {
			const entry = state.dependencyOverrides[i]!
			const consumerKey = nodeKeyOf(entry.consumer)
			const key = `${consumerKey}:${defKeyOf(entry.requirement)}`
			dependencyOverrides.set(key, entry)
			if (overrideKeysByConsumer) addConsumerIndex(overrideKeysByConsumer, consumerKey, key)
		}
		for (let i = 0; i < operations.length; i++) {
			const operation = operations[i]!
			if (operation.type === 'set-dependency-override') {
				const consumerKey = nodeKeyOf(operation.consumer)
				const key = `${consumerKey}:${defKeyOf(operation.requirement)}`
				if (operation.provider) {
					dependencyOverrides.set(key, {
						consumer: operation.consumer,
						requirement: operation.requirement,
						provider: operation.provider,
					})
					if (overrideKeysByConsumer) addConsumerIndex(overrideKeysByConsumer, consumerKey, key)
				} else if (dependencyOverrides.delete(key) && overrideKeysByConsumer) {
					deleteConsumerIndex(overrideKeysByConsumer, consumerKey, key)
				}
			} else if (operation.type === 'remove-node-policy' && overrideKeysByConsumer) {
				const consumerKey = nodeKeyOf(operation.node)
				const indexed = overrideKeysByConsumer.get(consumerKey)
				if (indexed === undefined) continue
				overrideKeysByConsumer.delete(consumerKey)
				if (typeof indexed === 'string') {
					dependencyOverrides.delete(indexed)
				} else {
					for (const key of indexed) dependencyOverrides.delete(key)
				}
			}
		}
		dependencyOverridesColumn = mapToKeyedColumn(dependencyOverrides)
	}

	return freezePrekeyedHostGraphPolicy({
		autoStart: autoStartColumn,
		forks: forksColumn,
		providerDefaults: providerDefaultsColumn,
		dependencyOverrides: dependencyOverridesColumn,
	})
}

export function hostGraphPolicyEqual(
	left: HostGraphPolicySnapshot,
	right: HostGraphPolicySnapshot,
): boolean {
	if (left === right) return true
	if (
		left.autoStart.length !== right.autoStart.length ||
		left.forks.length !== right.forks.length ||
		left.providerDefaults.length !== right.providerDefaults.length ||
		left.dependencyOverrides.length !== right.dependencyOverrides.length
	) {
		return false
	}
	if (left.autoStart !== right.autoStart) {
		for (let i = 0; i < left.autoStart.length; i++) {
			if (!pluginNodeAddressEqual(left.autoStart[i]!, right.autoStart[i]!)) return false
		}
	}
	if (left.forks !== right.forks) {
		for (let i = 0; i < left.forks.length; i++) {
			if (!pluginNodeAddressEqual(left.forks[i]!, right.forks[i]!)) return false
		}
	}
	if (left.providerDefaults !== right.providerDefaults) {
		for (let i = 0; i < left.providerDefaults.length; i++) {
			const leftEntry = left.providerDefaults[i]!
			const rightEntry = right.providerDefaults[i]!
			if (
				!pluginDefinitionAddressEqual(leftEntry.token, rightEntry.token) ||
				!pluginNodeAddressEqual(leftEntry.provider, rightEntry.provider)
			) {
				return false
			}
		}
	}
	if (left.dependencyOverrides !== right.dependencyOverrides) {
		for (let i = 0; i < left.dependencyOverrides.length; i++) {
			const leftEntry = left.dependencyOverrides[i]!
			const rightEntry = right.dependencyOverrides[i]!
			if (
				!pluginNodeAddressEqual(leftEntry.consumer, rightEntry.consumer) ||
				!pluginDefinitionAddressEqual(leftEntry.requirement, rightEntry.requirement) ||
				!pluginNodeAddressEqual(leftEntry.provider, rightEntry.provider)
			) {
				return false
			}
		}
	}
	return true
}

function mapToKeyedColumn<T>(map: Map<string, T>): PrekeyedPolicyColumn<T> {
	const size = map.size
	const values = Array<T>(size)
	const keys = Array<string>(size)
	let index = 0
	for (const [key, value] of map) {
		keys[index] = key
		values[index] = value
		index += 1
	}
	return { kind: 'keyed', values, keys }
}

function addConsumerIndex(
	index: Map<string, string | Set<string>>,
	consumerKey: string,
	key: string,
): void {
	const existing = index.get(consumerKey)
	if (existing === undefined) {
		index.set(consumerKey, key)
	} else if (typeof existing === 'string') {
		if (existing !== key) index.set(consumerKey, new Set([existing, key]))
	} else {
		existing.add(key)
	}
}

function deleteConsumerIndex(
	index: Map<string, string | Set<string>>,
	consumerKey: string,
	key: string,
): void {
	const existing = index.get(consumerKey)
	if (existing === undefined) return
	if (typeof existing === 'string') {
		if (existing === key) index.delete(consumerKey)
	} else {
		existing.delete(key)
		if (existing.size === 0) index.delete(consumerKey)
	}
}
