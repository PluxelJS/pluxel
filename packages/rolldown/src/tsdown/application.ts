import type { TsdownPlugin, UserConfig } from 'vite-plus/pack'
import type { PluxelLintGroups } from '../lint/lint-groups'
import type { PluxelPrebuildContributor } from '../prebuild/types'
import { resolveTsconfigDecoratorOptions } from '../typescript/tsconfig'
import { applyCompilerInputOptions } from './input-options'
import { createModulesApplicationConfig } from './modules'
import { assertNoDeprecatedTsdownKeys } from './package'
import { replacePlugin } from './plugins'
import type { StaticApplicationResidualDependencies } from './residual-deps'
import { createStaticApplicationConfig } from './standalone'

export type PluxelApplicationOptions =
	| Readonly<{
			delivery: 'standalone'
			variant?: 'headless' | 'workbench'
			residualDependencies?: StaticApplicationResidualDependencies
			lint?: PluxelLintGroups
			prebuild?: readonly PluxelPrebuildContributor[]
	  }>
	| Readonly<{
			delivery: 'modules'
			variant?: 'headless' | 'workbench'
			lint?: PluxelLintGroups
			prebuild?: readonly PluxelPrebuildContributor[]
			residualDependencies?: never
	  }>

/** Apply the full Pluxel application pipeline in-place inside `tsdownConfig`. */
export async function applyPluxelApplication(
	selfPlugin: TsdownPlugin,
	config: UserConfig,
	options: PluxelApplicationOptions,
): Promise<UserConfig> {
	assertNoDeprecatedTsdownKeys(config, '[pluxel:application]')
	if (config.platform !== undefined && config.platform !== 'node')
		throw new TypeError('[pluxel:application] application deployment requires the node platform')
	if (
		config.format !== undefined &&
		config.format !== 'esm' &&
		!(Array.isArray(config.format) && config.format.length === 1 && config.format[0] === 'esm')
	)
		throw new TypeError('[pluxel:application] application deployment requires esm format')
	if (config.exports !== undefined && config.exports !== false)
		throw new TypeError(
			'[pluxel:application] pack.exports must not be enabled; application bundles do not rewrite package.json exports',
		)
	if (config.dts !== undefined && config.dts !== false)
		throw new TypeError(
			'[pluxel:application] pack.dts is not supported for application bundles; control declarations are emitted automatically under dist/control',
		)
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
	const { inputOptions, plugins, hooks: presetHooks, ...build } = preset
	// tsdown appends the original plugin list when a hook returns plugins.
	config.plugins = await replacePlugin(config.plugins, selfPlugin, plugins)
	config.inputOptions = applyCompilerInputOptions(config.inputOptions, inputOptions)
	const userHooks = config.hooks
	config.hooks = async (hooks) => {
		if (typeof userHooks === 'function') await userHooks(hooks)
		else if (userHooks) hooks.addHooks(userHooks)
		if (typeof presetHooks === 'function') await presetHooks(hooks)
		else if (presetHooks) hooks.addHooks(presetHooks)
	}
	return {
		...build,
		minify: config.minify ?? build.minify,
		sourcemap: config.sourcemap ?? build.sourcemap,
		clean: config.clean ?? build.clean,
		outputOptions: mergeOutputOptions(build.outputOptions, config.outputOptions),
	}
}

function mergeOutputOptions(
	base: UserConfig['outputOptions'],
	user: UserConfig['outputOptions'],
): UserConfig['outputOptions'] {
	if (user === undefined) return base
	if (base === undefined) return user
	if (typeof base !== 'function' && typeof user !== 'function') {
		return { ...base, ...user }
	}
	return async (options, format, context) => {
		const afterBase =
			typeof base === 'function'
				? (await base(options, format, context)) || options
				: { ...options, ...base }
		return typeof user === 'function'
			? (await user(afterBase, format, context)) || afterBase
			: { ...afterBase, ...user }
	}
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
