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

/** @internal Deep-freezes already-admitted state and imposes canonical serialization order. */
export function freezeTrustedHostGraphPolicy(
	draft: HostGraphPolicyDraft | HostGraphPolicySnapshot,
): HostGraphPolicySnapshot {
	const snapshot: HostGraphPolicySnapshot = Object.freeze({
		autoStart: Object.freeze(sortByKey(draft.autoStart.map(freezeNodeAddress), pluginNodeIndexKey)),
		forks: Object.freeze(
			sortByKey(
				draft.forks.map((node) => freezeNodeAddress(node)),
				pluginNodeIndexKey,
			),
		),
		providerDefaults: Object.freeze(
			sortByKey(
				draft.providerDefaults.map((entry) =>
					Object.freeze({
						token: freezeDefinitionAddress(entry.token),
						provider: freezeNodeAddress(entry.provider),
					}),
				),
				(entry) => pluginDefinitionIndexKey(entry.token),
			),
		),
		dependencyOverrides: Object.freeze(
			sortByKey(
				draft.dependencyOverrides.map((entry) =>
					Object.freeze({
						consumer: freezeNodeAddress(entry.consumer),
						requirement: freezeDefinitionAddress(entry.requirement),
						provider: freezeNodeAddress(entry.provider),
					}),
				),
				(entry) => overrideIndexKey(entry.consumer, entry.requirement),
			),
		),
	})

	return snapshot
}

function overrideIndexKey(
	consumer: PluginNodeAddress,
	requirement: PluginDefinitionAddress,
): string {
	return `${pluginNodeIndexKey(consumer)}:${pluginDefinitionIndexKey(requirement)}`
}

function sortByKey<T>(values: T[], keyOf: (value: T) => string): T[] {
	return values
		.map((value, order) => ({ value, key: keyOf(value), order }))
		.sort((left, right) =>
			left.key === right.key ? left.order - right.order : left.key < right.key ? -1 : 1,
		)
		.map(({ value }) => value)
}

function freezeDefinitionAddress(definition: PluginDefinitionAddress): PluginDefinitionAddress {
	const entry = Object.freeze({ ...definition.entry })
	return Object.freeze({
		entry,
		exportName: definition.exportName,
	}) as PluginDefinitionAddress
}

function freezeNodeAddress(node: PluginForkNodeAddress): PluginForkNodeAddress
function freezeNodeAddress(node: PluginNodeAddress): PluginNodeAddress
function freezeNodeAddress(node: PluginNodeAddress): PluginNodeAddress {
	return Object.freeze(
		node.variant === 'default'
			? { definition: freezeDefinitionAddress(node.definition), variant: 'default' as const }
			: {
					definition: freezeDefinitionAddress(node.definition),
					variant: 'fork' as const,
					forkId: node.forkId,
				},
	)
}
