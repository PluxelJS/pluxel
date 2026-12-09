export type {
	Context,
	CoreFacilitiesConfig,
	CoreHostConfig,
	PluginContext,
	RootContext,
} from './context/Context'
export type { CoreExecutionConfig } from './context/plugin-execution'
export {
	defineCallContext,
	type CallContextKey,
	type CallContextEntry,
} from './internal/call-context'
export type { ContextLogger } from './logger/LoggerService'
export { StateError } from './state/error'
export type {
	StateService,
	StateInitial,
	OpenStateOptions,
	StateHostService,
	StateOptions,
	StateIdentity,
	StateStatus,
} from './state/types'
export type { HostDocumentStorage } from './storage/documents'
export { OutboundHttpError, type OutboundHttpErrorCode } from './http/admission'
export type { OutboundFetch, OutboundHttpOptions, OutboundHttpRecords } from './http/types'

export {
	ContextServiceMissingError,
	ContextServiceAccessError,
	type ServiceAccess,
	type ServiceClass,
	type ServiceDefinition,
	type ServiceRef,
} from '@pluxel/context'

export {
	BasePlugin,
	OptionalPluginBindings,
	type PluginAttachmentContext,
	PluginConfigs,
	PluginPart,
} from './plugins'
export type {
	ConfigUpdate,
	ConfigUpdateListener,
	ConfigApplyFailure,
	ConfigHandle,
	ConfigPath,
	ConfigSnapshot,
	ConfigInputPatch,
	PluginConfigChange,
	PluginOwnConfigResult,
	PluginCleanup,
	PluginConstructor,
	PluginContextOf,
	PluginPartClass,
	PluginToken,
} from './plugins'

export { Plugin, pluginMethodDecorator } from './plugins'
export type { PluginOptions } from './plugins'

export { definePluginRef } from './plugins'
export type { PluginRef } from './plugins'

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
	PluginInstanceNodeAddress,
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

export { PASS, type ChainResult, type EvtChannel } from './services'
export type { Events, EventsService, EventsServiceConfig } from './services'
export type { Cleanup, DisposableLike, Effects, EffectsScope } from './services'

export {
	buildPluginNodeLabels,
	formatPluginNodeStandaloneLabel,
	type PluginNodeLabel,
} from './plugins/runtime/plugin-label'

export { defineServiceRef } from './services/definition'
export type { ServiceDefinitionAddress } from './services/definition'

export {
	CONFIG_SCHEMA,
	secret,
	type CompositeConfigSchema,
	type ConfigSchemaCarrier,
	type SecretInput,
	type SecretSchema,
} from './services/config/secret'
export {
	createKeyedReconciler,
	KeyedItemUnavailableError,
	type KeyedItemContext,
	type KeyedReconciler,
	type KeyedReconcilerOptions,
	type ReconciledItemStatus,
	type ReconcileReport,
} from './plugins/keyed-reconciler'
