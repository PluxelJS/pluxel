export {
	PLUGIN_LOWERING_ABI_VERSION,
	PluginLoweringError,
	type PluginLoweringErrorCode,
	type PluginLoweringHeader,
} from './plugins/runtime/lowering-abi.ts'
export { readForkId } from './plugins/runtime/identity.ts'
export { isStartTimeoutMs } from './context/plugin-execution'
export { isPluginCategory } from './plugins/decorators/PluginDecorator'
export {
	__definePluginRef,
	__setPluginConfig,
	__setPluginDefinition,
	type PluginConfigLoweringPayload,
	type PluginDefinitionLoweringPayload,
	type PluginRefLoweringPayload,
} from './plugins/runtime/definition.ts'
export {
	__setPluginPartConfig,
	__setPluginPartOptional,
	__setPluginPartRequires,
	__setPluginParts,
	type PluginPartConfigLoweringPayload,
	type PluginPartOptionalLoweringPayload,
	type PluginPartRequiresLoweringPayload,
	type PluginPartsLoweringPayload,
} from './plugins/runtime/part-definition.ts'

export {
	__defineServiceDefinition,
	__defineServiceRef,
	type ServiceDefinitionLoweringPayload,
	type ServiceRefLoweringPayload,
} from './services/definition'

export {
	__bindApplicationPrebuild,
	__decodePrebuildPayload,
	__readApplicationPrebuild,
	type EncodedPrebuildPayload,
	type PluxelEvaluateDeclarationsOptions,
	type PluxelEvaluateTransform,
	type PluxelPackagePrebuildContext,
	type PluxelPackagePrebuildContributor,
	type PluxelPrebuildContext,
	type PluxelPrebuildContributor,
	type PluxelPrebuildPackage,
	type PluxelPrebuildPackageFragment,
	type PrebuildRawSource,
} from './internal/prebuild'
