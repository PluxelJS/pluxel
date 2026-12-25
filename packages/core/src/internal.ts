export {
	admitOwnerInvocation,
	assertOwnerInvocationOpen,
	closeOwnerInvocations,
	ownerInvocationLifetime,
	ownerInvocationSignal,
	ownerLifetimeSignal,
	releaseOwnerInvocation,
	type OwnerInvocationLifetime,
} from './internal/owner-invocations'

export { PluginSlotRegistry } from './plugins/runtime/identity'
export {
	isCallContextKey,
	readCallContextEntry,
	type CallContextValue,
} from './internal/call-context'
export {
	assertPrebuildId,
	createPrebuildReader,
	isPrebuildKey,
	snapshotPrebuildEntries,
	snapshotRawPrebuildRecord,
	__bindApplicationPrebuild,
	__decodePrebuildPayload,
	__readApplicationPrebuild,
	type EncodedPrebuildPayload,
	type PrebuildRawSource,
} from './internal/prebuild'
export { DEFAULT_HOST_RUNTIME, parseHostRuntime } from './plugin-targets'
export {
	CorePluginGraphVerificationError,
	PluginService,
	type CommittedPluginDependencyAdjacency,
	type CommittedPluginDependencyEdge,
} from './plugins/runtime/PluginService'
export {
	notifyRunningPluginConfigUpdate,
	type PluginConfigNotificationResult,
} from './plugins/runtime/plugin-service/ConfigUpdate'
export type { PreparedRuntimeUpdateCommitOptions } from './plugins/runtime/plugin-service/RuntimeUpdateTransaction'
export type {
	CoreCommitPublication,
	CoreGenerationFinalization,
	CoreGenerationRejection,
	CoreGenerationSettlement,
	CorePluginLifecycleHooks,
	CorePluginLifecycleOperation,
} from './plugins/runtime/plugin-service/HostLifecycle'
export {
	isPluginGenerationContext,
	requirePluginGenerationInfo,
	type PluginGenerationInfo,
} from './plugins/runtime/PluginDefinitions'
export { requireConfigService } from './internal/config-service'
export { requirePluginService } from './internal/plugin-service'
export {
	requireFs,
	requireHostDocumentRetention,
	requireHostDocuments,
	requireStateHost,
	requireVaultHost,
} from './internal/storage'
export { observeFile } from './fs/observe'
export type { CoreDocumentStorage, CoreStorage } from './storage/documents'
export { pluginNodePhysicalKey, sha256Hex } from './internal/plugin-address'
export {
	installOwnerViewService,
	installRootService,
	installScopeService,
} from './services/installation'
export {
	createContextHost,
	getServiceInstallationDefinition,
	type ServiceDefinition,
	type ServiceInstallation,
} from '@pluxel/context'
export {
	resolveContextService,
	getServiceDefinitionKey,
	getServiceDefinitionAccess,
	getInstalledServiceDefinitions,
	resolveInstalledServiceDefinition,
	getInstalledServiceAccess,
	createServiceRef,
	type ServiceKey,
} from '@pluxel/context/internal'
export {
	readServiceDefinition,
	createServiceDefinition,
	setServiceControlContract,
} from './services/definition'
export { createGenerationContext, createOwnerContext } from './context/context-factory'
export { getPluginGenerationContext } from './plugins/composition/BasePlugin'
export { createCoreContextHostWithFacilities } from './context/core-plan'
export { prepareCoreContext } from './context/core-logging'
export { clearOutboundHttpNode } from './http/host'
export {
	checkPluginDecorator,
	consumePluginDefinitionCandidate,
	isPluginRef,
	type ConcretePluginDefinitionCandidate,
	type ConcretePluginDefinitionDeclaration,
	type PluginConfigDefinition,
} from './plugins/runtime/definition'
export type {
	PartConfigDeclaration,
	PluginPartDefinitionNode,
	PluginPartDefinitionTree,
} from './plugins/runtime/part-definition'
export { CALLER_CONTEXT_BIND } from './plugins/composition/symbols'
export {
	WORKBENCH_CONTENT_ARTIFACT_FILE,
	WORKBENCH_CONTENT_ARTIFACT_ROOT,
	WORKBENCH_CONTENT_ARTIFACT_VERSION,
	WORKBENCH_CONTENT_DEPLOYMENT_INVENTORY_FILE,
	createWorkbenchContentDeploymentInventory,
	createWorkbenchContentSet,
	parseWorkbenchContentDeploymentInventory,
	parseWorkbenchContentPlan,
	parseWorkbenchContentSet,
	serializeWorkbenchContentDefinition,
	serializeWorkbenchContentSet,
	workbenchContentArtifactRoot,
	type WorkbenchContentActionSlot,
	type WorkbenchContentBlock,
	type WorkbenchContentDataSlot,
	type WorkbenchContentDeploymentEntry,
	type WorkbenchContentDeploymentInventory,
	type WorkbenchContentDocumentPlan,
	type WorkbenchContentInline,
	type WorkbenchContentPlan,
	type WorkbenchContentSet,
	type WorkbenchContentSetEntry,
	type WorkbenchContentSlot,
	type WorkbenchContentTableAlignment,
	type WorkbenchContentTableCell,
	type WorkbenchContentTableRow,
} from './internal/workbench-content-artifact'
export {
	immutableConfigRecord,
	cloneConfigValue,
	configBytesToBase64,
	duplicateConfigKeyIndex,
	isConfigDate,
	isConfigKey,
	MAX_CONFIG_DEPTH,
	MAX_CONFIG_KEY_LENGTH,
	rememberConfigBlobBytes,
	exposeConfigRecord,
	prepareConfigValue,
	configValueEqual,
} from './services/config/immutable'

