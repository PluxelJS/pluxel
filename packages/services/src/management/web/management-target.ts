import type {
	HostConfigState,
	HostPendingDeployment,
	HostPolicyPatch,
	HostPolicyResetTarget,
} from '@pluxel/host'
import { type RuntimeUpdateSnapshot } from '@pluxel/host/internal/protocol'
import {
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { type RpcTarget } from 'capnweb'
import type { ConfigWireInput, ConfigWireResult } from './config-wire'
import {
	type SecurityAuditEvent,
	type SecurityOverview,
	type VaultProvisionWireChange,
} from './security'
import {
	type LogFilter,
	type LogRangeResult,
	type LogStreamMeta,
} from '@pluxel/core/logging/protocol'
import {
	type ManagedInputMutationOptions,
	type ForkMutationOptions,
	type ConfigPresentationResult,
	type DeploymentReloadResult,
	type PolicyResult,
	type EnsureForkResult,
	type LoggingHandleApi,
	type OutboundHttpHandleApi,
	type OutboundHttpSaveResult,
	type OutboundHttpSettings,
	type PluginDependencyGraphSnapshot,
	type PluginConsumerRequirementsInspectionResult,
	type PluginDependencyMutationResult,
	type PluginProviderPolicyInspectionResult,
	type PluginCatalogLayoutInput,
	type PluginCatalogLayoutMutationResult,
	type PluginCatalogSnapshot,
	type PluginAutoStartBatchItem,
	type PluginControlBatchResult,
	type PluginLifecycleCommandBatchItem,
	type PluginStatusQueryResult,
	type RemoveForkResult,
	type RuntimeMeta,
	type VaultKeyPair,
} from './protocol'
import type { VaultAdminState } from '@pluxel/core/vault'
import type {
	PluginControlManifestIndex,
	PluginControlManifestRequest,
	PluginControlFileRequest,
	PluginControlFileChunk,
} from '@pluxel/host/internal/agent/runtime'
import type { ScriptControlResponse } from '@pluxel/host/internal/agent/transport'

export type RuntimeLogStreamsIndex = Readonly<{ streams: readonly LogStreamMeta[] }>

export type RuntimeLogRangeQuery = Readonly<{
	epoch: number
	/** Omit to read the most recent matching records. */
	fromSeq?: string
	limit?: number
	filter?: LogFilter
}>

export type RuntimeLogFollowInput = Readonly<{
	streamId: string
	filter?: LogFilter
}>

export type RuntimeLogObserver = (event: unknown) => Promise<void>

export type RuntimeOutboundHttpSaveDto =
	| Readonly<{ ok: true; value: OutboundHttpSaveResult }>
	| Readonly<{ ok: false; code: 'revision_conflict' | 'management_disabled'; error: string }>

/** Disposal is the only cancellation operation for a live Management subscription. */
export interface RuntimeSubscriptionTarget extends RpcTarget {}

/**
 * Authenticated, connection-bound Management capability for the current protocol major.
 * DTO methods return validated data snapshots. Large config DTOs travel as bounded byte streams.
 * Subscription methods return owned resources.
 */
export interface RuntimeManagementTarget extends RpcTarget {
	describeDto: () => RuntimeMeta | Promise<RuntimeMeta>
	runtimeUpdateDto: () => RuntimeUpdateSnapshot | null
	followRuntimeUpdates: (
		observer: (snapshot: unknown) => Promise<void>,
	) => RuntimeSubscriptionTarget
	pluginCatalogDto: () => Promise<PluginCatalogSnapshot>
	pluginControlManifestDto: (
		input?: PluginControlManifestRequest,
	) => Promise<ScriptControlResponse<PluginControlManifestIndex>>
	pluginControlFileDto: (
		input: PluginControlFileRequest,
	) => ScriptControlResponse<PluginControlFileChunk>
	updatePluginCatalogLayoutDto: (
		input: PluginCatalogLayoutInput,
	) => Promise<PluginCatalogLayoutMutationResult>
	pluginStatusDto: (owner: PluginNodeAddress) => Promise<PluginStatusQueryResult>
	pluginConfigPresentationDto: (
		owner: PluginNodeAddress,
		locale?: string,
	) => Promise<ConfigPresentationResult>
	deploymentStatusDto: (owner?: PluginNodeAddress) => HostConfigState
	previewPendingDeploymentDto: () => Promise<HostPendingDeployment | null>
	reloadDeploymentDto: (expectedRevision: string) => Promise<DeploymentReloadResult>
	hostPolicyDto: () => Promise<PolicyResult>
	validateHostPolicyDto: (values: HostPolicyPatch) => Promise<PolicyResult>
	patchHostPolicyDto: (
		values: HostPolicyPatch,
		options?: ManagedInputMutationOptions,
	) => Promise<PolicyResult>
	resetHostPolicyDto: (
		targets?: readonly HostPolicyResetTarget[],
		options?: ManagedInputMutationOptions,
	) => Promise<PolicyResult>
	pluginConfigDto: (owner: PluginNodeAddress) => Promise<ConfigWireResult>
	followPluginConfig: (
		owner: PluginNodeAddress,
		observer: (notice: unknown) => Promise<void>,
	) => RuntimeSubscriptionTarget
	applyPluginConfigDto: (
		owner: PluginNodeAddress,
		expectedDesiredRevision: number,
	) => Promise<ConfigWireResult>
	patchPluginConfigDto: (
		owner: PluginNodeAddress,
		patch: ConfigWireInput,
		options?: ManagedInputMutationOptions,
	) => Promise<ConfigWireResult>
	validatePluginConfigDto: (
		owner: PluginNodeAddress,
		patch: ConfigWireInput,
		options?: ManagedInputMutationOptions,
	) => Promise<ConfigWireResult>
	resetPluginConfigDto: (
		owner: PluginNodeAddress,
		paths?: readonly (readonly string[])[],
		options?: ManagedInputMutationOptions,
	) => Promise<ConfigWireResult>
	patchPluginConfigFieldDto: (
		owner: PluginNodeAddress,
		input: ConfigWireInput,
		options?: ManagedInputMutationOptions,
	) => Promise<ConfigWireResult>
	pluginDependencyGraphDto: () => Promise<PluginDependencyGraphSnapshot>
	inspectPluginConsumerRequirementsDto: (
		consumer: PluginNodeAddress,
	) => Promise<PluginConsumerRequirementsInspectionResult>
	setPluginConsumerOverrideDto: (
		input: {
			consumer: PluginNodeAddress
			requirement: PluginDefinitionAddress
			provider: PluginNodeAddress | null
		},
		options?: ManagedInputMutationOptions,
	) => Promise<PluginDependencyMutationResult>
	inspectPluginProviderPolicyDto: (
		policyOwner: PluginNodeAddress,
	) => Promise<PluginProviderPolicyInspectionResult>
	setPluginProviderPolicyDefaultDto: (
		input: {
			policyOwner: PluginNodeAddress
			provider: PluginNodeAddress | null
		},
		options?: ManagedInputMutationOptions,
	) => Promise<PluginDependencyMutationResult>
	ensurePluginForkDto: (
		input: {
			fork: PluginForkNodeAddress
			autoStart?: boolean
			config?: ConfigWireInput
			selectFor?: {
				consumer: PluginNodeAddress
				requirement: PluginDefinitionAddress
			}
		},
		options?: ForkMutationOptions,
	) => Promise<EnsureForkResult>
	removePluginForkDto: (
		fork: PluginForkNodeAddress,
		options?: ForkMutationOptions,
	) => Promise<RemoveForkResult>
	setPluginAutoStartDto: (
		items: PluginAutoStartBatchItem[],
		options?: ManagedInputMutationOptions,
	) => Promise<PluginControlBatchResult>
	applyPluginLifecycleCommandsDto: (
		items: PluginLifecycleCommandBatchItem[],
	) => Promise<PluginControlBatchResult>

	getLogPolicyDto: LoggingHandleApi['getPolicy']
	replaceLogPolicyDto: LoggingHandleApi['replacePolicy']
	setDefaultLogLevelDto: LoggingHandleApi['setDefaultLevel']
	setPluginLogLevelDto: LoggingHandleApi['setPluginLevel']
	clearPluginLogLevelDto: LoggingHandleApi['clearPluginLevel']
	resetLogPolicyDto: LoggingHandleApi['resetPolicy']
	getOutboundHttpDto: OutboundHttpHandleApi['get']
	saveOutboundHttpDto: (
		owner: PluginNodeAddress | null,
		expectedRevision: number,
		settings: OutboundHttpSettings | null,
	) => Promise<RuntimeOutboundHttpSaveDto>
	logStreamsDto: () => RuntimeLogStreamsIndex | Promise<RuntimeLogStreamsIndex>
	logMetaDto: (streamId: unknown) => LogStreamMeta | Promise<LogStreamMeta>
	logRangeDto: (streamId: unknown, query: unknown) => LogRangeResult | Promise<LogRangeResult>
	followLogs: (
		input: unknown,
		observer: RuntimeLogObserver,
	) => RuntimeSubscriptionTarget | Promise<RuntimeSubscriptionTarget>

	securityOverviewDto: () => SecurityOverview | Promise<SecurityOverview>
	securityEventsDto: (
		limit?: unknown,
	) => readonly SecurityAuditEvent[] | Promise<readonly SecurityAuditEvent[]>
	vaultScopesDto: () => Promise<readonly import('@pluxel/core/vault').VaultScopeUsage[]>
	vaultMetadataDto: (
		scope: import('@pluxel/core/vault').VaultMetadataScope,
		options?: Omit<import('@pluxel/core/vault').VaultListOptions, 'signal'>,
	) => Promise<import('@pluxel/core/vault').VaultMetadata>
	vaultUnlockDto: (identity?: string) => VaultAdminState | Promise<VaultAdminState>
	vaultEnsureHostKeyDto: () =>
		| Readonly<{ publicKey: string }>
		| Promise<Readonly<{ publicKey: string }>>
	vaultGenerateDeployKeyDto: () => VaultKeyPair | Promise<VaultKeyPair>
	vaultSetDeployRecipientsDto: (publicKeys: unknown) => VaultAdminState | Promise<VaultAdminState>
	vaultRotateDataKeyDto: () => Promise<VaultAdminState>
	vaultRotateHostKeyDto: () => Promise<VaultAdminState>
	vaultProvision: (change: VaultProvisionWireChange) => Promise<void>
}
