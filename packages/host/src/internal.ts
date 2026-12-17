export { parseDeploymentDocument } from './deployment-document'
export * from './catalog'
export * from './control-manifest'
export * from './coordinator'
export * from './mutation'
export * from './reconcile'
export * from './state'
export * from './policy'
export { hostGraphPolicyEqual } from './policy-equality'
export {
	installHostControlPreparation,
	prepareHostControls,
	installPluginHostCoordinator,
	requirePluginHostCoordinator,
	requireHostPolicyStore,
} from './install'
export * from './driver'
export {
	installPluginSources,
	snapshotPluginSource,
	pluginSourceCovers,
	pluginSourceKey,
	pluginSourceMatcher,
} from './source-contract'
export { discoverPluginSources, resolvePluginSourcePath } from './source-discovery'
export { collectPluginModuleExports } from './module'

export {
	planHostServices,
	prepareHostServices,
	createHostServiceLifecycle,
	markControlConsumerService,
	hasControlConsumerService,
} from './services'
export {
	lookupPluginConfig,
	pluginConfigGet,
	pluginConfigValidate,
	pluginConfigPatch,
	pluginConfigApply,
	observePluginConfig,
	type ConfigRevisionNotice,
	pluginConfigReset,
	readHostConfigState,
	previewPendingDeployment,
	reloadSavedConfig,
} from './config'
export { HostConfigStore } from './config-store'
export {
	HostPolicyStore,
	assertPolicyGraphReferences,
	HostPolicyRevisionConflictError,
	HostPolicyReadOnlyError,
} from './state-store'
export type { HostPolicySnapshot } from './state-store'
export { createHostPolicy } from './policy-management'
export { mergeConfigRecords, type ConfigInputPatch } from './config-records'
export { inputRef, inputRefKind } from './input-refs'

export * from './state-helpers'
export * from './diagnostics'
export * from './status'

export {
	ensureFork,
	removeFork,
	type HostForkEnsureResult,
	type HostForkRemoveResult,
} from './forks'

export { createResolvedHost } from './host'
export {
	snapshotHostPolicy,
	canonicalHostPolicyInput,
	canonicalHostPolicyPatch,
	nodePolicyKey,
} from './policy-input'

export * from './recent-update'

export {
	describeDeploymentReloadFailure,
	projectDeploymentReload,
	projectPluginApplyReport,
	projectPluginConfigResult,
	projectHostPolicyResult,
	type DeploymentReloadSnapshot,
	type DeploymentReloadFailure,
} from './apply-report'

export { setHostCatalogProvenance } from './catalog-provenance'

export {
	hostSharedPackages,
	resolveNativeImport,
	installedPackageFacts,
	assertSharedPackageVersion,
	importPackageName,
} from './shared-packages'
export {
	readLoadedPluginModule,
	readLoadedApplicationControl,
	loadLoadedApplicationServiceControls,
	recordLoadedPluginModule,
	recordLoadedHostApplication,
	bindViteApplication,
	readViteAssembly,
	readLoadedHostApplicationModule,
} from './loaded-modules'
export { hasBoundConfig } from './input-bindings'
export { startHostApplication } from './application-start'
export {
	resolveHostApplication,
	prepareHostApplication,
	type HostStartupInput,
	type ResolvedHostApplication,
} from './node-application'

export { setServiceControlMaterial, type ServiceControlMaterial } from './service-control'

export { loadNativeHostServiceControls } from './control-material.node'
