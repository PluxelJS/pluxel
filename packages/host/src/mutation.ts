import {
	pluginDefinitionAddressEqual,
	pluginDefinitionIndexKey,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
	type PluginForkNodeAddress,
} from '@pluxel/core'
import {
	type HostDependencyOverride,
	type HostProviderDefault,
	type HostGraphPolicySnapshot,
} from './policy'
import { nodePolicyKey } from './policy-input'
import { pluginCatalogEntry, type PluginCatalogEntry, type PluginCatalogSnapshot } from './catalog'
import {
	freezeTrustedHostGraphPolicy,
	type HostGraphPolicyPatch,
	type HostGraphPolicyPatchOperation,
} from './state'

export type HostPolicyMutationRejection =
	| Readonly<{ code: 'policy_shadowed'; field: keyof HostGraphPolicySnapshot; message: string }>
	| Readonly<{
			code: 'definition_unavailable'
			definition: PluginDefinitionAddress
			message: string
	  }>
	| Readonly<{
			code: 'not_forkable'
			node: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			code: 'node_unavailable' | 'consumer_unavailable' | 'provider_unavailable'
			node: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			code: 'fork_referenced'
			node: PluginNodeAddress
			references: readonly Readonly<{
				consumer: PluginNodeAddress
				requirement: PluginDefinitionAddress
			}>[]
			message: string
	  }>
	| Readonly<{
			code: 'fork_default_forbidden'
			provider: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			code: 'requirement_not_found'
			consumer: PluginNodeAddress
			requirement: PluginDefinitionAddress
			message: string
	  }>
	| Readonly<{
			code: 'provider_incompatible' | 'provider_default_requires_abstract'
			provider: PluginNodeAddress
			requirement: PluginDefinitionAddress
			message: string
	  }>

export class ConfigMutationRejectedError extends Error {
	override readonly name = 'ConfigMutationRejectedError'
	readonly code = 'config_mutation_rejected' as const
	constructor(action: string) {
		super(`[ConfigService] ${action} is disabled because config documents are readonly.`)
	}
}

export class HostPolicyMutationRejectedError extends Error {
	override readonly name = 'HostPolicyMutationRejectedError'
	public readonly code: HostPolicyMutationRejection['code']

	constructor(public readonly issue: HostPolicyMutationRejection) {
		super(`[host:policy] ${issue.message}`)
		this.code = issue.code
	}
}

/**
 * Admits new durable graph intent against one coordinator-pinned catalog/state pair.
 *
 * Exact existing intent is allowed to survive later catalog unavailability. A mutation that
 * creates or changes intent must be structurally valid at its serialization point. Operations
 * are checked in patch order so callers can compose prerequisite and cleanup operations safely.
 */
export function applyHostPolicyMutation(
	catalog: PluginCatalogSnapshot,
	pinnedState: HostGraphPolicySnapshot,
	patch: HostGraphPolicyPatch | undefined,
): HostGraphPolicySnapshot {
	if (!patch || patch.operations.length === 0) return pinnedState
	const state = admitHostPolicyMutation(catalog, pinnedState, patch)
	return freezeTrustedHostGraphPolicy({
		autoStart: columnValues(pinnedState.autoStart, state.autoStart),
		forks: columnValues(pinnedState.forks, state.forks),
		providerDefaults: columnValues(pinnedState.providerDefaults, state.providerDefaults),
		dependencyOverrides: columnValues(pinnedState.dependencyOverrides, state.dependencyOverrides),
	})
}

function admitHostPolicyMutation(
	catalog: PluginCatalogSnapshot,
	pinnedState: HostGraphPolicySnapshot,
	patch: HostGraphPolicyPatch,
): AdmissionState {
	const state = createAdmissionState(pinnedState)
	for (const operation of patch.operations) applyOperation(catalog, state, operation)
	return state
}

