import { PLUXEL_SPEC, type BasePlugin, type PluginConstructor, type PluginRef } from '@pluxel/core'
import {
	__definePluginRef,
	__setPluginDefinition,
	PLUGIN_LOWERING_ABI_VERSION,
	PluginLoweringError,
} from '@pluxel/test/unsafe'

export type LowerTestPluginOptions = Readonly<{
	id?: string
	requires?: readonly PluginConstructor[]
}>

/**
 * Explicit semantic fixture for test-local classes that cannot be lowered by the
 * module-level Vite pass. Production and ordinary Plugin fixtures must not use it.
 */
export function lowerTestPlugin(
	Plugin: PluginConstructor,
	options: LowerTestPluginOptions = {},
): PluginConstructor {
	try {
		Plugin.definitionAddress()
		return Plugin
	} catch (error) {
		if (!(error instanceof PluginLoweringError) || error.code !== 'plugin_declaration_missing') {
			throw error
		}
	}
	const id = options.id ?? Plugin.name
	const forkable = Plugin[PLUXEL_SPEC]?.forkable === true ? true : undefined
	__setPluginDefinition(Plugin, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		...(forkable ? { forkable: true } : {}),
		definition: {
			entry: { kind: 'source-entry', sourceSpace: 'app', path: `pluxel-test:${id}` },
			exportName: 'Plugin',
		},
		constructorRequires: options.requires?.map((plugin) => plugin.definitionAddress()),
	})
	return Plugin
}

export function lowerTestPluginRef<T extends BasePlugin>(
	Plugin: PluginConstructor & (new (...args: any[]) => T),
	options: LowerTestPluginOptions = {},
): PluginRef<T> {
	lowerTestPlugin(Plugin, options)
	return __definePluginRef<T>({
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		definition: Plugin.definitionAddress(),
	})
}
