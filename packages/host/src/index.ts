import { readFile } from 'node:fs/promises'
import type { EmbeddedApplication } from './application'
import { startEmbeddedApplication, type HostInputs } from './embedded-application'
import { snapshotCoreFacilitiesConfig } from '@pluxel/core/host'
import { createHostFromOptions, type HostOptions, type PluginHost } from './host'

/** Prepare a Node Host with ZenFS. Plugin generations start through host.start(). */
export function createHost(options: HostOptions): Promise<PluginHost> {
	return createHostFromOptions(options, snapshotCoreFacilitiesConfig, readFile)
}

/** Start and accept an isolated root from reusable declarations. The caller owns its lifetime. */
export function startHost(
	application: EmbeddedApplication<HostOptions['coreConfig'], boolean>,
	input?: HostInputs,
): Promise<PluginHost> {
	return startEmbeddedApplication(application, snapshotCoreFacilitiesConfig, input, readFile)
}

export type { HostOptions, HostApplication, PluginHost } from './host'
export {
	HostStatePersistenceError,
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
	HostStateSnapshot,
	HostForkState,
	HostProviderDefaultState,
	HostDependencyOverrideState,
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
	HostConfigMutation,
	HostConfigInputSnapshot,
	HostPluginConfigResult,
	HostPluginConfigResultOk,
	HostPluginConfigResultErr,
} from './config'
export type { HostDocumentStorage, HostDocumentOptions } from './document-storage'
export type { HostConfigSource } from './config-store'
export type { HostStateConfigurationSnapshot, HostNodePolicySelection } from './state-store'
export type { HostPolicy, HostPolicyResult } from './policy-management'

export type {
	HostPluginStatusSnapshot,
	HostPluginStatusOverview,
	HostPluginStatusIssue,
} from './status'
export type { ForkEnsureResult, ForkRemoveResult } from './forks'
export { HostStateMutationRejectedError } from './mutation'

export type { HostOperationOptions } from './coordinator'

export {
	defineHostApplication,
	type HostApplicationFactory,
	runHostApplication,
	resolveHostApplication,
	prepareHostApplication,
	type HostStartupContext,
	type ResolvedHostApplication,
} from './node-application'
export { HostApplicationStartupError, type HostApplicationStartup } from './application-start'

export type {
	PluginApplyReportSnapshot,
	PluginApplyCommitSummary,
	PluginApplyLifecycleIssue,
	PluginApplyLifecycleErrorInfo,
} from './apply-report'
export type { RuntimeUpdateSnapshot } from './execution'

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
