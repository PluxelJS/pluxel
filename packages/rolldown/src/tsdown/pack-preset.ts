import type { TsdownPluginOption, UserConfig } from 'vite-plus/pack'
import { packagePluginName, pluginPackage, type PluginPackageOptions } from './package'

export type PluxelPluginPackOptions = Omit<PluginPackageOptions, 'additionalPlugins'>

/**
 * Native `vite-plus/pack` (`tsdown`) config with an explicit Pluxel-owned namespace.
 *
 * Every top-level field retains native `tsdown` semantics (put custom Rolldown/tsdown plugins
 * in top-level `plugins`); `pluxel` configures the automatically attached `pluginPackage()`
 * compiler plugin and is stripped before returning the `UserConfig`.
 */
export type PluxelPluginPackConfig = UserConfig & {
	/** Options forwarded to `pluginPackage()`. Cannot be combined with an explicit `pluginPackage()` in `plugins`. */
	pluxel?: PluxelPluginPackOptions
}

function hasExplicitPackagePlugin(plugins: TsdownPluginOption | undefined): boolean {
	if (!plugins) return false
	if (Array.isArray(plugins)) return plugins.some(hasExplicitPackagePlugin)
	return (
		typeof plugins === 'object' &&
		'name' in plugins &&
		(plugins as { name?: unknown }).name === packagePluginName
	)
}

/**
 * Standard `tsdown` preset for Pluxel plugin packages.
 *
 * Preserves all native `vite-plus/pack` fields, attaches `pluginPackage()` automatically
 * (so both `pluxel build` and direct `vp pack` run full Pluxel lowering, target checks,
 * control generation, and DTS caching), emits external `.d.mts` declarations by default,
 * and disables `.map` emission because published plugin tarballs exclude source maps.
 *
 * Private workspace-only plugins that expose source types directly should pass `dts: false`.
 */
export function definePluxelPluginPack(config: PluxelPluginPackConfig = {}): UserConfig {
	const { pluxel, plugins, ...overrides } = config
	const explicitPackagePlugin = hasExplicitPackagePlugin(plugins)
	if (pluxel !== undefined && explicitPackagePlugin) {
		throw new TypeError(
			'[pluxel:pack] Cannot combine `pluxel` preset options with an explicit `pluginPackage()` in `plugins`; pass options to `pluginPackage()` directly or omit it from `plugins`.',
		)
	}
	const resolvedPlugins: UserConfig['plugins'] = explicitPackagePlugin
		? plugins
		: plugins === undefined
			? [pluginPackage(pluxel)]
			: [plugins, pluginPackage(pluxel)]
	return {
		tsconfig: './tsconfig.json',
		dts: true,
		format: ['esm'],
		sourcemap: false,
		clean: true,
		minify: true,
		treeshake: true,
		...overrides,
		plugins: resolvedPlugins,
	}
}
