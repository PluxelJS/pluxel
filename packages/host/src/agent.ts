/** Shared type declarations for the public Script SDK namespace. */
export type {
	Script,
	ScriptSdk,
	ScriptContext,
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
	PluginDescriptor,
	PluginControlNodeAddress,
	PluginTypedNodeAddress,
	PluginConfigInput,
	PluginConfigOutput,
	PluginInstance,
} from '@pluxel/core/internal/control-reference'
