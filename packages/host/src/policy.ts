import type { HostInputMode } from './input-mode'
import {
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
	type CoreExecutionConfig,
} from '@pluxel/core'

export type HostGraphPolicySnapshot = Readonly<{
	/** Complete node identities from source classes, generated providers or discovery. Does not load implementations. */
	autoStart: readonly PluginNodeAddress[]
	forks: readonly HostForkPolicy[]
	providerDefaults: readonly HostProviderDefault[]
	dependencyOverrides: readonly HostDependencyOverride[]
}>

export type HostExecutionPolicy = Required<CoreExecutionConfig>
export type HostPolicyValues = HostGraphPolicySnapshot & HostExecutionPolicy
export type HostPolicyField = keyof HostPolicyValues
export type HostExecutionPolicyField = keyof HostExecutionPolicy
export type HostNodePolicyField = 'autoStart' | 'forks' | 'dependencyOverrides'
export type HostGlobalPolicyField = Exclude<HostPolicyField, HostNodePolicyField>
export type HostAutoStartChoice = Readonly<{ node: PluginNodeAddress; autoStart: boolean }>
export type HostForkChoice = Readonly<{ node: PluginForkNodeAddress; deploy: boolean }>
export type HostDependencyOverrideChoice = Readonly<
	Omit<HostDependencyOverride, 'provider'> & {
		provider: PluginNodeAddress | null
	}
>
export type HostNodePolicyTarget =
	| Readonly<{ field: 'autoStart'; node: PluginNodeAddress }>
	| Readonly<{ field: 'forks'; node: PluginForkNodeAddress }>
	| Readonly<{
			field: 'dependencyOverrides'
			consumer: PluginNodeAddress
			requirement: PluginDefinitionAddress
	  }>
export type HostPolicyResetTarget = HostGlobalPolicyField | HostNodePolicyTarget
/** Explicit, sparse saved choices. Empty node arrays provide no keys. */
export type HostPolicyInput = Readonly<
	Partial<Pick<HostPolicyValues, HostGlobalPolicyField>> & {
		autoStart?: readonly HostAutoStartChoice[]
		forks?: readonly HostForkChoice[]
		dependencyOverrides?: readonly HostDependencyOverrideChoice[]
	}
>
export type HostPolicyPatch = HostPolicyInput &
	Readonly<{ reset?: readonly HostPolicyResetTarget[] }>
export type HostPolicyModes = Readonly<Partial<Record<HostPolicyField, HostInputMode>>>
export type HostPolicyOptions = Readonly<{
	mode?: HostInputMode
	modes?: HostPolicyModes
	providerDefaults?: readonly HostProviderDefault[]
	execution?: CoreExecutionConfig
}>
export type HostNodePolicyMode = Readonly<{ node: PluginNodeAddress; mode: HostInputMode }>
export const HOST_GRAPH_POLICY_FIELDS = [
	'autoStart',
	'forks',
	'providerDefaults',
	'dependencyOverrides',
] as const
export const HOST_EXECUTION_POLICY_FIELDS = [
	'startTimeoutMs',
	'drainTimeoutMs',
	'startConcurrency',
	'stopConcurrency',
] as const
export const HOST_POLICY_FIELDS: readonly [
	...typeof HOST_GRAPH_POLICY_FIELDS,
	...typeof HOST_EXECUTION_POLICY_FIELDS,
] = [...HOST_GRAPH_POLICY_FIELDS, ...HOST_EXECUTION_POLICY_FIELDS] as const
export const HOST_GLOBAL_POLICY_FIELDS: readonly [
	'providerDefaults',
	...typeof HOST_EXECUTION_POLICY_FIELDS,
] = ['providerDefaults', ...HOST_EXECUTION_POLICY_FIELDS] as const
export const HOST_NODE_POLICY_FIELDS = ['autoStart', 'forks', 'dependencyOverrides'] as const

export type HostGraphPolicyVersion = Readonly<{
	revision: number
	snapshot: HostGraphPolicySnapshot
}>

