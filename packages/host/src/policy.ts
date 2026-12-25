import type { HostInputMode } from './input-mode'
import type {
	PluginDefaultNodeAddress,
	PluginDefaultNodeTarget,
	PluginDefinitionAddress,
	PluginDefinitionTarget,
	PluginForkNodeAddress,
	PluginForkNodeTarget,
	PluginNodeAddress,
	PluginNodeTarget,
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
export type HostAutoStartChoiceInput = Readonly<{ node: PluginNodeTarget; autoStart: boolean }>
export type HostForkChoice = Readonly<{ node: PluginForkNodeAddress; deploy: boolean }>
export type HostForkChoiceInput = Readonly<{ node: PluginForkNodeTarget; deploy: boolean }>
export type HostDependencyOverrideChoice = Readonly<
	Omit<HostDependencyOverride, 'provider'> & {
		provider: PluginNodeAddress | null
	}
>
export type HostDependencyOverrideInput = Readonly<{
	consumer: PluginNodeTarget
	token: PluginDefinitionTarget
	provider: PluginNodeTarget | null
}>
export type HostProviderDefaultInput = Readonly<{
	token: PluginDefinitionTarget
	provider: PluginDefaultNodeTarget
}>

export type HostNodePolicyTarget =
	| Readonly<{ field: 'autoStart'; node: PluginNodeAddress }>
	| Readonly<{ field: 'forks'; node: PluginForkNodeAddress }>
	| Readonly<{
			field: 'dependencyOverrides'
			consumer: PluginNodeAddress
			token: PluginDefinitionAddress
	  }>
export type HostNodePolicyTargetInput =
	| Readonly<{ field: 'autoStart'; node: PluginNodeTarget }>
	| Readonly<{ field: 'forks'; node: PluginForkNodeTarget }>
	| Readonly<{
			field: 'dependencyOverrides'
			consumer: PluginNodeTarget
			token: PluginDefinitionTarget
	  }>
export type HostPolicyResetTarget = HostGlobalPolicyField | HostNodePolicyTarget
export type HostPolicyResetTargetInput = HostGlobalPolicyField | HostNodePolicyTargetInput

/** Explicit, sparse saved choices. Empty node arrays provide no keys. */
export type HostPolicyInput = Readonly<
	Partial<Pick<HostPolicyValues, HostGlobalPolicyField>> & {
		autoStart?: readonly HostAutoStartChoice[]
		forks?: readonly HostForkChoice[]
		dependencyOverrides?: readonly HostDependencyOverrideChoice[]
	}
>
export type HostPolicyPatch = Readonly<
	Partial<HostExecutionPolicy> & {
		providerDefaults?: readonly HostProviderDefaultInput[]
		autoStart?: readonly HostAutoStartChoiceInput[]
		forks?: readonly HostForkChoiceInput[]
		dependencyOverrides?: readonly HostDependencyOverrideInput[]
		reset?: readonly HostPolicyResetTargetInput[]
	}
>
export type HostPolicyModes = Readonly<Partial<Record<HostPolicyField, HostInputMode>>>
export type HostPolicyOptions = Readonly<
	CoreExecutionConfig & {
		/**
		 * Default `autoStart` applied during declaration snapshotting to entries in `plugins`
		 * that omit explicit `autoStart` and do not set `deploy: false`.
		 * Does not affect dynamically discovered `sources` or `externalPlugins`, and is not a persisted policy field.
		 * @defaultValue false
		 */
		defaultAutoStart?: boolean
		mode?: HostInputMode
		modes?: HostPolicyModes
		providerDefaults?: readonly HostProviderDefaultInput[]
	}
>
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

export type HostForkPolicy = PluginForkNodeAddress

export type HostProviderDefault = Readonly<{
	token: PluginDefinitionAddress
	provider: PluginDefaultNodeAddress
}>

export type HostDependencyOverride = Readonly<{
	consumer: PluginNodeAddress
	token: PluginDefinitionAddress
	provider: PluginNodeAddress
}>