export {
	assertStartTimeoutMs,
	createCorePluginExecutionBinding,
	DEFAULT_PLUGIN_EXECUTION,
} from './context/plugin-execution'
export { assertPluginCategory, isPluginCategory } from './plugins/decorators/PluginDecorator'
export {
	snapshotWorkerCoreFacilitiesConfig,
	type PreparedCoreFacilities,
} from './context/core-facilities'

export { recordSecurityEvent, listSecurityEvents, type SecurityEvent } from './internal/security'

export { snapshotVaultBindings, snapshotVaultMetadataScope } from './vault/bindings'
export { validateKey as validateVaultKey } from './vault/paths'

export { snapshotVaultConfig } from './vault/options'

export { coreContextScope } from './context/core-context'
export { isPluginInitializing } from './plugins/composition/PluginInit'
export {
	installPluginConfigAccess,
	type PluginConfigAccess,
	type PluginConfigOperation,
} from './plugins/composition/ConfigUpdate'
export type {
	IsErasedPluginConstructor,
	IsForkablePlugin,
	PluginSpecConfigInput,
	PluginSpecConfigOutput,
	PluginSpecGuard,
} from './plugins/spec'
export {
	isPluginFork,
	resolveDefinitionTarget,
	resolveNodeTarget,
	resolveSourceTestTarget,
	type PluginTargetConfigInput,
	type PluginTargetConfigOutput,
	type ResolvedPluginNodeTarget,
	type ResolvedSourceTestTarget,
} from './internal/plugin-target'

export { MAX_DOCUMENT_BYTES } from './storage/documents'

export {
	assertConfigSecretPlacement,
	configSecretKey,
	configSchemaIsSecret,
	hasConfigSecrets,
	configSecretPath,
	visitConfigSecrets,
	type ConfigSecretNode,
	type HostConfigSecret,
	type HostInputMode,
} from './services/config/secret'
export { isValibotSchema } from './services/config/standardSchema'
export type { VaultBindingRecord } from './vault/bindings'