export class HostGraphPolicyRevisionConflictError extends Error {
	override readonly name = 'HostGraphPolicyRevisionConflictError'
	public readonly code = 'policy_revision_conflict' as const

	constructor(
		public readonly expectedRevision: number,
		public readonly actualRevision: number,
	) {
		super(`[HostPolicyStore] revision changed from ${expectedRevision} to ${actualRevision}`)
	}
}

export type HostGraphPolicyDraft = {
	autoStart: PluginNodeAddress[]
	forks: PluginForkNodeAddress[]
	providerDefaults: HostProviderDefault[]
	dependencyOverrides: HostDependencyOverride[]
}

export type HostForkPolicy = PluginForkNodeAddress

export type HostProviderDefault = {
	token: PluginDefinitionAddress
	provider: PluginNodeAddress
}

export type HostDependencyOverride = {
	consumer: PluginNodeAddress
	requirement: PluginDefinitionAddress
	provider: PluginNodeAddress
}

const trustedFrozen = new WeakSet<object>()
const trustedSnapshots = new WeakSet<HostGraphPolicySnapshot>()

/** @internal Whether this snapshot was canonicalized and deeply frozen by `policy.ts`. */
export function isTrustedHostGraphPolicySnapshot(snapshot: HostGraphPolicySnapshot): boolean {
	return trustedSnapshots.has(snapshot)
}

export type PrekeyedPolicyColumn<T> =
	| Readonly<{ kind: 'reuse'; value: readonly T[] }>
	| Readonly<{ kind: 'keyed'; values: readonly T[]; keys: readonly string[]; sorted?: boolean }>
	| Readonly<{ kind: 'raw'; values: readonly T[] }>

export type PrekeyedHostGraphPolicyColumns = Readonly<{
	autoStart: PrekeyedPolicyColumn<PluginNodeAddress>
	forks: PrekeyedPolicyColumn<PluginForkNodeAddress>
	providerDefaults: PrekeyedPolicyColumn<HostProviderDefault>
	dependencyOverrides: PrekeyedPolicyColumn<HostDependencyOverride>
}>

class FreezeMemo {
	private readonly definitions = new Map<PluginDefinitionAddress, PluginDefinitionAddress>()
	private readonly nodes = new Map<PluginNodeAddress, PluginNodeAddress>()

	definition(definition: PluginDefinitionAddress): PluginDefinitionAddress {
		if (trustedFrozen.has(definition)) return definition
		let frozen = this.definitions.get(definition)
		if (!frozen) {
			const entry = trustedFrozen.has(definition.entry)
				? definition.entry
				: Object.freeze({ ...definition.entry })
			trustedFrozen.add(entry)
			frozen = Object.freeze({
				entry,
				exportName: definition.exportName,
			}) as PluginDefinitionAddress
			trustedFrozen.add(frozen)
			this.definitions.set(definition, frozen)
		}
		return frozen
	}

	node(node: PluginForkNodeAddress): PluginForkNodeAddress
	node(node: PluginNodeAddress): PluginNodeAddress
	node(node: PluginNodeAddress): PluginNodeAddress {
		if (trustedFrozen.has(node)) return node
		let frozen = this.nodes.get(node)
		if (!frozen) {
			frozen = Object.freeze(
				node.variant === 'default'
					? { definition: this.definition(node.definition), variant: 'default' as const }
					: {
							definition: this.definition(node.definition),
							variant: 'fork' as const,
							forkId: node.forkId,
						},
			)
			trustedFrozen.add(frozen)
			this.nodes.set(node, frozen)
		}
		return frozen
	}

	providerDefault(entry: HostProviderDefault): HostProviderDefault {
		if (trustedFrozen.has(entry)) return entry
		const frozen = Object.freeze({
			token: this.definition(entry.token),
			provider: this.node(entry.provider),
		})
		trustedFrozen.add(frozen)
		return frozen
	}

	dependencyOverride(entry: HostDependencyOverride): HostDependencyOverride {
		if (trustedFrozen.has(entry)) return entry
		const frozen = Object.freeze({
			consumer: this.node(entry.consumer),
			requirement: this.definition(entry.requirement),
			provider: this.node(entry.provider),
		})
		trustedFrozen.add(frozen)
		return frozen
	}
}

