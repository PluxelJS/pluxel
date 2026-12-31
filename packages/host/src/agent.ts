/** Shared type declarations for the public Script SDK namespace. */
export type {
	PluginControlTarget,
	Script,
	ScriptSdk,
	ScriptContext,
	ScriptLogWaitOptions,
	ScriptPlugin,
	ScriptPluginConfig,
	ScriptPluginSnapshot,
	ScriptPluginListOptions,
	ScriptPluginListError,
} from './agent/sdk-types'
export type {
	ScriptRunError,
	ScriptOperationError,
	ScriptTargetError,
	ScriptControlError,
	ScriptConfigSnapshot,
	ScriptConfigError,
	ScriptPolicySnapshot,
	ScriptPolicyError,
	ScriptInstanceError,
	ScriptLifecycleError,
	ScriptLogSnapshot,
	ScriptLogError,
	ScriptErrorDetails,
} from './agent/sdk-outcomes'
export type {
	AnyPluginControlForkTarget,
	AnyPluginDescriptor,
	PluginControlConfigInput,
	PluginControlConfigOutput,
	PluginControlForkTarget,
	PluginControlInstance,
	PluginControlTargetBase,
	PluginDescriptor,
} from '@pluxel/core/internal/control-reference'
