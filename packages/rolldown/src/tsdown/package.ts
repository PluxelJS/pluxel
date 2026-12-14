import { readFile } from 'node:fs/promises'
import { basename, relative, resolve } from 'node:path'
import type { InlineConfig, ResolvedConfig, TsdownPlugin, UserConfig } from 'vite-plus/pack'
import { assertPluginControlExports, controlEntry } from '../cli/control-exports'
import type { BuildLogger } from '../cli/types'
import { createSemanticsPlugin } from '../compiler/semantics'
import { prepareParaglidePackage } from '../i18n/compiler'
import {
	lintPluginPackage,
	PluginPackageTargetError,
	type CheckedPluginPackage,
} from '../lint/package'
import { resolveLintGroups } from '../lint/rule-set'
import { packageTargetsPlugin } from '../targets/package-plugin'
import { resolveTsconfigDecoratorOptions } from '../typescript/tsconfig'
import { applyCompilerInputOptions } from './input-options'
import { preparePluginDtsCache, type DtsCacheController } from './dts-cache'
import { createPluginDependencyMetadataHook } from './package-metadata'
import { createPipeline, type PluginBuildPipelineOptions } from './pipeline'
import { flattenPlugins, replacePlugin } from './plugins'

export type PluginPackageOptions = Omit<
	PluginBuildPipelineOptions,
	'root' | 'tsconfigDecorators'
> & {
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
			const tsconfigDecorators = await resolveTsconfigDecoratorOptions(root, config.tsconfig)
			let lint = lintOverride
			let verifiedSources: ReadonlyMap<string, string> | undefined
			const pipeline = createPipeline(
				{
					...pipelineOptions,
					root,
					tsconfigDecorators,
					get lint() {
						return lint
					},
				},
				semantics,
				'package',
				undefined,
				(id, code) => verifiedSources?.get(resolve(id)) === code,
			)
			const extraUserPlugins = new Set<unknown>(
				await flattenPlugins(pipelineOptions.additionalPlugins),
			)
			const flattenedPipeline = await flattenPlugins(pipeline.plugins)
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
			let preflight: Promise<CheckedPluginPackage> | undefined
			let i18nPrepared: Promise<unknown> | undefined
			let rawDepsSnapshot: UserConfig['deps']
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
					await (i18nPrepared ??= prepareParaglidePackage(root))
					const dtsCache = await preparePluginDtsCache({
						root,
						packageJsonPath,
						resolved,
						ownedPlugins,
						rawDeps: rawDepsSnapshot,
						...(pipelineOptions.commandSdk ? { excludedDtsFiles: ['commands.d.mts'] } : {}),
					})
					if (dtsCache) dtsCacheByConfig.set(resolved, dtsCache)
				},
			}
			const ownedPlugins = new Set<unknown>([
				prepare,
				...flattenedPipeline.filter((entry) => !extraUserPlugins.has(entry)),
			])
			if (config.dts === undefined) {
				const pkgRaw = await readFile(packageJsonPath, 'utf8').catch((): undefined => undefined)
				if (pkgRaw !== undefined) {
					try {
						const pkg = JSON.parse(pkgRaw) as unknown
						if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
							config.dts = hasAuthorTypeExports(pkg as Record<string, unknown>)
						}
					} catch {
						// Let preflight report malformed package.json.
					}
				}
			}
			config.exports = false
			config.cwd ??= root
			config.deps = { ...config.deps, neverBundle: externalizePluxel(config.deps?.neverBundle) }
			rawDepsSnapshot = config.deps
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

const SOURCE_TYPESCRIPT_PATH = /(?<!\.d)\.[cm]?tsx?$/

function hasBuiltTypePath(value: unknown): boolean {
	return typeof value === 'string' && value.length > 0 && !SOURCE_TYPESCRIPT_PATH.test(value)
}

function hasTypesCondition(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false
	if (Array.isArray(value)) return value.some(hasTypesCondition)
	for (const [key, entry] of Object.entries(value)) {
		if (key === 'types' && (hasBuiltTypePath(entry) || hasTypesCondition(entry))) return true
		if (hasTypesCondition(entry)) return true
	}
	return false
}

function hasAuthorExportsTypes(exportsField: unknown): boolean {
	if (!exportsField || typeof exportsField !== 'object') return false
	if (Array.isArray(exportsField)) return exportsField.some(hasAuthorExportsTypes)
	const entries = Object.entries(exportsField)
	if (entries.some(([key]) => key.startsWith('.'))) {
		return entries.some(([subpath, target]) => subpath !== './control' && hasTypesCondition(target))
	}
	return hasTypesCondition(exportsField)
}

/** Whether `package.json` declares non-`./control` built declaration exports that warrant implicit DTS emission. */
export function hasAuthorTypeExports(pkg: Record<string, unknown>): boolean {
	if (hasBuiltTypePath(pkg.types)) return true
	if (hasBuiltTypePath(pkg.typings)) return true
	if (hasAuthorExportsTypes(pkg.exports)) return true
	const publishConfig = pkg.publishConfig
	if (publishConfig && typeof publishConfig === 'object' && !Array.isArray(publishConfig)) {
		if (hasAuthorExportsTypes((publishConfig as Record<string, unknown>).exports)) return true
	}
	return false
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