/** @internal Deep-freezes already-admitted state and imposes canonical serialization order. */
export function freezeTrustedHostGraphPolicy(
	draft: HostGraphPolicyDraft | HostGraphPolicySnapshot,
): HostGraphPolicySnapshot {
	if (trustedSnapshots.has(draft as HostGraphPolicySnapshot)) {
		return draft as HostGraphPolicySnapshot
	}
	return freezePrekeyedHostGraphPolicy({
		autoStart: { kind: 'raw', values: draft.autoStart },
		forks: { kind: 'raw', values: draft.forks },
		providerDefaults: { kind: 'raw', values: draft.providerDefaults },
		dependencyOverrides: { kind: 'raw', values: draft.dependencyOverrides },
	})
}

/** @internal Freeze a policy snapshot using already-computed canonical keys where available. */
export function freezePrekeyedHostGraphPolicy(
	columns: PrekeyedHostGraphPolicyColumns,
): HostGraphPolicySnapshot {
	const memo = new FreezeMemo()
	const snapshot: HostGraphPolicySnapshot = Object.freeze({
		autoStart: freezeColumn(
			columns.autoStart,
			(node) => memo.node(node),
			(node) => pluginNodeIndexKey(node),
		),
		forks: freezeColumn(
			columns.forks,
			(node) => memo.node(node),
			(node) => pluginNodeIndexKey(node),
		),
		providerDefaults: freezeColumn(
			columns.providerDefaults,
			(entry) => memo.providerDefault(entry),
			(entry) => pluginDefinitionIndexKey(entry.token),
		),
		dependencyOverrides: freezeColumn(
			columns.dependencyOverrides,
			(entry) => memo.dependencyOverride(entry),
			(entry) => overrideIndexKey(entry.consumer, entry.requirement),
		),
	})
	trustedSnapshots.add(snapshot)
	return snapshot
}

function freezeColumn<T>(
	column: PrekeyedPolicyColumn<T>,
	freezeItem: (value: T) => T,
	keyOf: (value: T) => string,
): readonly T[] {
	if (column.kind === 'reuse') return column.value
	const values = column.values
	const length = values.length
	if (length === 0) return EMPTY_FROZEN_ARRAY as readonly T[]
	if (column.kind === 'keyed') {
		const ordered = column.sorted ? values : sortByPrecomputedKeys(values, column.keys)
		const frozen = Array<T>(length)
		for (let i = 0; i < length; i++) frozen[i] = freezeItem(ordered[i]!)
		return Object.freeze(frozen)
	}
	const keys = Array<string>(length)
	for (let i = 0; i < length; i++) keys[i] = keyOf(values[i]!)
	const ordered = sortByPrecomputedKeys(values, keys)
	const frozen = Array<T>(length)
	for (let i = 0; i < length; i++) frozen[i] = freezeItem(ordered[i]!)
	return Object.freeze(frozen)
}

const EMPTY_FROZEN_ARRAY: readonly never[] = Object.freeze([] as never[])

function overrideIndexKey(
	consumer: PluginNodeAddress,
	requirement: PluginDefinitionAddress,
): string {
	return `${pluginNodeIndexKey(consumer)}:${pluginDefinitionIndexKey(requirement)}`
}

function sortByPrecomputedKeys<T>(values: readonly T[], keys: readonly string[]): readonly T[] {
	const length = values.length
	if (length <= 1) return values
	let sorted = true
	for (let i = 1; i < length; i++) {
		if (keys[i - 1]! > keys[i]!) {
			sorted = false
			break
		}
	}
	if (sorted) return values
	const indices = Array<number>(length)
	for (let i = 0; i < length; i++) indices[i] = i
	indices.sort((left, right) => {
		const leftKey = keys[left]!
		const rightKey = keys[right]!
		return leftKey === rightKey ? left - right : leftKey < rightKey ? -1 : 1
	})
	const out = Array<T>(length)
	for (let i = 0; i < length; i++) out[i] = values[indices[i]!]!
	return out
}
