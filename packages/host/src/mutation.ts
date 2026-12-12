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
	freezeTrustedHostGraphPolicy,
	type HostDependencyOverride,
	type HostProviderDefault,
	type HostGraphPolicySnapshot,
} from './policy'
import { pluginCatalogEntry, type PluginCatalogEntry, type PluginCatalogSnapshot } from './catalog'
import type { HostGraphPolicyPatch, HostGraphPolicyPatchOperation } from './state'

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
export function validateHostPolicyMutation(
	catalog: PluginCatalogSnapshot,
	pinnedState: HostGraphPolicySnapshot,
	patch: HostGraphPolicyPatch | undefined,
): void {
	if (!patch || patch.operations.length === 0) return
	admitHostPolicyMutation(catalog, pinnedState, patch)
}

/** Admits and applies one patch while reusing the same pinned-state indexes. */
export function applyHostPolicyMutation(
	catalog: PluginCatalogSnapshot,
	pinnedState: HostGraphPolicySnapshot,
	patch: HostGraphPolicyPatch | undefined,
): HostGraphPolicySnapshot {
	if (!patch || patch.operations.length === 0) return pinnedState
	return snapshotAdmissionState(admitHostPolicyMutation(catalog, pinnedState, patch))
}

function admitHostPolicyMutation(
	catalog: PluginCatalogSnapshot,
	pinnedState: HostGraphPolicySnapshot,
	patch: HostGraphPolicyPatch,
): AdmissionState {
	const state = createAdmissionState(pinnedState)
	for (const operation of patch.operations) validateOperation(catalog, state, operation)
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

function snapshotAdmissionState(state: AdmissionState): HostGraphPolicySnapshot {
	return freezeTrustedHostGraphPolicy({
		autoStart: [...state.autoStart.values()],
		forks: [...state.forks.values()],
		providerDefaults: [...state.providerDefaults.values()],
		dependencyOverrides: [...state.dependencyOverrides.values()],
	})
}

function validateOperation(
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
			const key = overrideKey(operation.consumer, operation.requirement)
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

function overrideKey(consumer: PluginNodeAddress, requirement: PluginDefinitionAddress): string {
	return `${pluginNodeIndexKey(consumer)}:${pluginDefinitionIndexKey(requirement)}`
}

function setOverride(state: AdmissionState, override: HostDependencyOverride): void {
	const key = overrideKey(override.consumer, override.requirement)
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

/** Validate the full effective target through the same graph-action admission rules. */
export function validateHostPolicyChange(
	catalog: PluginCatalogSnapshot,
	previous: HostGraphPolicySnapshot,
	next: HostGraphPolicySnapshot,
): void {
	const operations: HostGraphPolicyPatchOperation[] = []
	const nextNodes = new Set(next.autoStart.map(pluginNodeIndexKey))
	for (const node of previous.autoStart)
		if (!nextNodes.has(pluginNodeIndexKey(node)))
			operations.push({ type: 'set-auto-start', node, autoStart: false })
	for (const entry of previous.dependencyOverrides)
		if (
			!next.dependencyOverrides.some(
				(value) =>
					overrideKey(value.consumer, value.requirement) ===
					overrideKey(entry.consumer, entry.requirement),
			)
		)
			operations.push({
				type: 'set-dependency-override',
				consumer: entry.consumer,
				requirement: entry.requirement,
				provider: null,
			})
	for (const entry of previous.providerDefaults)
		if (
			!next.providerDefaults.some(
				(value) => pluginDefinitionIndexKey(value.token) === pluginDefinitionIndexKey(entry.token),
			)
		)
			operations.push({ type: 'set-provider-default', token: entry.token, provider: null })
	for (const node of next.forks)
		if (!previous.forks.some((value) => pluginNodeAddressEqual(value, node)))
			operations.push({ type: 'ensure-fork', node })
	for (const entry of next.dependencyOverrides)
		if (
			!previous.dependencyOverrides.some(
				(value) =>
					overrideKey(value.consumer, value.requirement) ===
						overrideKey(entry.consumer, entry.requirement) &&
					pluginNodeAddressEqual(value.provider, entry.provider),
			)
		)
			operations.push({
				type: 'set-dependency-override',
				consumer: entry.consumer,
				requirement: entry.requirement,
				provider: entry.provider,
			})
	for (const entry of next.providerDefaults)
		if (
			!previous.providerDefaults.some(
				(value) =>
					pluginDefinitionIndexKey(value.token) === pluginDefinitionIndexKey(entry.token) &&
					pluginNodeAddressEqual(value.provider, entry.provider),
			)
		)
			operations.push({
				type: 'set-provider-default',
				token: entry.token,
				provider: entry.provider,
			})
	for (const node of previous.forks)
		if (!next.forks.some((value) => pluginNodeAddressEqual(value, node)))
			operations.push({ type: 'remove-fork', node })
	for (const node of next.autoStart)
		if (!previous.autoStart.some((value) => pluginNodeAddressEqual(value, node)))
			operations.push({ type: 'set-auto-start', node, autoStart: true })
	validateHostPolicyMutation(catalog, previous, { operations })
}
