import { readFile } from 'node:fs/promises'
import { snapshotCoreFacilitiesConfig } from '@pluxel/core/host'
import { createHostFromOptions, type HostOptions, type PluginHost } from './host'

/** Prepare a Node Host with ZenFS. Plugin generations start through host.start(). */
export function createHost(options: HostOptions): Promise<PluginHost> {
	return createHostFromOptions(options, snapshotCoreFacilitiesConfig, readFile)
}

export type { HostOptions, HostApplication, PluginHost } from './host'
export type { HostStartInputs } from './application'
export type { HostEnvironmentVariables } from './environment'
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
export type { PluginReconciliationIssue } from './reconcile'
export type { HostInputMode } from './input-mode'
export type { HostPersistenceResult, HostPersistenceRetention } from './persistence'
export type { HostConfigOptions } from './config-records'
export type {
	HostPluginDeclaration,
	HostExternalPluginDeclaration,
	HostPluginNodeOptions,
} from './node-declarations'
export type { PluginSource } from './sources'

export {
	defineHostService,
	HostServicePlanError,
	type HostService,
	type HostServiceDependencies,
} from './services'
export { ConfigMutationRejectedError } from './mutation'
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
export type { HostDocumentProvider, HostDocumentStorage } from '@pluxel/core/host'
export { DeploymentRevisionConflict, type HostDocumentOptions } from './document-storage'
export { DeploymentDocumentError, type DeploymentObservation } from './deployment-document'
export type { HostConfigSource } from './config-store'
export type { HostPolicySnapshot, HostNodePolicySelection } from './state-store'
export type { HostPolicy, HostPolicyResult } from './policy-management'

export type {
	HostPluginControlSnapshot,
	HostPluginStatusSnapshot,
	HostPluginStatusOverview,
	HostPluginStatusIssue,
	HostPluginReconciliationCode,
} from './status'
export type {
	HostForkEnsureOptions,
	HostForkEnsureResult,
	HostForkRemoveOptions,
	HostForkRemoveResult,
} from './forks'
export type { HostVaultInventory, HostVaultInventoryStatus } from './vault-inventory'
export { HostPolicyMutationRejectedError, type HostPolicyMutationRejection } from './mutation'

export {
	defineApplication,
	type HostApplicationFactory,
	type StartHostOptions,
	type RunHostApplicationOptions,
	startHost,
	runHostApplication,
	type HostStartupContext,
	type HostStartupInput,
} from './node-application'
export { HostApplicationStartupError, type HostApplicationStartup } from './application-start'

export type {
	DeploymentReloadFailure,
	DeploymentReloadSnapshot,
	PluginApplyReportSnapshot,
	PluginApplyCommitSummary,
	PluginApplyLifecycleIssue,
	PluginApplyLifecycleErrorInfo,
} from './apply-report'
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
	fromEnv,
	fromFile,
	inlineSecret,
	plugin,
	InputBindingError,
	type EnvInputFormat,
	type EnvOptions,
	type EnvValueRef,
	type FileInputFormat,
	type FileOptions,
	type FileTextOptions,
	type FileStructuredOptions,
	type FileValueRef,
	type SecretValueRef,
	type HostConfigDeclaration,
	type ConfigDeclarationInput,
	type HostPluginNodeOptionsFor,
	type PortablePluginNodeOptionsFor,
} from './bindings'
