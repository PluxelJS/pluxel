import {
	PLUXEL_SPEC,
	Plugin,
	type PluginConstructor,
	type PluginOptions,
	type PluginToken,
} from '@pluxel/core'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'

export type LowerReplacementOptions = Readonly<{
	plugin?: PluginOptions
	requires?: readonly PluginToken[]
	optional?: readonly PluginToken[]
	provides?: PluginToken
}>

export function lowerTestReplacement<T extends PluginConstructor>(
	previous: PluginConstructor,
	replacement: T,
	options: LowerReplacementOptions = {},
): T {
	const pluginOptions: PluginOptions | undefined =
		options.provides !== undefined
			? { ...options.plugin, provides: options.provides }
			: options.plugin
	Plugin(pluginOptions)(replacement as never)
	const spec = Object.hasOwn(replacement, PLUXEL_SPEC)
		? (replacement as unknown as Record<PropertyKey, unknown>)[PLUXEL_SPEC]
		: undefined
	const forkable =
		spec && typeof spec === 'object' && (spec as { forkable?: unknown }).forkable === true
			? true
			: undefined
	__setPluginDefinition(replacement, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: previous.definitionAddress(),
		...(options.requires === undefined
			? {}
			: { constructorRequires: options.requires.map((plugin) => plugin.definitionAddress()) }),
		...(options.optional === undefined
			? {}
			: { optional: options.optional.map((plugin) => plugin.definitionAddress()) }),
		...(options.provides === undefined ? {} : { provides: options.provides.definitionAddress() }),
		...(forkable === true ? { forkable: true as const } : {}),
	})
	return replacement
}
