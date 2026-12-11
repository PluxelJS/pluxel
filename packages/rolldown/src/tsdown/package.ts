import { basename, relative, resolve } from 'node:path'
import type { InlineConfig, ResolvedConfig, TsdownPlugin, UserConfig } from 'vite-plus/pack'
import { assertPluginControlExports, controlEntry } from '../cli/control-exports'
import type { BuildLogger } from '../cli/types'
import { createSemanticsPlugin } from '../compiler/semantics'
import {
	lintPluginPackage,
	PluginPackageTargetError,
	type CheckedPluginPackage,
} from '../lint/package'
import { resolveLintGroups } from '../lint/rule-set'
import { packageTargetsPlugin } from '../targets/package-plugin'
import { applyCompilerInputOptions } from './input-options'
import {
	preparePluginDtsCache,
	type DtsCacheController,
	type RawDtsConfigSnapshot,
} from './dts-cache'
import { createPluginDependencyMetadataHook } from './package-metadata'
import { createPipeline, type PluginBuildPipelineOptions } from './pipeline'
import { replacePlugin } from './plugins'

export type PluginPackageOptions = Omit<PluginBuildPipelineOptions, 'root'> & {
	/** Package root. Defaults to the tsdown working directory. */
	root?: string
	log?: BuildLogger
}

export const packagePluginName = 'pluxel:plugin-package'

// Native invalidation precedes tsdown's package.json restart, which reuses its
// inline config. Consume the signal once so a separate build still preflights.
const pendingPackageWatchRestarts = new WeakMap<InlineConfig, Set<string>>()

/** Compile and check an independently published plugin package. */
export function pluginPackage(options: PluginPackageOptions = {}): TsdownPlugin {
	const { root: packageRoot, log = console.log, ...pipelineOptions } = options
	const lintOverride = resolveLintGroups({ lint: pipelineOptions.lint })
	const plugin: TsdownPlugin = {
		name: packagePluginName,
		async tsdownConfig(config, inline) {
			const root = resolve(packageRoot ?? config.cwd ?? process.cwd())
			const packageJsonPath = resolve(root, 'package.json')
			const restarting = pendingPackageWatchRestarts.get(inline)?.delete(root) === true
			const semantics = createSemanticsPlugin({ root, packageJsonPath })
			let lint = lintOverride
			let verifiedSources: ReadonlyMap<string, string> | undefined
			const pipeline = createPipeline(
				{
					...pipelineOptions,
					root,
					get lint() {
						return lint
					},
				},
				semantics,
				'package',
				undefined,
				(id, code) => verifiedSources?.get(resolve(id)) === code,
			)
			const metadata = createPluginDependencyMetadataHook({
				packageJsonPath,
				workbenchArtifacts: pipelineOptions.workbench !== false,
				log,
				collectPlugins: () => semantics.snapshot(),
				async collectWorkbenchTargets() {
					const targets = await semantics.workbenchCompilations()
					return targets.length > 0
				},
			})
			const checkedByConfig = new WeakMap<ResolvedConfig, CheckedPluginPackage>()
			const dtsCacheByConfig = new WeakMap<ResolvedConfig, DtsCacheController>()
			const notices = new Set<string>()
			let rawDtsConfig: RawDtsConfigSnapshot | undefined
			let preflight: Promise<CheckedPluginPackage> | undefined
			const prepare: TsdownPlugin = {
				// Retain the preset identity after tsdown dispatches its config hook.
				name: packagePluginName,
				async tsdownConfigResolved(resolved) {
					let manifest
					try {
						const checked = await (preflight ??= lintPluginPackage({
							root,
							log,
							outDir: resolved.outDir,
							lint: lintOverride,
						}))
						checkedByConfig.set(resolved, checked)
						manifest = checked.manifest
						lint = checked.lint
						verifiedSources = resolved.watch ? undefined : checked.verifiedSources
					} catch (cause) {
						if (!restarting || !resolved.watch || !(cause instanceof PluginPackageTargetError))
							throw cause
						// A target-only failure belongs to the watched buildStart.
						// It registers the graph again before reporting the conflict.
						manifest = cause.manifest
						lint = resolveLintGroups({ manifest, packageJsonPath, lint: lintOverride })
					}
					const artifactPath = relative(root, resolved.outDir).replaceAll('\\', '/')
					assertPluginControlExports(
						manifest,
						controlEntry(artifactPath ? `./${artifactPath}/control` : './control'),
					)
					const dtsCache = await preparePluginDtsCache({
						root,
						packageJsonPath,
						resolved,
						rawConfig: rawDtsConfig,
					})
					if (dtsCache) dtsCacheByConfig.set(resolved, dtsCache)
				},
			}
			config.exports = false
			config.cwd ??= root
			config.deps = { ...config.deps, neverBundle: externalizePluxel(config.deps?.neverBundle) }
			rawDtsConfig = {
				dts: config.dts,
				deps: config.deps,
				alias: config.alias,
			}
			config.inputOptions = applyCompilerInputOptions(config.inputOptions, pipeline.inputOptions)
			config.plugins = await replacePlugin(config.plugins, plugin, [prepare, ...pipeline.plugins])

			const userHooks = config.hooks
			config.hooks = async (hooks) => {
				hooks.hook('build:done', async ({ options: resolved }) => {
					await dtsCacheByConfig.get(resolved)?.commit()
					await metadata(resolved)
				})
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
					const dtsCachePlugin = dtsCacheByConfig.get(resolved)?.plugin
					buildOptions.plugins = [
						buildOptions.plugins,
						dtsCachePlugin,
						packageTargetsPlugin({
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
	}
	return plugin
}

type NeverBundle = NonNullable<UserConfig['deps']>['neverBundle']

function externalizePluxel(neverBundle: NeverBundle): NeverBundle {
	const pluxel = /^@pluxel\//
	if (neverBundle === true) return true
	if (typeof neverBundle === 'function')
		return (id, ...args) => pluxel.test(id) || neverBundle(id, ...args)
	if (neverBundle === undefined) return [pluxel]
	if (Array.isArray(neverBundle)) return [...neverBundle, pluxel]
	// tsdown parses slash-delimited strings only when they are scalar values.
	if (
		typeof neverBundle === 'string' &&
		neverBundle.length > 2 &&
		neverBundle.startsWith('/') &&
		neverBundle.endsWith('/')
	)
		return [new RegExp(neverBundle.slice(1, -1)), pluxel]
	return [neverBundle, pluxel]
}
