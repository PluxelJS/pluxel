import type { HostStartInputs, PortableApplicationFactory } from './application'
import { startEmbeddedApplication } from './embedded-application'
import { snapshotZenFsCoreFacilitiesConfig } from '@pluxel/core/internal/zenfs'
import { createHostFromOptions, type HostOptions, type PluginHost } from './host'

export type EmbeddedHostOptions = HostOptions<false>

/** Prepare an application-owned Host with ZenFS and the host environment’s Fetch transport. */
export function createEmbeddedHost(options: EmbeddedHostOptions): Promise<PluginHost> {
	return createHostFromOptions(options, snapshotZenFsCoreFacilitiesConfig)
}

/** Start and accept an isolated root from reusable declarations. The caller owns its lifetime. */
export function startEmbeddedHost(
	application: PortableApplicationFactory<EmbeddedHostOptions['coreConfig']>,
	input?: HostStartInputs,
): Promise<PluginHost> {
	return startEmbeddedApplication(application, snapshotZenFsCoreFacilitiesConfig, input)
}

export type { PluginHost } from './host'
export {
	defineHostService,
	HostServicePlanError,
	type HostService,
	type HostServiceDependencies,
} from './services'
export { HostApplicationStartupError, type HostApplicationStartup } from './application-start'
export {
	HostPolicyPersistenceError,
	PluginGraphRejectedError,
	PluginRestartUnavailableError,
	PluginStartUnavailableError,
	type HostOperationOptions,
	type PluginApplyReport,
} from './coordinator'
export {
	PluginCatalogError,
	type PluginCatalogErrorCode,
	type PluginCatalogSnapshot,
} from './catalog'
export type {
	HostPluginControlSnapshot,
	HostPluginStatusOverview,
	HostPluginStatusSnapshot,
	HostPluginStatusIssue,
	HostPluginReconciliationCode,
} from './status'
export type {
	HostDeployment,
	HostPluginConfig,
	HostConfigState,
	HostConfigReloadOptions,
	HostConfigReloadApplication,
	HostConfigReloadResult,
	HostPendingDeployment,
	HostConfigInputSnapshot,
	HostConfigSecret,
	HostPluginConfigResult,
	HostPluginConfigResultOk,
	HostPluginConfigResultErr,
	ConfigAdoptionSource,
} from './config'
export type { HostConfigOptions } from './config-records'
export type { HostConfigSource } from './config-store'
export type {
	HostGraphPolicySnapshot,
	HostForkPolicy,
	HostProviderDefault,
	HostDependencyOverride,
	HostPolicyOptions,
	HostPolicyInput,
	HostPolicyPatch,
	HostPolicyResetTarget,
	HostPolicyResetTargetInput,
	HostGlobalPolicyField,
	HostNodePolicyTarget,
	HostNodePolicyTargetInput,
	HostNodePolicyMode,
	HostAutoStartChoice,
	HostAutoStartChoiceInput,
	HostForkChoice,
	HostForkChoiceInput,
	HostProviderDefaultInput,
	HostDependencyOverrideChoice,
	HostDependencyOverrideInput,
	HostPolicyValues,
	HostPolicyField,
	HostPolicyModes,
	HostExecutionPolicy,
	HostExecutionPolicyField,
} from './policy'
export type { HostPolicySnapshot, HostNodePolicySelection } from './state-store'
export type { HostPolicy, HostPolicyResult } from './policy-management'
export type {
	HostForkEnsureOptions,
	HostForkEnsureResult,
	HostForkRemoveOptions,
	HostForkRemoveResult,
} from './forks'
export {
	ConfigMutationRejectedError,
	HostPolicyMutationRejectedError,
	type HostPolicyMutationRejection,
} from './mutation'
export type { PluginReconciliationIssue } from './reconcile'
export type { HostVaultInventory, HostVaultInventoryStatus } from './vault-inventory'
export type { HostInputMode } from './input-mode'
export type { HostPersistenceResult, HostPersistenceRetention } from './persistence'
export type { HostDocumentProvider, HostDocumentStorage } from '@pluxel/core/host'
export { DeploymentRevisionConflict, type HostDocumentOptions } from './document-storage'
export { DeploymentDocumentError, type DeploymentObservation } from './deployment-document'
export type {
	PluginArtifactSnapshot,
	PluginExecutionSnapshot,
	PluginRecentUpdateSnapshot,
	PluginUpdateBatchSnapshot,
	PluginUpdateLifecycleIssue,
	RuntimeUpdateError,
	RuntimeUpdateSnapshot,
} from './execution'

export {
	defineApplication,
	plugin,
	type ApplicationEnvironment,
	type PortableApplication,
	type PortableApplicationFactory,
	type HostStartInputs,
	type HostEnvironmentVariables,
	type HostPluginDeclaration,
	type HostExternalPluginDeclaration,
	type HostPluginNodeOptions,
	type PortablePluginNodeOptionsFor,
	type HostConfigDeclaration,
	type ConfigDeclarationInput,
	type EnvInputFormat,
	type EnvOptions,
	type EnvValueRef,
	type SecretValueRef,
	fromEnv,
	inlineSecret,
	InputBindingError,
} from './application'
