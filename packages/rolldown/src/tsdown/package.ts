import { realpathSync } from 'node:fs'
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
import { resolveLintGroups } from '../lint/manifest'
import {
	createPackagePrebuildPlugin,
	validatePackagePrebuildContributors,
	type PluxelPackagePrebuildContributor,
} from '../prebuild'
import { packageTargetsPlugin } from '../targets/package-plugin'
import { loadEffectiveTsconfig, resolveTsconfigDecoratorOptions } from '../typescript/tsconfig'
import { preparePluginDtsCache, type DtsCacheController } from './dts-cache'
import { applyCompilerInputOptions } from './input-options'
import { createPluginDependencyMetadataHook } from './package-metadata'
import { createPipeline, type PluginBuildPipelineOptions } from './pipeline'
import { flattenPlugins, replacePlugin } from './plugins'

export type PluginPackageOptions = Omit<
	PluginBuildPipelineOptions,
	'root' | 'tsconfigDecorators'
> & {
	/** Package root. Defaults to the tsdown working directory. */
	root?: string
	/** Package-stage AOT prebuild contributors emitting verified fragments under `<outDir>/prebuild/manifest.json`. */
	prebuild?: readonly PluxelPackagePrebuildContributor[]
	log?: BuildLogger
}

export const packagePluginName = 'pluxel:plugin-package'

const DEPRECATED_TSDOWN_DEPS_KEYS = {
	external: 'deps.neverBundle',
	noExternal: 'deps.alwaysBundle',
	inlineOnly: 'deps.onlyBundle',
} as const

export function assertNoDeprecatedTsdownKeys(config: UserConfig, prefix: string): void {
	const record = config as Record<string, unknown>
	for (const [key, replacement] of Object.entries(DEPRECATED_TSDOWN_DEPS_KEYS)) {
		if (record[key] !== undefined) {
			throw new TypeError(
				`${prefix} deprecated tsdown option \`${key}\` is not allowed; use \`${replacement}\` instead`,
			)
		}
	}
}

// Native invalidation precedes tsdown's package.json restart, which reuses its
// inline config. Consume the signal once so a separate build still preflights.
const pendingPackageWatchRestarts = new WeakMap<InlineConfig, Set<string>>()

