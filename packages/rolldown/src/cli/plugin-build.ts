import type { InlineConfig, ResolvedConfig, TsdownPlugin, TsdownPluginOption } from 'vite-plus/pack'
import { basename, relative, resolve } from 'node:path'
import Macros from 'unplugin-macros/rolldown'
import PreprocessorDirectives from 'unplugin-preprocessor-directives/rollup'
import { configSourcePlugin } from '../rolldown/plugins/configSourcePlugin'
import { authoringSourcePlugin } from '../rolldown/plugins/authoringSourcePlugin'
import { parseStandaloneWithLang } from '../rolldown/plugins/pluginUtils'
import { pluginArtifactBuildPlugin } from '../plugin-artifact/pluginArtifactBuildPlugin'
import { createPluginSemanticsPlugin } from '../rolldown/plugins/pluginSemanticsPlugin'
import { createPluginDependencyMetadataHook } from './plugin-metadata'
import type { BuildLogger } from './types'
import type { OutputChunk, Plugin } from 'rolldown'
import { createPluginControlPlugin } from '../control/plugin'
import { assertPluginControlExports, controlEntry } from './control-exports'
import { paraglideBuildPlugin } from '../i18n/bundler'
import { createCommandSdkPlugin, type CommandSdkOptions } from '../commands/sdk'
import {
	lintPluginPackage,
	PluginPackageTargetError,
	type CheckedPluginPackage,
} from './plugin-lint'
import { pluginPackageTargets } from '../plugin-targets/build'

type TsdownInputOptions = Exclude<
	NonNullable<InlineConfig['inputOptions']>,
	(...args: any[]) => unknown
>
type TsdownTransformOptions = NonNullable<TsdownInputOptions['transform']>

export type PluginBuildPipelineOptions = {
	root: string
	artifactBuildDir?: string
	commandSdk?: CommandSdkOptions
	node?: {
		minify?: boolean
		/** @internal Standalone deployment root owning traced native dependencies. */
		nativeDependencyRoot?: string
		/** @internal Static applications use this to trace native worker artifacts. */
		onNativeResidual?: (name: string, resolvedEntry: string) => void
		/** @internal Static applications clear native worker facts between generations. */
		onNativeResidualReset?: () => void
	}
	workbench?:
		| false
		| {
				buildDir?: string
				minify?: boolean
		  }
	additionalPlugins?: InlineConfig['plugins']
}

export type PluginPackageOptions = PluginBuildPipelineOptions & {
	log?: BuildLogger
}

export type PluginBuildPipeline = {
	plugins: TsdownPluginOption[]
	inputOptions: TsdownInputOptions
	/** Exact compiler facts used by application output ownership. */
	semantics: ReturnType<typeof createPluginSemanticsPlugin>
}

/**
 * Shared production compiler semantics for plugin sources.
 *
 * Output topology remains the caller's responsibility: plugin packages keep runtime peers
 * external, while static applications add their deployment closure and assembly plugins.
 */
export function createPluginBuildPipeline(
	options: PluginBuildPipelineOptions,
	selectWorkbenchDefinitions?: () => ReadonlySet<string>,
): PluginBuildPipeline {
	const semantics = createPluginSemanticsPlugin({ root: options.root })
	return createPipeline(options, semantics, 'closure', selectWorkbenchDefinitions)
}

function createPipeline(
	options: PluginBuildPipelineOptions,
	semantics: ReturnType<typeof createPluginSemanticsPlugin>,
	typeImports: 'package' | 'closure',
	selectWorkbenchDefinitions?: () => ReadonlySet<string>,
): PluginBuildPipeline {
	const workbench = options.workbench ?? {}
	const workbenchOptions = workbench === false ? {} : workbench
	return {
		semantics,
		plugins: [
			paraglideBuildPlugin(options.root),
			PreprocessorDirectives(),
			Macros(),
			authoringSourcePlugin(),
			semantics.plugin,
			configSourcePlugin(),
			options.commandSdk === undefined
				? undefined
				: createCommandSdkPlugin({ ...options.commandSdk, root: options.root }),
			createPluginControlPlugin({
				root: options.root,
				semantics,
				typeImports,
				bundleServices: options.node?.nativeDependencyRoot !== undefined,
			}),
			pluginArtifactBuildPlugin({
				root: options.root,
				buildDir: options.artifactBuildDir ?? workbenchOptions.buildDir,
				workbench:
					workbench === false
						? false
						: {
								minify: workbenchOptions.minify,
								compilations: () => semantics.workbenchCompilations(selectWorkbenchDefinitions?.()),
								contentCompilations: () =>
									semantics.workbenchContentCompilations(selectWorkbenchDefinitions?.()),
							},
				node: options.node,
			}),
			...toPluginArray(options.additionalPlugins),
			decoratorOutputGuardPlugin(),
		],
		inputOptions: {
			transform: createPluginTransformOptions(),
		},
	}
}

// Native invalidation precedes tsdown's package.json restart, which reuses its
// inline config. Consume the signal once so a separate build still preflights.
const pendingPackageWatchRestarts = new WeakMap<InlineConfig, Set<string>>()

