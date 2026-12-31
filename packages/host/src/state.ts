import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginDefaultNodeAddress,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import type { HostGraphPolicySnapshot } from './policy'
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
			token: PluginDefinitionAddress
			provider: PluginNodeAddress | null
	  }>
	| Readonly<{ type: 'remove-node-policy'; node: PluginNodeAddress }>

export type HostGraphPolicyPatch = Readonly<{
	operations: readonly HostGraphPolicyPatchOperation[]
}>

export function hostGraphPolicyPatch(
	...operations: readonly HostGraphPolicyPatchOperation[]
): HostGraphPolicyPatch {
	return Object.freeze({ operations: Object.freeze([...operations]) })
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
	draft: HostGraphPolicySnapshot,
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
					provider: nodeOf(provider) as PluginDefaultNodeAddress,
				}),
			({ token }) => pluginDefinitionIndexKey(token),
		),
		dependencyOverrides: freezeColumn(
			'dependencyOverrides',
			draft.dependencyOverrides,
			({ consumer, token, provider }) =>
				Object.freeze({
					consumer: nodeOf(consumer),
					token: definitionOf(token),
					provider: nodeOf(provider),
				}),
			nodePolicyKey,
		),
	})
}
