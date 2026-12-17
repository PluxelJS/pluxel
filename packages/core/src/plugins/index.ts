// plugins/index.ts
// Barrel exports for the core plugin system.

export { PLUXEL_SPEC } from './composition/symbols'
export type {
	ConfigApplyFailure,
	ConfigControl,
	ConfigHandle,
	ConfigInputPatch,
	ConfigPatch,
	ConfigPath,
	ConfigResetOptions,
	ConfigSnapshot,
	ConfigUpdate,
	ConfigUpdateListener,
	IsErasedPluginConstructor,
	IsForkablePlugin,
	PluginConfigChange,
	PluginOwnConfigResult,
	PluginPartSpecDeclaration,
	PluginSpecConfigInput,
	PluginSpecConfigOutput,
	PluginSpecDeclaration,
	PluginSpecGuard,
} from './spec'
export type { PluginAttachmentContext, PluginInit } from './composition/PluginInit'
export { PluginPart, type PluginPartClass, type PluginUse } from './composition/PluginPart'
export * from './composition/BasePlugin'
export * from './types'
export * from './decorators/PluginDecorator'
export * from './decorators/decoratorRuntime'
export { definePluginRef, isPluginRef, type PluginRef } from './runtime/definition'
export * from './runtime/identity'
export {
	collectPluginLifecycleBlocked,
	collectPluginLifecycleIssuePlugins,
	collectPluginLifecycleNotStarted,
	collectPluginLifecycleDrainErrors,
	isPluginLifecycleBlockedIssue,
	isPluginLifecycleNotStartedIssue,
	isPluginLifecycleDrainErrorIssue,
	type PluginLifecycleErrorInfo,
	type PluginLifecycleIssue,
	type PluginLifecycleIssueKind,
	type PluginLifecycleIssuePhase,
	type PluginLifecycleIssuePredicate,
	type PluginLifecycleReport,
} from './runtime/plugin-service/LifecycleReport'
export {
	type CommitSummary,
	type PluginCommitChanges,
	type PluginReplacement,
	type RuntimeUpdateCommitSummary,
} from './runtime/plugin-service/CommitPlan'
export { PluginService } from './runtime/PluginService'
export type { PluginNodeInfo } from './runtime/PluginDefinitions'
export type {
	CascadeOptions,
	PreparedRuntimeUpdateCommitOptions,
	PreparedRuntimeUpdate,
	RuntimeUpdateOptions,
	RuntimeUpdateReason,
	RuntimeUpdateTransaction,
} from './runtime/plugin-service/RuntimeUpdateTransaction'
