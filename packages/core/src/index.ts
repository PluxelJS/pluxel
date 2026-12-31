export type {
	Context,
	CoreFacilitiesConfig,
	CoreHostConfig,
	PluginContext,
	RootContext,
} from './context/Context'
export type { CoreExecutionConfig } from './context/plugin-execution'
export {
	HOST_CATALOG_MODES,
	HOST_TARGETS,
	type HostCatalogMode,
	type HostRuntime,
	type HostTarget,
	type PluxelImportMeta,
} from './plugin-targets'
export {
	definePrebuild,
	type DefinePrebuildOptions,
	type PrebuildEntry,
	type PrebuildKey,
	type PrebuildReader,
} from './internal/prebuild'
export {
	defineCallContext,
	type CallContextKey,
	type CallContextEntry,
} from './internal/call-context'
export type { ContextLogger } from './logging/LoggerService'
export { StateError, type StateErrorCode } from './state/error'
export type {
	StateService,
	StateInitial,
	OpenStateOptions,
	FlushStateOptions,
	StateHostService,
	StateConfig,
	StateIdentity,
	StateStatus,
} from './state/types'
export { OutboundHttpError, type OutboundHttpErrorCode } from './http/admission'
export type { OutboundFetch, OutboundHttpConfig, OutboundHttpRecords } from './http/types'

export {
	SERVICE_ACCESS,
	ContextServiceMissingError,
	ContextServiceAccessError,
	type ServiceAccess,
	type ServiceAccessOf,
	type ServiceClass,
	type ServiceDefinition,
	type ServiceRef,
} from '@pluxel/context'

export {
	BasePlugin,
	PluginPart,
	isForkablePlugin,
	type PluginAttachmentContext,
	type PluginConfigSpec,
	type PluginInit,
	type PluginUse,
} from './plugins'
export type {
	ConfigControl,
	ConfigUpdate,
	ConfigUpdateListener,
	ConfigApplyFailure,
	ConfigHandle,
	ConfigPath,
	ConfigSnapshot,
	ConfigInputPatch,
	ConfigPatch,
	ConfigResetOptions,
	PluginConfigChange,
	PluginOwnConfigResult,
	PluginCleanup,
	PluginConstructor,
	ForkablePluginConstructor,
	PluginPartClass,
	PluginToken,
} from './plugins'

export { Plugin, pluginMethodDecorator } from './plugins'
export type { PluginMethodDecoratorSpec, PluginOptions } from './plugins'

export { definePluginRef } from './plugins'
export type { PluginRef } from './plugins'

export {
	DetachedPluginTargetError,
	resolvePluginDefinitionAddress,
	resolvePluginNodeAddress,
	type PluginDefaultNodeTarget,
	type PluginDefinitionTarget,
	type PluginFork,
	type PluginForkNodeTarget,
	type PluginNodeTarget,
} from './internal/plugin-target'

export {
	comparePluginDefinitionAddress,
	comparePluginNodeAddress,
	encodePluginDefinitionAddressBytes,
	encodePluginNodeAddressBytes,
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	formatPluginNodeRoute,
	parsePluginDefinitionAddress,
	parsePluginDefinitionReference,
	parsePluginEntryAddress,
	parsePluginNodeAddress,
	parsePluginNodeReference,
	parsePluginNodeRoute,
	pluginDefinitionAddressEqual,
	pluginDefinitionIndexKey,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
} from './plugins'
export type {
	ParsedPluginNodeRoute,
	PluginDefinitionAddress,
	PluginDefinitionSlot,
	PluginDefaultNodeAddress,
	PluginEntryAddress,
	PluginForkNodeAddress,
	PluginNodeAddress,
	PluginNodeInfo,
	PluginNodeSlot,
} from './plugins'

export {
	collectPluginLifecycleBlocked,
	collectPluginLifecycleDrainErrors,
	collectPluginLifecycleIssuePlugins,
	collectPluginLifecycleNotStarted,
	isPluginLifecycleBlockedIssue,
	isPluginLifecycleDrainErrorIssue,
	isPluginLifecycleNotStartedIssue,
} from './plugins'
export type {
	CommitSummary,
	PluginCommitChanges,
	PluginLifecycleErrorInfo,
	PluginLifecycleIssue,
	PluginLifecycleIssueKind,
	PluginLifecycleIssuePhase,
	PluginLifecycleIssuePredicate,
	PluginLifecycleReport,
	PluginReplacement,
	RuntimeUpdateCommitSummary,
} from './plugins'

export { PASS, type ChainResult, type EventChannel } from './services'
export type { Events, EventsBus, EventsService, EventsConfig } from './services'
export type { Cleanup, DisposableLike, Effects, EffectsScope } from './services'

export {
	buildPluginNodeLabels,
	formatPluginNodeStandaloneLabel,
	type PluginNodeLabel,
} from './plugins/runtime/plugin-label'

export { defineServiceRef } from './services/definition'
export type { ServiceDefinitionAddress } from './services/definition'

export {
	secret,
	type ConfigSchemaError,
	type SecretInput,
	type SecretSchema,
} from './services/config/secret'
export type { ValibotSchemaV1 } from './services/config/standardSchema'
export {
	createKeyedReconciler,
	KeyedItemUnavailableError,
	type KeyedItemContext,
	type KeyedReconciler,
	type KeyedReconcilerOptions,
	type ReconciledItemStatus,
	type ReconcileReport,
} from './plugins/keyed-reconciler'