type AdmissionState = {
	autoStart: Map<string, PluginNodeAddress>
	forks: Map<string, PluginForkNodeAddress>
	providerDefaults: Map<string, HostProviderDefault>
	dependencyOverrides: Map<string, HostDependencyOverride>
	overridesByProvider: Map<string, Set<string>>
	overridesByConsumer: Map<string, Set<string>>
}

function createAdmissionState(snapshot: HostGraphPolicySnapshot): AdmissionState {
	const state: AdmissionState = {
		autoStart: new Map(snapshot.autoStart.map((node) => [pluginNodeIndexKey(node), node])),
		forks: new Map(snapshot.forks.map((node) => [pluginNodeIndexKey(node), node])),
		providerDefaults: new Map(
			snapshot.providerDefaults.map((entry) => [pluginDefinitionIndexKey(entry.token), entry]),
		),
		dependencyOverrides: new Map(),
		overridesByProvider: new Map(),
		overridesByConsumer: new Map(),
	}
	for (const override of snapshot.dependencyOverrides) setOverride(state, override)
	return state
}

// Admission indexes retain the original rows in insertion order until a choice changes.
// Only freezeTrustedHostGraphPolicy can recognize and reuse an already canonical column.
function columnValues<T>(previous: readonly T[], indexed: ReadonlyMap<string, T>): readonly T[] {
	if (previous.length === indexed.size) {
		let index = 0
		for (const row of indexed.values()) {
			if (previous[index++] !== row) return [...indexed.values()]
		}
		return previous
	}
	return [...indexed.values()]
}

function applyOperation(
	catalog: PluginCatalogSnapshot,
	state: AdmissionState,
	operation: HostGraphPolicyPatchOperation,
): void {
	switch (operation.type) {
		case 'set-auto-start': {
			const key = pluginNodeIndexKey(operation.node)
			if (!operation.autoStart) {
				state.autoStart.delete(key)
				return
			}
			if (state.autoStart.has(key)) return
			// A durable fork remains valid desired intent while its catalog route is temporarily absent.
			if (operation.node.variant === 'fork' && isDurableFork(state, operation.node)) {
				state.autoStart.set(key, operation.node)
				return
			}
			requireAvailableNode(catalog, state, operation.node, 'node_unavailable')
			state.autoStart.set(key, operation.node)
			return
		}
		case 'ensure-fork': {
			const { node } = operation
			if (isDurableFork(state, node)) return
			const entry = pluginCatalogEntry(catalog, node.definition)
			if (!entry) {
				reject({
					code: 'definition_unavailable',
					definition: node.definition,
					message: 'Plugin definition is unavailable in the route catalog',
				})
			}
			if (!entry.candidate.declaration.forkable) {
				reject({
					code: 'not_forkable',
					node,
					message: 'Plugin definition does not allow fork nodes',
				})
			}
			state.forks.set(pluginNodeIndexKey(node), node)
			return
		}
		case 'remove-fork': {
			const { node } = operation
			if (!isDurableFork(state, node)) return
			const references = [...(state.overridesByProvider.get(pluginNodeIndexKey(node)) ?? [])]
				.map((key) => state.dependencyOverrides.get(key))
				.filter((entry): entry is HostDependencyOverride => !!entry)
				.map((entry) =>
					Object.freeze({
						consumer: entry.consumer,
						requirement: entry.requirement,
					}),
				)
			if (references.length > 0) {
				reject({
					code: 'fork_referenced',
					node,
					references: Object.freeze(references),
					message: 'Fork is referenced by dependency overrides',
				})
			}
			state.forks.delete(pluginNodeIndexKey(node))
			return
		}
		case 'set-provider-default': {
			const key = pluginDefinitionIndexKey(operation.token)
			if (!operation.provider) {
				state.providerDefaults.delete(key)
				return
			}
			const existing = state.providerDefaults.get(key)?.provider
			if (existing && pluginNodeAddressEqual(existing, operation.provider)) return
			if (operation.provider.variant === 'fork') {
				reject({
					code: 'fork_default_forbidden',
					provider: operation.provider,
					message: 'A fork cannot be selected as a global provider default',
				})
			}
			const entry = requireAvailableNode(catalog, state, operation.provider, 'provider_unavailable')
			if (!providerCompatible(entry, operation.token)) {
				reject({
					code: 'provider_incompatible',
					provider: operation.provider,
					requirement: operation.token,
					message: 'Provider does not implement the requested requirement',
				})
			}
			if (
				!entry.candidate.declaration.provides ||
				!pluginDefinitionAddressEqual(entry.candidate.declaration.provides, operation.token)
			) {
				reject({
					code: 'provider_default_requires_abstract',
					provider: operation.provider,
					requirement: operation.token,
					message: 'Global provider default must publish the requested abstract token',
				})
			}
			state.providerDefaults.set(key, {
				token: operation.token,
				provider: operation.provider,
			})
			return
		}
		case 'set-dependency-override': {
			const key = nodePolicyKey(operation)
			if (operation.provider === null && state.dependencyOverrides.has(key)) {
				removeOverride(state, key)
				return
			}
			const consumer = requireAvailableNode(
				catalog,
				state,
				operation.consumer,
				'consumer_unavailable',
			)
			if (
				!consumer.candidate.declaration.requires.some((requirement) =>
					pluginDefinitionAddressEqual(requirement, operation.requirement),
				)
			) {
				reject({
					code: 'requirement_not_found',
					consumer: operation.consumer,
					requirement: operation.requirement,
					message: 'Dependency requirement does not exist on the consumer',
				})
			}
			if (!operation.provider) {
				removeOverride(state, key)
				return
			}
			const existing = state.dependencyOverrides.get(key)?.provider
			if (existing && pluginNodeAddressEqual(existing, operation.provider)) return
			const provider = requireAvailableNode(
				catalog,
				state,
				operation.provider,
				'provider_unavailable',
			)
			if (!providerCompatible(provider, operation.requirement)) {
				reject({
					code: 'provider_incompatible',
					provider: operation.provider,
					requirement: operation.requirement,
					message: 'Provider does not implement the requested requirement',
				})
			}
			setOverride(state, {
				consumer: operation.consumer,
				requirement: operation.requirement,
				provider: operation.provider,
			})
			return
		}
		case 'remove-node-policy': {
			state.autoStart.delete(pluginNodeIndexKey(operation.node))
			for (const key of state.overridesByConsumer.get(pluginNodeIndexKey(operation.node)) ?? []) {
				removeOverride(state, key)
			}
			return
		}
	}
}

