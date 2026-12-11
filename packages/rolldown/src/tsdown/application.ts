import type { TsdownPlugin, UserConfig } from 'vite-plus/pack'
import type { CommandSdkOptions } from '../commands/sdk'
import { resolveLintGroups, type PluxelLintGroups } from '../lint/rule-set'
import { resolveTsconfigDecoratorOptions } from '../typescript/tsconfig'
import { applyCompilerInputOptions } from './input-options'
import { createModulesApplicationConfig } from './modules'
import { replacePlugin } from './plugins'
import {
	createStaticApplicationConfig,
	resolveResidualDependencies,
	type StaticApplicationBuildOptions,
} from './standalone'

export type PluxelApplicationOptions =
	| (Pick<
			StaticApplicationBuildOptions,
			'variant' | 'residualDependencies' | 'commandSdk' | 'lint'
	  > &
			Readonly<{ delivery?: 'standalone' }>)
	| Readonly<{
			delivery: 'modules'
			variant?: 'headless' | 'workbench'
			commandSdk?: CommandSdkOptions
			lint?: PluxelLintGroups
			residualDependencies?: never
	  }>

/** Build one declarative application with standalone or modules delivery. */
export function pluxelApplication(options: PluxelApplicationOptions = {}): TsdownPlugin {
	if (
		options.delivery !== undefined &&
		options.delivery !== 'standalone' &&
		options.delivery !== 'modules'
	)
		throw new TypeError('[pluxel:application] delivery must be standalone or modules')
	for (const key of Object.keys(options))
		if (!['delivery', 'variant', 'residualDependencies', 'commandSdk', 'lint'].includes(key))
			throw new TypeError(`[pluxel:application] unsupported ${key}`)
	if (
		options.variant !== undefined &&
		options.variant !== 'headless' &&
		options.variant !== 'workbench'
	)
		throw new TypeError('[pluxel:application] variant must be headless or workbench')
	if (options.delivery === 'modules' && Object.hasOwn(options, 'residualDependencies'))
		throw new TypeError(
			'[pluxel:application] modules includes standalone-only residualDependencies',
		)
	const lint = resolveLintGroups({ lint: options.lint })
	options =
		options.delivery === 'modules' || options.residualDependencies === undefined
			? Object.freeze({ ...options, lint })
			: Object.freeze({
					...options,
					lint,
					residualDependencies: Object.freeze(
						resolveResidualDependencies(options.residualDependencies),
					),
				})
	const plugin: TsdownPlugin = {
		name: 'pluxel:application',
		async tsdownConfig(config) {
			if (config.platform !== undefined && config.platform !== 'node')
				throw new TypeError(
					'[pluxel:application] application deployment requires the node platform',
				)
			if (
				config.format !== undefined &&
				config.format !== 'esm' &&
				!(Array.isArray(config.format) && config.format.length === 1 && config.format[0] === 'esm')
			)
				throw new TypeError('[pluxel:application] application deployment requires esm format')
			const tsconfigDecorators = await resolveTsconfigDecoratorOptions(
				config.cwd ?? process.cwd(),
				config.tsconfig,
			)
			const preset =
				options.delivery === 'modules'
					? await createModulesApplicationConfig({
							...options,
							entry: applicationEntry(config.entry),
							cwd: config.cwd,
							outDir: config.outDir,
							minify: config.minify === undefined ? true : Boolean(config.minify),
							sourcemap: Boolean(config.sourcemap),
							tsconfigDecorators,
						})
					: createStaticApplicationConfig({
							...options,
							entry: applicationEntry(config.entry),
							cwd: config.cwd,
							outDir: config.outDir,
							minify: config.minify === undefined ? true : Boolean(config.minify),
							sourcemap: Boolean(config.sourcemap),
							tsconfigDecorators,
						})
			const { inputOptions, plugins, ...build } = preset
			// tsdown appends the original plugin list when a hook returns plugins.
			config.plugins = await replacePlugin(config.plugins, plugin, plugins)
			config.inputOptions = applyCompilerInputOptions(config.inputOptions, inputOptions)
			return {
				...build,
				minify: config.minify ?? build.minify,
				sourcemap: config.sourcemap ?? build.sourcemap,
				clean: config.clean ?? build.clean,
				outputOptions: config.outputOptions ?? build.outputOptions,
			}
		},
	}
	return plugin
}

function applicationEntry(entry: UserConfig['entry']): string {
	if (typeof entry === 'string') return entry
	if (Array.isArray(entry) && entry.length === 1 && typeof entry[0] === 'string') return entry[0]
	if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
		const values = Object.values(entry)
		if (values.length === 1 && typeof values[0] === 'string') return values[0]
	}
	throw new TypeError(
		'[pluxel:application] tsdown entry must select exactly one application module',
	)
}