/** Standard tsdown overlay for independently published plugin packages. */
export function pluginPackage(
	options: PluginPackageOptions,
): Omit<InlineConfig, 'inputOptions' | 'plugins'> & Omit<PluginBuildPipeline, 'semantics'> {
	const root = resolve(options.root)
	const packageJsonPath = resolve(root, 'package.json')
	const log = options.log ?? console.log
	const semantics = createPluginSemanticsPlugin({ root, packageJsonPath })
	const { semantics: _collector, ...pipeline } = createPipeline(
		{ ...options, root },
		semantics,
		'package',
	)
	const metadata = createPluginDependencyMetadataHook({
		packageJsonPath,
		workbenchArtifacts: options.workbench !== false,
		log,
		collectPlugins: () => semantics.snapshot(),
		async collectWorkbenchTargets() {
			const targets = await semantics.workbenchCompilations()
			return targets.length > 0
		},
	})

	return {
		exports: false,
		deps: { neverBundle: [/^@pluxel\//] },
		...pipeline,
		plugins: [
			{
				name: 'pluxel:plugin-package',
				tsdownConfig(config, inline) {
					const restarting = pendingPackageWatchRestarts.get(inline)?.delete(root) === true
					config.exports = false
					config.cwd ??= root
					const checkedByConfig = new WeakMap<ResolvedConfig, CheckedPluginPackage>()
					const notices = new Set<string>()
					let preflight: Promise<CheckedPluginPackage> | undefined
					const prepare: TsdownPlugin = {
						name: 'pluxel:plugin-package-preflight',
						async tsdownConfigResolved(resolved) {
							let manifest
							try {
								const checked = await (preflight ??= lintPluginPackage({
									root,
									log,
									outDir: resolved.outDir,
								}))
								checkedByConfig.set(resolved, checked)
								manifest = checked.manifest
							} catch (cause) {
								if (!restarting || !resolved.watch || !(cause instanceof PluginPackageTargetError))
									throw cause
								// A target-only failure belongs to the watched buildStart.
								// It registers the graph again before reporting the conflict.
								manifest = cause.manifest
							}
							const artifactPath = relative(root, resolved.outDir).replaceAll('\\', '/')
							assertPluginControlExports(
								manifest,
								controlEntry(artifactPath ? `./${artifactPath}/control` : './control'),
							)
						},
					}
					config.plugins = [config.plugins, prepare]

					const userHooks = config.hooks
					config.hooks = async (hooks) => {
						hooks.hook('build:done', ({ options: resolved }) => metadata(resolved))
						if (typeof userHooks === 'function') await userHooks(hooks)
						else if (userHooks) hooks.addHooks(userHooks)
						hooks.hook('build:before', ({ options: resolved, buildOptions }) => {
							const checked = checkedByConfig.get(resolved)
							if (!checked && !resolved.watch)
								throw new Error(`[pluxel:build] Package preflight is missing for ${root}`)
							if (resolved.watch && buildOptions.watch !== false) {
								const watch = buildOptions.watch ?? {}
								const onInvalidate = watch.onInvalidate
								buildOptions.watch = {
									...watch,
									onInvalidate(file) {
										if (basename(file) === 'package.json') {
											const pending = pendingPackageWatchRestarts.get(inline) ?? new Set<string>()
											pending.add(root)
											pendingPackageWatchRestarts.set(inline, pending)
										}
										onInvalidate?.(file)
									},
								}
							}
							buildOptions.plugins = [
								buildOptions.plugins,
								pluginPackageTargets({
									packageJsonPath,
									checked,
									watch: Boolean(resolved.watch),
									outDir: resolved.outDir,
									log,
									notices: resolved.watch ? new Set() : notices,
								}),
							]
						})
					}
				},
			},
			...pipeline.plugins,
		],
	}
}

function createPluginTransformOptions(): TsdownTransformOptions {
	return {
		assumptions: {
			setPublicClassFields: true,
		},
		decorator: {
			legacy: true,
			emitDecoratorMetadata: false,
		},
		typescript: {
			removeClassFieldsWithoutInitializer: true,
		},
	}
}

function decoratorOutputGuardPlugin(): Plugin {
	return {
		name: 'pluxel:decorator-output-guard',
		generateBundle(_, bundle) {
			for (const item of Object.values(bundle)) {
				if (item.type !== 'chunk') continue
				assertNoUnloweredDecorators(this, item)
			}
		},
	}
}

function assertNoUnloweredDecorators(
	context: { error(message: string): never },
	chunk: OutputChunk,
): void {
	const ast = parseStandaloneWithLang(chunk.code, chunk.fileName)
	if (!ast) context.error(`[pluxel:build] failed to validate generated chunk ${chunk.fileName}`)
	if (hasUnloweredDecorators(ast)) {
		context.error(
			`[pluxel:build] generated chunk ${chunk.fileName} still contains decorator syntax; Pluxel plugin sources must use the shared legacy decorator transform`,
		)
	}
}

function hasUnloweredDecorators(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false
	if (Array.isArray(value)) return value.some(hasUnloweredDecorators)
	const node = value as Record<string, unknown>
	if (Array.isArray(node.decorators) && node.decorators.length > 0) return true
	return Object.values(node).some(hasUnloweredDecorators)
}

function toPluginArray(plugins: InlineConfig['plugins']): TsdownPluginOption[] {
	if (!plugins) return []
	return Array.isArray(plugins) ? plugins : [plugins]
}
