import { readFile } from 'node:fs/promises'
import { snapshotCoreFacilitiesConfig } from '@pluxel/core/host'
import { createHostFromOptions, type HostOptions, type PluginHost } from './host'

/** Prepare a Node Host with ZenFS. Plugin generations start through host.start(). */
export function createHost(options: HostOptions): Promise<PluginHost> {
	return createHostFromOptions(options, snapshotCoreFacilitiesConfig, readFile)
}

export type { HostOptions, HostApplication, PluginHost } from './host'
export type { HostStartInputs } from './application'
export {
	HostPolicyPersistenceError,
	PluginGraphRejectedError,
	PluginRestartUnavailableError,
	PluginStartUnavailableError,
	type PluginApplyReport,
} from './coordinator'
export {
	PluginCatalogError,
	type PluginCatalogErrorCode,
	type PluginCatalogSnapshot,
	type PluginControlMetadata,
	type PluginControlMaterial,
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
	HostGlobalPolicyField,
	HostNodePolicyTarget,
	HostNodePolicyMode,
	HostAutoStartChoice,
	HostForkChoice,
	HostDependencyOverrideChoice,
	HostPolicyValues,
	HostPolicyField,
	HostPolicyModes,
	HostExecutionPolicy,
	HostExecutionPolicyField,
} from './policy'
export type { HostInputMode } from './input-mode'
export type { HostPersistenceResult, HostPersistenceRetention } from './persistence'
export type { HostConfigOptions, ConfigInputPatch } from './config-records'
export type {
	HostPluginDeclaration,
	HostPluginNodesDeclaration,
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
	HostPluginConfig,
	HostConfigState,
	HostConfigReloadOptions,
	HostConfigReloadResult,
	HostPendingDeployment,
	HostConfigInputSnapshot,
	HostPluginConfigResult,
	HostPluginConfigResultOk,
	HostPluginConfigResultErr,
} from './config'
export type { HostDocumentProvider, HostDocumentStorage } from '@pluxel/core/host'
export { DeploymentRevisionConflict, type HostDocumentOptions } from './document-storage'
export { DeploymentDocumentError } from './deployment-document'
export type { ConfigRevisionNotice, HostConfigSource } from './config-store'
export type { HostPolicySnapshot, HostNodePolicySelection } from './state-store'
export type { HostPolicy, HostPolicyResult } from './policy-management'

export type {
	HostPluginControlSnapshot,
	HostPluginStatusSnapshot,
	HostPluginStatusOverview,
	HostPluginStatusIssue,
	HostPluginReconciliationCode,
	PluginRecentUpdateRead,
} from './status'
export type {
	HostForkEnsureOptions,
	HostForkEnsureResult,
	HostForkRemoveOptions,
	HostForkRemoveResult,
} from './forks'
export type { HostVaultInventory, HostVaultInventoryStatus } from './vault-inventory'
export { HostPolicyMutationRejectedError, type HostPolicyMutationRejection } from './mutation'

export type { HostOperationOptions } from './coordinator'

export {
	defineHostApplication,
	type NodeApplication,
	startHost,
	runHostApplication,
	resolveHostApplication,
	prepareHostApplication,
	type HostStartupContext,
	type ResolvedHostApplication,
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
	fromSecret,
	plugin,
	InputBindingError,
	type EnvInputFormat,
	type EnvValueRef,
	type FileInputFormat,
	type FileTextOptions,
	type FileStructuredOptions,
	type FileValueRef,
	type SecretValueRef,
	type HostConfigDeclaration,
	type ConfigDeclarationInput,
	type HostPluginNodeOptionsFor,
	type PortablePluginNodeOptionsFor,
} from './bindings'

export type { HostConfigSecret } from '@pluxel/core/internal'
