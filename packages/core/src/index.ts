export type {
	Context,
	CoreFacilitiesConfig,
	CoreHostConfig,
	PluginContext,
	RootContext,
} from './context/Context'
export type { CoreExecutionConfig } from './context/plugin-execution'
export type { ContextLogger } from './logger/LoggerService'
export { TinyBaseError } from './tinybase/error'
export type {
	TinyBaseService,
	TinyBaseHostService,
	TinyBaseOptions,
	TinyBaseIdentity,
	TinyBaseStatus,
} from './tinybase/types'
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

export {
	EvtChannel,
	PASS,
	chainFrom,
	fireFrom,
	fireAsyncFrom,
	waterfallFrom,
	type ChainResult,
} from './services'
export type { Events, EventsService, EventsServiceConfig, EventsWhenGuard } from './services'
export type { Cleanup, DisposableLike, Effects, EffectsScope } from './services'

export {
	buildPluginNodeLabels,
	formatPluginNodeStandaloneLabel,
	type PluginNodeLabel,
} from './plugins/runtime/plugin-label'

export { defineServiceRef } from './services/definition'
export type { ServiceDefinitionAddress } from './services/definition'