/** Apply the full Pluxel plugin-package pipeline in-place inside `tsdownConfig`. */
export async function applyPluginPackage(
	selfPlugin: TsdownPlugin,
	config: UserConfig,
	inline: InlineConfig,
	options: PluginPackageOptions = {},
): Promise<void> {
	const { root: packageRoot, prebuild, log = console.log, ...pipelineOptions } = options
	const lintOverride = resolveLintGroups({ lint: pipelineOptions.lint })
	const packagePrebuildContributors = validatePackagePrebuildContributors(
		prebuild,
		'[pluxel:plugin-package] prebuild',
	)
	assertNoDeprecatedTsdownKeys(config, '[pluxel:plugin-package]')
	if (!hasExplicitEntry(config.entry)) {
		throw new TypeError(
			"[pluxel:plugin-package] pack.entry must be declared explicitly (for example entry: ['src/index.ts'])",
		)
	}
	if (config.exports !== undefined && config.exports !== false) {
		throw new TypeError(
			'[pluxel:plugin-package] pack.exports must not be enabled; plugin exports are owned explicitly by package.json',
		)
	}

	const root = resolve(packageRoot ?? config.cwd ?? process.cwd())
	const packageJsonPath = resolve(root, 'package.json')
	config.format ??= ['esm']
	config.minify ??= true
	config.sourcemap ??= false
	config.clean ??= true
	config.treeshake ??= true
	config.tsconfig ??= './tsconfig.json'
	config.dts ??= false
	config.exports = false
	config.cwd ??= root

	const restarting = pendingPackageWatchRestarts.get(inline)?.delete(root) === true
	const semantics = createSemanticsPlugin({ root, packageJsonPath })
	const tsconfigDecorators = await resolveTsconfigDecoratorOptions(root, config.tsconfig)
	if (
		config.dts &&
		(config.dts === true || (typeof config.dts === 'object' && config.dts.generator === undefined))
	) {
		const dtsObject = typeof config.dts === 'object' ? config.dts : {}
		const hasCustomOverrides =
			Boolean(dtsObject.compilerOptions && Object.keys(dtsObject.compilerOptions).length > 0) ||
			Boolean(dtsObject.tsconfigRaw && Object.keys(dtsObject.tsconfigRaw).length > 0) ||
			Boolean(dtsObject.vue) ||
			Boolean(dtsObject.tsc?.vue) ||
			Boolean(dtsObject.customLanguages && dtsObject.customLanguages.length > 0)
		if (!hasCustomOverrides) {
			const dtsTsconfig = dtsObject.tsconfig ?? config.tsconfig
			const effectiveTsconfig =
				typeof dtsTsconfig === 'string'
					? await loadEffectiveTsconfig(resolve(root, dtsTsconfig))
					: undefined
			if (effectiveTsconfig?.compilerOptions.isolatedDeclarations !== true) {
				config.dts = { ...dtsObject, generator: 'tsrs' }
			}
		}
	}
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
	const extraUserPlugins = new Set<unknown>(await flattenPlugins(pipelineOptions.additionalPlugins))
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
			const declaredArtifactRoot = (manifest.pluxel as { artifactRoot?: unknown } | undefined)
				?.artifactRoot
			if (typeof declaredArtifactRoot === 'string' && declaredArtifactRoot.trim()) {
				const expectedOutDir = tryRealpath(resolve(root, declaredArtifactRoot))
				const actualOutDir = tryRealpath(resolve(root, resolved.outDir))
				if (actualOutDir !== expectedOutDir) {
					throw new Error(
						`[pluxel:plugin-package] pack.outDir (${relative(root, resolved.outDir) || '.'}) does not match package.json pluxel.artifactRoot (${declaredArtifactRoot})`,
					)
				}
			}
			const resolvedEntries = new Set(extractResolvedEntryPaths(root, resolved.entry))
			for (const [subpath, sourcePath] of readHmrExportEntries(manifest.exports, root)) {
				if (!resolvedEntries.has(tryRealpath(sourcePath))) {
					throw new Error(
						`[pluxel:plugin-package] package.json exports ${JSON.stringify(subpath)} (${relative(root, sourcePath)}), which is missing from pack.entry`,
					)
				}
			}
			if (hasAuthorTypeExports(manifest as Record<string, unknown>) && !resolved.dts) {
				throw new Error(
					`[pluxel:plugin-package] ${packageJsonPath} declares built type exports outside ./control; set pack.dts explicitly (for example dts: true)`,
				)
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
			})
			if (dtsCache) dtsCacheByConfig.set(resolved, dtsCache)
		},
	}
	const packagePrebuildPlugin = packagePrebuildContributors
		? (createPackagePrebuildPlugin({
				getRoot: () => root,
				contributors: packagePrebuildContributors,
				getPlugins: () =>
					semantics
						.definitions()
						.filter((d) => d.kind === 'plugin')
						.map((d) => d.definition),
			}) as TsdownPlugin)
		: undefined
	const ownedPlugins = new Set<unknown>([
		prepare,
		...(packagePrebuildPlugin ? [packagePrebuildPlugin] : []),
		...flattenedPipeline.filter((entry) => !extraUserPlugins.has(entry)),
	])
	config.deps = { ...config.deps, neverBundle: externalizePluxel(config.deps?.neverBundle) }
	rawDepsSnapshot = config.deps
	config.inputOptions = applyCompilerInputOptions(config.inputOptions, pipeline.inputOptions)
	config.plugins = await replacePlugin(config.plugins, selfPlugin, [
		prepare,
		...pipeline.plugins,
		...(packagePrebuildPlugin ? [packagePrebuildPlugin] : []),
	])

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
}

function hasExplicitEntry(entry: UserConfig['entry']): boolean {
	if (typeof entry === 'string') return entry.trim().length > 0
	if (Array.isArray(entry)) {
		return (
			entry.length > 0 && entry.every((item) => typeof item === 'string' && item.trim().length > 0)
		)
	}
	if (entry && typeof entry === 'object') {
		const values = Object.values(entry)
		return (
			values.length > 0 &&
			values.every((item) => typeof item === 'string' && item.trim().length > 0)
		)
	}
	return false
}

function extractResolvedEntryPaths(root: string, entry: ResolvedConfig['entry']): string[] {
	if (!entry) return []
	const values = Array.isArray(entry)
		? entry
		: typeof entry === 'object'
			? Object.values(entry)
			: []
	return values
		.filter((item): item is string => typeof item === 'string' && item.length > 0)
		.map((item) => tryRealpath(resolve(root, item)))
}

function readHmrExportTarget(value: unknown): string | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
	const record = value as Record<string, unknown>
	if (typeof record['@pluxel/hmr'] === 'string') return record['@pluxel/hmr']
	for (const nested of Object.values(record)) {
		const found = readHmrExportTarget(nested)
		if (found) return found
	}
	return undefined
}

const SCRIPT_SOURCE_PATH = /(?<!\.d)\.[cm]?[jt]sx?$/i

function readHmrExportEntries(exportsField: unknown, root: string): Map<string, string> {
	const entries = new Map<string, string>()
	if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
		return entries
	}
	for (const [subpath, target] of Object.entries(exportsField as Record<string, unknown>)) {
		if (subpath !== '.' && !subpath.startsWith('./')) continue
		const hmrTarget = readHmrExportTarget(target)
		if (hmrTarget && hmrTarget.startsWith('./') && SCRIPT_SOURCE_PATH.test(hmrTarget)) {
			entries.set(subpath, resolve(root, hmrTarget))
		}
	}
	return entries
}

function tryRealpath(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		return path
	}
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

/** Whether `package.json` declares non-`./control` built declaration exports that require `pack.dts`. */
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