function requireAvailableNode(
	catalog: PluginCatalogSnapshot,
	state: AdmissionState,
	node: PluginNodeAddress,
	code: 'node_unavailable' | 'consumer_unavailable' | 'provider_unavailable',
): PluginCatalogEntry {
	const entry = pluginCatalogEntry(catalog, node.definition)
	if (!entry || (node.variant === 'fork' && !isDurableFork(state, node))) {
		reject({ code, node, message: `${nodeRole(code)} is unavailable in durable runtime state` })
	}
	if (node.variant === 'fork' && !entry.candidate.declaration.forkable) {
		reject({ code: 'not_forkable', node, message: 'Plugin definition does not allow fork nodes' })
	}
	return entry
}

function isDurableFork(state: AdmissionState, node: PluginNodeAddress): boolean {
	return node.variant === 'fork' && state.forks.has(pluginNodeIndexKey(node))
}

function setOverride(state: AdmissionState, override: HostDependencyOverride): void {
	const key = nodePolicyKey(override)
	removeOverride(state, key)
	state.dependencyOverrides.set(key, override)
	addIndex(state.overridesByProvider, pluginNodeIndexKey(override.provider), key)
	addIndex(state.overridesByConsumer, pluginNodeIndexKey(override.consumer), key)
}

function removeOverride(state: AdmissionState, key: string): void {
	const previous = state.dependencyOverrides.get(key)
	if (!previous) return
	state.dependencyOverrides.delete(key)
	deleteIndex(state.overridesByProvider, pluginNodeIndexKey(previous.provider), key)
	deleteIndex(state.overridesByConsumer, pluginNodeIndexKey(previous.consumer), key)
}

