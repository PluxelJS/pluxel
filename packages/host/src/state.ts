import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	type HostGraphPolicyDraft,
	type HostDependencyOverride,
	type HostProviderDefault,
	type HostGraphPolicySnapshot,
} from './policy'
import { nodePolicyKey } from './policy-input'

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

// HostPolicyValues and the graph snapshot share these canonical columns.
const canonicalColumns = new WeakMap<readonly unknown[], keyof HostGraphPolicySnapshot>()

function publishColumn<T>(field: keyof HostGraphPolicySnapshot, values: T[]): readonly T[] {
	canonicalColumns.set(values, field)
	return Object.freeze(values)
}

function freezeColumn<T>(
	field: keyof HostGraphPolicySnapshot,
	values: readonly T[],
	freeze: (value: T) => T,
	keyOf: (value: T) => string,
): readonly T[] {
	if (canonicalColumns.get(values) === field) return values
	const keyed = Array.from(values, (value) => {
		const item = freeze(value)
		return { item, key: keyOf(item) }
	})
	keyed.sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? -1 : 1))
	return publishColumn(
		field,
		keyed.map(({ item }) => item),
	)
}

function captureOnce<T extends object>(capture: (value: T) => T) {
	const memo = new Map<T, T>()
	return (value: T): T => {
		const cached = memo.get(value)
		if (cached) return cached
		const frozen = capture(value)
		memo.set(value, frozen)
		return frozen
	}
}

/** @internal Canonicalize admitted policy. Only Core owns frozen address identities and index keys. */
export function freezeTrustedHostGraphPolicy(
	draft: HostGraphPolicyDraft | HostGraphPolicySnapshot,
): HostGraphPolicySnapshot {
	const definitionOf = captureOnce<PluginDefinitionAddress>(parsePluginDefinitionAddress)
	const nodeOf = captureOnce<PluginNodeAddress>((node) => {
		const definition = definitionOf(node.definition)
		if (definition === node.definition || !Object.hasOwn(node, 'definition'))
			return parsePluginNodeAddress(node)
		return parsePluginNodeAddress({ ...node, definition })
	})
	return Object.freeze({
		autoStart: freezeColumn('autoStart', draft.autoStart, nodeOf, pluginNodeIndexKey),
		forks: freezeColumn(
			'forks',
			draft.forks,
			(node) => {
				const fork = nodeOf(node)
				if (fork.variant !== 'fork') throw new TypeError('[host] policy.forks requires a fork node')
				return fork
			},
			pluginNodeIndexKey,
		),
		providerDefaults: freezeColumn(
			'providerDefaults',
			draft.providerDefaults,
			({ token, provider }) =>
				Object.freeze({
					token: definitionOf(token),
					provider: nodeOf(provider),
				}),
			({ token }) => pluginDefinitionIndexKey(token),
		),
		dependencyOverrides: freezeColumn(
			'dependencyOverrides',
			draft.dependencyOverrides,
			({ consumer, requirement, provider }) =>
				Object.freeze({
					consumer: nodeOf(consumer),
					requirement: definitionOf(requirement),
					provider: nodeOf(provider),
				}),
			nodePolicyKey,
		),
	})
}

type Edits<T> = Map<string, T | null>

function keepLast<T>(edits: Edits<T>, key: string, value: T | null): void {
	if (!edits.has(key)) edits.set(key, value)
}

function applyEdits<T>(
	current: readonly T[],
	edits: Edits<T>,
	keyOf: (item: T) => string,
	remove?: (item: T) => boolean,
): readonly T[] {
	if (edits.size === 0 && !remove) return current
	const next = current.filter(
		(item) => !remove?.(item) && (edits.size === 0 || !edits.has(keyOf(item))),
	)
	// Filtering preserves the canonical order and immutable entries of an admitted column.
	const field = canonicalColumns.get(current)
	const retained = next.length
	for (const value of edits.values()) if (value !== null) next.push(value)
	if (field && next.length === retained)
		return retained === current.length ? current : publishColumn(field, next)
	return next
}

export function applyHostGraphPolicyPatch(
	state: HostGraphPolicySnapshot,
	patch: HostGraphPolicyPatch | undefined,
): HostGraphPolicySnapshot {
	if (!patch?.operations.length) return state
	const base = freezeTrustedHostGraphPolicy(state)
	const autoStart: Edits<PluginNodeAddress> = new Map()
	const forks: Edits<PluginForkNodeAddress> = new Map()
	const defaults: Edits<HostProviderDefault> = new Map()
	const overrides: Edits<HostDependencyOverride> = new Map()
	const removedConsumers = new Set<string>()

	// Admission checks every operation in order. For the final snapshot, scan backwards
	// so removing a consumer clears earlier overrides but keeps later assignments.
	for (let i = patch.operations.length - 1; i >= 0; i--) {
		const op = patch.operations[i]!
		switch (op.type) {
			case 'set-auto-start':
				keepLast(autoStart, pluginNodeIndexKey(op.node), op.autoStart ? op.node : null)
				break
			case 'ensure-fork':
			case 'remove-fork':
				keepLast(forks, pluginNodeIndexKey(op.node), op.type === 'ensure-fork' ? op.node : null)
				break
			case 'set-provider-default': {
				const { token, provider } = op
				keepLast(
					defaults,
					pluginDefinitionIndexKey(token),
					provider === null ? null : { token, provider },
				)
				break
			}
			case 'set-dependency-override': {
				const { consumer, requirement, provider } = op
				if (removedConsumers.has(pluginNodeIndexKey(consumer))) break
				keepLast(
					overrides,
					nodePolicyKey(op),
					provider === null ? null : { consumer, requirement, provider },
				)
				break
			}
			case 'remove-node-policy': {
				const key = pluginNodeIndexKey(op.node)
				keepLast(autoStart, key, null)
				removedConsumers.add(key)
				break
			}
		}
	}
	return freezeTrustedHostGraphPolicy({
		autoStart: applyEdits(base.autoStart, autoStart, pluginNodeIndexKey),
		forks: applyEdits(base.forks, forks, pluginNodeIndexKey),
		providerDefaults: applyEdits(base.providerDefaults, defaults, ({ token }) =>
			pluginDefinitionIndexKey(token),
		),
		dependencyOverrides: applyEdits(
			base.dependencyOverrides,
			overrides,
			nodePolicyKey,
			removedConsumers.size > 0
				? ({ consumer }) => removedConsumers.has(pluginNodeIndexKey(consumer))
				: undefined,
		),
	})
}
