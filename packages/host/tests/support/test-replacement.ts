import {
	PLUXEL_SPEC,
	Plugin,
	type PluginConstructor,
	type PluginOptions,
	type PluginToken,
} from '@pluxel/core'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'

export type LowerHostReplacementOptions = Readonly<{
	plugin?: PluginOptions
	forkable?: true
	requires?: readonly PluginToken[]
	optional?: readonly PluginToken[]
	provides?: PluginToken
}>

/** Local replacement helper matching the new PluginDefinitionLoweringPayload contract. */
export function lowerHostReplacement<T extends PluginConstructor>(
	previous: PluginConstructor,
	replacement: T,
	options: LowerHostReplacementOptions = {},
): T {
	if (options.forkable && !Object.hasOwn(replacement, PLUXEL_SPEC)) {
		const inherited = (replacement as unknown as Record<PropertyKey, unknown>)[PLUXEL_SPEC]
		Object.defineProperty(replacement, PLUXEL_SPEC, {
			value: Object.freeze({
				...(inherited && typeof inherited === 'object' ? inherited : {}),
				forkable: true,
			}),
			configurable: true,
		})
	}
	const pluginOptions = options.provides
		? { ...options.plugin, provides: options.provides }
		: options.plugin
	const decorator = Plugin(pluginOptions as never) as (target: PluginConstructor) => void
	decorator(replacement)
	__setPluginDefinition(replacement, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: previous.definitionAddress(),
		...(options.forkable ? { forkable: true as const } : {}),
		constructorRequires: options.requires?.map((plugin) => plugin.definitionAddress()),
		optional: options.optional?.map((plugin) => plugin.definitionAddress()),
		...(options.provides === undefined ? {} : { provides: options.provides.definitionAddress() }),
	})
	return replacement
}