function addIndex(index: Map<string, Set<string>>, addressKey: string, override: string): void {
	const entries = index.get(addressKey) ?? new Set<string>()
	entries.add(override)
	index.set(addressKey, entries)
}

function deleteIndex(index: Map<string, Set<string>>, addressKey: string, override: string): void {
	const entries = index.get(addressKey)
	if (!entries) return
	entries.delete(override)
	if (entries.size === 0) index.delete(addressKey)
}

function providerCompatible(
	entry: PluginCatalogEntry,
	requirement: PluginDefinitionAddress,
): boolean {
	return (
		pluginDefinitionAddressEqual(entry.address, requirement) ||
		(!!entry.candidate.declaration.provides &&
			pluginDefinitionAddressEqual(entry.candidate.declaration.provides, requirement))
	)
}

function nodeRole(
	code: 'node_unavailable' | 'consumer_unavailable' | 'provider_unavailable',
): string {
	switch (code) {
		case 'consumer_unavailable':
			return 'Consumer'
		case 'provider_unavailable':
			return 'Provider'
		case 'node_unavailable':
			return 'Plugin node'
	}
}

function reject(issue: HostPolicyMutationRejection): never {
	throw new HostPolicyMutationRejectedError(Object.freeze(issue))
}

// Index once, retaining the previous order for removals and the next order for additions.
function diffChoices<T extends object>(
	previous: readonly T[],
	next: readonly T[],
	keyOf: (choice: T) => string,
	equal?: (left: T, right: T) => boolean,
) {
	const removed = new Map<string, T>()
	for (const choice of previous) removed.set(keyOf(choice), choice)
	const changed: T[] = []
	for (const choice of next) {
		const key = keyOf(choice)
		const prior = removed.get(key)
		if (!prior || (equal && !equal(prior, choice))) changed.push(choice)
		removed.delete(key)
	}
	return { removed: removed.values(), changed }
}

function sameProvider(
	left: { provider: PluginNodeAddress },
	right: { provider: PluginNodeAddress },
) {
	return pluginNodeAddressEqual(left.provider, right.provider)
}

/** Validate the full effective target through the same graph-action admission rules. */
export function validateHostPolicyChange(
	catalog: PluginCatalogSnapshot,
	previous: HostGraphPolicySnapshot,
	next: HostGraphPolicySnapshot,
): void {
	const autoStart = diffChoices(previous.autoStart, next.autoStart, pluginNodeIndexKey)
	const forks = diffChoices(previous.forks, next.forks, pluginNodeIndexKey)
	const overrides = diffChoices(
		previous.dependencyOverrides,
		next.dependencyOverrides,
		nodePolicyKey,
		sameProvider,
	)
	const defaults = diffChoices(
		previous.providerDefaults,
		next.providerDefaults,
		({ token }) => pluginDefinitionIndexKey(token),
		sameProvider,
	)

	// Remove old bindings, materialize prerequisites, then retire any unused forks.
	const operations: HostGraphPolicyPatchOperation[] = []
	for (const node of autoStart.removed)
		operations.push({ type: 'set-auto-start', node, autoStart: false })
	for (const { consumer, requirement } of overrides.removed)
		operations.push({ type: 'set-dependency-override', consumer, requirement, provider: null })
	for (const { token } of defaults.removed)
		operations.push({ type: 'set-provider-default', token, provider: null })
	for (const node of forks.changed) operations.push({ type: 'ensure-fork', node })
	for (const { consumer, requirement, provider } of overrides.changed)
		operations.push({ type: 'set-dependency-override', consumer, requirement, provider })
	for (const { token, provider } of defaults.changed)
		operations.push({ type: 'set-provider-default', token, provider })
	for (const node of forks.removed) operations.push({ type: 'remove-fork', node })
	for (const node of autoStart.changed)
		operations.push({ type: 'set-auto-start', node, autoStart: true })
	if (operations.length > 0) admitHostPolicyMutation(catalog, previous, { operations })
}
