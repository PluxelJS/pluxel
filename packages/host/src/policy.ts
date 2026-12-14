import type { HostInputMode } from './input-mode'
import type {
	PluginDefinitionAddress,
	PluginForkNodeAddress,
	PluginNodeAddress,
	CoreExecutionConfig,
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
