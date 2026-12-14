import type { TsdownPlugin, TsdownPluginOption } from 'vite-plus/pack'
import { validateExplicitLintGroups, type PluxelLintGroups } from '../lint/lint-groups'
import type { PluxelApplicationOptions } from '../tsdown/application'
import type { PluginPackageOptions } from '../tsdown/package'
import { resolveResidualDependencies } from '../tsdown/residual-deps'

export type { PluxelApplicationOptions, PluginPackageOptions, PluxelLintGroups }

export const PACKAGE_PLUGIN_NAME = 'pluxel:plugin-package'
export const APPLICATION_PLUGIN_NAME = 'pluxel:application'
export const LAZY_PACK_PLUGINS_NAME = 'pluxel:lazy-pack-plugins'

/**
 * Compile and check an independently published Pluxel plugin package inside native `vite.config.ts#pack`.
 *
 * Natively lazy: calling `pluginPackage()` allocates only a lightweight tsdown plugin shell with
 * zero compiler imports so `vp run` / `vp lint` / `vp fmt` stay fast; the compiler pipeline loads
 * only when `vp pack` executes `tsdownConfig`.
 */
export function pluginPackage(options: PluginPackageOptions = {}): TsdownPlugin {
	if (options.lint !== undefined) {
		validateExplicitLintGroups(options.lint, 'lint')
	}
	const plugin: TsdownPlugin = {
		name: PACKAGE_PLUGIN_NAME,
		async tsdownConfig(config, inline) {
			const { applyPluginPackage } = await import('@pluxel/rolldown/internal/pack-runtime')
			await applyPluginPackage(plugin, config, inline, options)
		},
	}
	return plugin
}

/**
 * Build one declarative Pluxel application with explicit `standalone` or `modules` delivery.
 *
 * Natively lazy: option validation runs synchronously, while the heavy compiler/tracer stack loads
 * only when `vp pack` executes `tsdownConfig`. Distribution manifests (`pluxel-distribution.json`)
 * are finalized in tsdown's `build:done` hook after `copy` and user `build:done` hooks finish.
 */
export function pluxelApplication(options: PluxelApplicationOptions): TsdownPlugin {
	if (!options || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('[pluxel:application] options must be an object with explicit delivery')
	}
	for (const key of Object.keys(options)) {
		if (!['delivery', 'variant', 'residualDependencies', 'commandSdk', 'lint'].includes(key)) {
			throw new TypeError(`[pluxel:application] unsupported ${key}`)
		}
	}
	if (options.delivery !== 'standalone' && options.delivery !== 'modules') {
		throw new TypeError(
			'[pluxel:application] delivery is required and must be standalone or modules',
		)
	}
	if (
		options.variant !== undefined &&
		options.variant !== 'headless' &&
		options.variant !== 'workbench'
	) {
		throw new TypeError('[pluxel:application] variant must be headless or workbench')
	}
	if (options.delivery === 'modules' && Object.hasOwn(options, 'residualDependencies')) {
		throw new TypeError(
			'[pluxel:application] modules includes standalone-only residualDependencies',
		)
	}
	const lint = validateExplicitLintGroups(options.lint, 'lint')
	const validated: PluxelApplicationOptions =
		options.delivery === 'modules'
			? Object.freeze({
					delivery: 'modules',
					...(options.variant !== undefined ? { variant: options.variant } : {}),
					...(options.commandSdk !== undefined ? { commandSdk: options.commandSdk } : {}),
					lint,
				})
			: Object.freeze({
					delivery: 'standalone',
					...(options.variant !== undefined ? { variant: options.variant } : {}),
					...(options.commandSdk !== undefined ? { commandSdk: options.commandSdk } : {}),
					lint,
					...(options.residualDependencies !== undefined
						? {
								residualDependencies: Object.freeze(
									resolveResidualDependencies(options.residualDependencies),
								),
							}
						: {}),
				})

	const plugin: TsdownPlugin = {
		name: APPLICATION_PLUGIN_NAME,
		async tsdownConfig(config) {
			const { applyPluxelApplication } = await import('@pluxel/rolldown/internal/pack-runtime')
			return await applyPluxelApplication(plugin, config, validated)
		},
	}
	return plugin
}

/**
 * Lazily load ordinary Rolldown/tsdown plugins in `pack.plugins` only when `vp pack` runs,
 * replacing this placeholder in-place to preserve exact pre/post execution order relative to
 * sibling plugins such as `pluginPackage()` or `pluxelApplication()`.
 *
 * Plugins returned by `load()` may use `tsdownConfigResolved` and any Rolldown hooks,
 * but cannot define `tsdownConfig` (because tsdown runs `tsdownConfig` in a single pass).
 */
export function lazyPackPlugins(
	load: () => TsdownPluginOption | Promise<TsdownPluginOption>,
): TsdownPlugin {
	if (typeof load !== 'function') {
		throw new TypeError('[pluxel:lazy-pack-plugins] loader must be a function')
	}
	const plugin: TsdownPlugin = {
		name: LAZY_PACK_PLUGINS_NAME,
		async tsdownConfig(config) {
			const loaded = await flattenLazyPlugins(await load())
			for (const item of loaded) {
				if (
					item &&
					typeof item === 'object' &&
					'tsdownConfig' in item &&
					typeof (item as { tsdownConfig?: unknown }).tsdownConfig === 'function'
				) {
					const name =
						'name' in item && typeof (item as { name?: unknown }).name === 'string'
							? (item as { name: string }).name
							: '<anonymous>'
					throw new TypeError(
						`[pluxel:lazy-pack-plugins] Loaded plugin ${JSON.stringify(name)} defines tsdownConfig, which cannot run inside lazyPackPlugins (tsdown invokes tsdownConfig in a single pass). Place tsdownConfig plugins directly in pack.plugins.`,
					)
				}
			}
			config.plugins = await replaceLazyPlugin(config.plugins, plugin, loaded)
		},
	}
	return plugin
}

type ResolvedPackPlugin = Exclude<
	Awaited<TsdownPluginOption>,
	false | null | void | TsdownPluginOption[]
>

async function flattenLazyPlugins(plugins: TsdownPluginOption): Promise<ResolvedPackPlugin[]> {
	const resolved = await plugins
	if (!resolved) return []
	if (Array.isArray(resolved)) {
		const children = await Promise.all(resolved.map(flattenLazyPlugins))
		return children.flat()
	}
	return [resolved]
}

async function replaceLazyPlugin(
	plugins: TsdownPluginOption,
	target: TsdownPlugin,
	replacement: TsdownPluginOption,
): Promise<TsdownPluginOption[]> {
	const resolved = await flattenLazyPlugins(plugins)
	return resolved.map((entry) => (entry === target ? replacement : entry))
}
