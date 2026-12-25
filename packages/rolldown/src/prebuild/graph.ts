import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import type { PluginDefinitionAddress, PrebuildKey } from '@pluxel/core'
import { ResolverFactory } from 'oxc-resolver'
import { readPackageName, sourceExtensionAliases } from '../artifacts/node-module-imports'
import { readModuleImports } from '../compiler/imports'
import { createSemanticsPlugin, semanticHint } from '../compiler/semantics'
import { hasExportCondition } from '../source-exports'
import { findNearestPackageJson, readRawManifest } from '../workspace/manifest'
import { createPackagePrebuildFragmentReader, type PackagePrebuildFragmentReader } from './manifest'
import type { PrebuildSourceModule } from './slice'
import type { PluxelPrebuildPackage } from './types'

export type PrebuildGraphHookContext = Pick<
	Partial<import('rolldown').PluginContext>,
	'getModuleIds' | 'getModuleInfo' | 'resolve' | 'addWatchFile'
>

export type ApplicationGraph = Readonly<{
	packages: readonly PluxelPrebuildPackage[]
	loadModulesForEvaluation(excludePackageRoots?: ReadonlySet<string>): Promise<{
		readonly modules: readonly PrebuildSourceModule[]
		readonly allModulesById: ReadonlyMap<string, string>
	}>
}>

const MAX_EXTERNAL_PACKAGE_MODULES = 512
const SOURCE_MODULE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/
const TS_SOURCE_EXT = /\.[cm]?tsx?$/
const SKIPPED_FRAMEWORK_PACKAGES = new Set([
	'@pluxel/core',
	'@pluxel/context',
	'@pluxel/host',
	'@pluxel/host-vite',
	'@pluxel/rolldown',
	'@pluxel/cli',
	'@pluxel/agent-sdk',
	'@pluxel/test',
])

type ExternalPackageSeed = Readonly<{
	pkgRoot: string
	pkgJsonPath: string
	entryFile: string
}>

type PackageRecord = {
	readonly name: string
	readonly root: string
	readonly source: 'bundled' | 'external'
	readonly artifactRoot: string
	readonly canonicalArtifactDir: string
	readonly reader: PackagePrebuildFragmentReader
	allModulesAreBuilt: boolean
}

function readArtifactRoot(manifest: Record<string, unknown>): string {
	const pluxel = manifest.pluxel
	if (pluxel && typeof pluxel === 'object' && !Array.isArray(pluxel)) {
		const candidate = (pluxel as { artifactRoot?: unknown }).artifactRoot
		if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
	}
	return 'dist'
}

/**
 * Determine whether `filePath` was loaded from the package's built artifact output rather than
 * live uncompiled source (`src/`). Prevents stale `<artifactRoot>/prebuild/manifest.json` files
 * from shadowing live source modules during monorepo / `@pluxel/hmr` / `@pluxel/source` builds.
 */
function isBuiltArtifactFile(
	filePath: string,
	pkgRoot: string,
	canonicalArtifactDir: string,
): boolean {
	if (TS_SOURCE_EXT.test(filePath)) return false
	if (canonicalArtifactDir === pkgRoot) return true
	return filePath === canonicalArtifactDir || filePath.startsWith(canonicalArtifactDir + sep)
}

export async function collectApplicationGraph(
	root: string,
	pluginCtx: PrebuildGraphHookContext,
	discoveredPlugins: readonly PluginDefinitionAddress[],
	addWatchFile: (file: string) => void,
): Promise<ApplicationGraph> {
	const canonicalAppRoot = await realpath(root).catch(() => resolve(root))
	const bundledModules = new Map<string, PrebuildSourceModule>()
	const baseAllModulesById = new Map<string, string>()
	const externalRequests = new Map<string, Set<string>>()
	const packagesByRoot = new Map<string, PackageRecord>()
	const externalSeedsByRoot = new Map<string, ExternalPackageSeed[]>()
	const nearestPkgCache = new Map<string, string | null>()

	const addExternalRequest = (specifier: string, fromDir: string): void => {
		let dirs = externalRequests.get(specifier)
		if (!dirs) {
			dirs = new Set()
			externalRequests.set(specifier, dirs)
		}
		dirs.add(fromDir)
	}

	const findPkgJsonCached = async (dir: string): Promise<string | null> => {
		if (nearestPkgCache.has(dir)) return nearestPkgCache.get(dir)!
		const found = await findNearestPackageJson(dir)
		const canonical = found ? await realpath(found).catch(() => resolve(found)) : null
		nearestPkgCache.set(dir, canonical)
		return canonical
	}

	const registerPackageModule = (
		pkgRoot: string,
		pkgJsonPath: string,
		source: 'bundled' | 'external',
		loadedFile: string,
	): boolean => {
		let existing = packagesByRoot.get(pkgRoot)
		if (!existing) {
			let manifest: Record<string, unknown>
			try {
				manifest = readRawManifest(pkgJsonPath).data as Record<string, unknown>
			} catch {
				return false
			}
			const name =
				typeof manifest.name === 'string' && manifest.name.trim()
					? manifest.name.trim()
					: basename(pkgRoot)
			if (SKIPPED_FRAMEWORK_PACKAGES.has(name)) return false
			const eligible =
				pkgRoot === canonicalAppRoot ||
				manifest.pluxel !== undefined ||
				hasExportCondition(manifest.exports as never, '@pluxel/hmr')
			if (!eligible) return false

			const artifactRoot = readArtifactRoot(manifest)
			const canonicalArtifactDir = resolve(pkgRoot, artifactRoot)
			const reader = createPackagePrebuildFragmentReader(pkgRoot, artifactRoot, addWatchFile)
			existing = {
				name,
				root: pkgRoot,
				source,
				artifactRoot,
				canonicalArtifactDir,
				reader,
				allModulesAreBuilt: true,
			}
			packagesByRoot.set(pkgRoot, existing)
		}
		if (!isBuiltArtifactFile(loadedFile, existing.root, existing.canonicalArtifactDir)) {
			existing.allModulesAreBuilt = false
		}
		return true
	}

	// 1. Collect modules already inside the Rolldown/Vite compilation closure.
	for (const rawId of pluginCtx.getModuleIds?.() ?? []) {
		const info = pluginCtx.getModuleInfo?.(rawId)
		if (!info || typeof info.code !== 'string') continue
		baseAllModulesById.set(rawId, info.code)
		if (rawId.startsWith('\0')) continue
		const clean = rawId.split('?', 1)[0]!
		if (!isAbsolute(clean)) continue
		const resolved = await realpath(clean).catch(() => resolve(clean))
		if (!baseAllModulesById.has(resolved)) {
			baseAllModulesById.set(resolved, info.code)
		}
		if (!bundledModules.has(resolved)) {
			bundledModules.set(resolved, { id: resolved, code: info.code })
		}
		const moduleDir = dirname(resolved)
		const pkgJsonPath = await findPkgJsonCached(moduleDir)
		if (pkgJsonPath) {
			registerPackageModule(dirname(pkgJsonPath), pkgJsonPath, 'bundled', resolved)
		}
		const parsedImports = readModuleImports(info.code, resolved)
		if (parsedImports) {
			for (const imp of parsedImports.imports) {
				if (imp.typeOnly || imp.specifier.includes(':')) continue
				const pkgName = readPackageName(imp.specifier)
				if (!pkgName || SKIPPED_FRAMEWORK_PACKAGES.has(pkgName)) continue
				if (pluginCtx.resolve) {
					const hit = await pluginCtx
						.resolve(imp.specifier, rawId, { skipSelf: true })
						.catch((): null => null)
					// Skip imports that the host bundler already resolved internally into the bundle closure.
					if (hit && !hit.external) continue
				}
				addExternalRequest(imp.specifier, moduleDir)
			}
		}
	}

	// 2. Discover external plugin package entries (e.g. `modules` delivery or externalized builds).
	for (const address of discoveredPlugins) {
		if (address.entry.kind === 'package-root') {
			addExternalRequest(address.entry.packageName, canonicalAppRoot)
		} else if (address.entry.kind === 'package-subpath') {
			const sub = address.entry.subpath.replace(/^\.?\//, '')
			addExternalRequest(
				sub ? `${address.entry.packageName}/${sub}` : address.entry.packageName,
				canonicalAppRoot,
			)
		}
	}

	const builtResolver = new ResolverFactory({
		conditionNames: ['node', 'import', 'module', 'default'],
		mainFields: ['module', 'main'],
		extensions: ['.mjs', '.js', '.mts', '.ts', '.tsx', '.jsx'],
		extensionAlias: sourceExtensionAliases,
	})
	const sourceResolver = new ResolverFactory({
		conditionNames: ['@pluxel/hmr', '@pluxel/source', 'node', 'import', 'module', 'default'],
		mainFields: ['module', 'main'],
		extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx'],
		extensionAlias: sourceExtensionAliases,
	})

	// Resolve from each importer's directory first (supporting pnpm strict node_modules for
	// transitive external dependencies), falling back to the application root.
	for (const [spec, fromDirs] of externalRequests) {
		const resolvedEntries = new Set<string>()
		for (const fromDir of fromDirs) {
			const hit =
				builtResolver.sync(fromDir, spec).path ??
				sourceResolver.sync(fromDir, spec).path ??
				(fromDir !== canonicalAppRoot
					? (builtResolver.sync(canonicalAppRoot, spec).path ??
						sourceResolver.sync(canonicalAppRoot, spec).path)
					: undefined)
			if (!hit || !SOURCE_MODULE_EXT.test(hit)) continue
			resolvedEntries.add(await realpath(hit).catch(() => resolve(hit)))
		}
		for (const entryFile of resolvedEntries) {
			if (bundledModules.has(entryFile)) continue
			const pkgJsonPath = await findPkgJsonCached(dirname(entryFile))
			if (!pkgJsonPath) continue
			const pkgRoot = dirname(pkgJsonPath)
			const existingPkg = packagesByRoot.get(pkgRoot)
			// Never walk a stale built dist/ entry for a package already bundled from live src/.
			if (existingPkg && existingPkg.source === 'bundled' && !existingPkg.allModulesAreBuilt) {
				continue
			}
			if (!registerPackageModule(pkgRoot, pkgJsonPath, 'external', entryFile)) continue

			let seeds = externalSeedsByRoot.get(pkgRoot)
			if (!seeds) {
				seeds = []
				externalSeedsByRoot.set(pkgRoot, seeds)
			}
			if (!seeds.some((item) => item.entryFile === entryFile)) {
				seeds.push({ pkgRoot, pkgJsonPath, entryFile })
			}
		}
	}

	const sortedPackages: readonly PluxelPrebuildPackage[] = Object.freeze(
		[...packagesByRoot.values()]
			.sort((a, b) => a.root.localeCompare(b.root))
			.map((pkg): PluxelPrebuildPackage => {
				const readFragment: PluxelPrebuildPackage['readFragment'] = pkg.allModulesAreBuilt
					? <T>(key: PrebuildKey<T>) => pkg.reader.readFragment(key)
					: async <T>(_key: PrebuildKey<T>): Promise<T | undefined> => undefined
				return Object.freeze({
					name: pkg.name,
					root: pkg.root,
					source: pkg.source,
					readFragment,
				})
			}),
	)

	// Lazily walk ONLY external packages not excluded by verified prebuilt fragments.
	const walkedExternalByRoot = new Map<string, readonly PrebuildSourceModule[]>()
	const semanticsByPkg = new Map<string, Promise<(code: string, id: string) => Promise<string>>>()

	const getLowerer = (
		pkgRoot: string,
		pkgJsonPath: string,
	): Promise<(code: string, id: string) => Promise<string>> => {
		let existing = semanticsByPkg.get(pkgRoot)
		if (!existing) {
			existing = (async () => {
				const semantics = createSemanticsPlugin({
					root: pkgRoot,
					packageJsonPath: pkgJsonPath,
				})
				const plugin = semantics.plugin
				const fakeCtx = {
					addWatchFile,
					error: (msg: string): never => {
						throw new Error(msg)
					},
					resolve: async (source: string, importer?: string) => {
						const base = importer ? dirname(importer) : pkgRoot
						const hit =
							sourceResolver.sync(base, source).path ?? builtResolver.sync(base, source).path
						return hit ? { id: await realpath(hit).catch(() => resolve(hit)) } : null
					},
				}
				const buildStart = plugin.buildStart
				if (typeof buildStart === 'function') {
					await buildStart.call(fakeCtx as never, {} as never)
				} else if (buildStart && typeof buildStart === 'object' && 'handler' in buildStart) {
					await buildStart.handler.call(fakeCtx as never, {} as never)
				}
				const transformHook = plugin.transform
				const transformFn =
					typeof transformHook === 'function'
						? transformHook
						: transformHook && typeof transformHook === 'object' && 'handler' in transformHook
							? transformHook.handler
							: undefined
				return async (code: string, id: string): Promise<string> => {
					if (!transformFn) return code
					const res = await transformFn.call(fakeCtx as never, code, id, {} as never)
					if (typeof res === 'string') return res
					if (res && typeof res === 'object' && typeof res.code === 'string') return res.code
					return code
				}
			})()
			semanticsByPkg.set(pkgRoot, existing)
		}
		return existing
	}

	async function walkExternalPackage(pkgRoot: string): Promise<readonly PrebuildSourceModule[]> {
		const cached = walkedExternalByRoot.get(pkgRoot)
		if (cached) return cached
		const seeds = externalSeedsByRoot.get(pkgRoot) ?? []
		const found: PrebuildSourceModule[] = []
		const visitedInPkg = new Set<string>()

		for (const seed of seeds) {
			const isUncompiledSource = TS_SOURCE_EXT.test(seed.entryFile)
			const activeResolver = isUncompiledSource ? sourceResolver : builtResolver
			const queue: string[] = [seed.entryFile]

			while (queue.length > 0) {
				const current = queue.shift()!
				if (visitedInPkg.has(current)) continue
				if (visitedInPkg.size >= MAX_EXTERNAL_PACKAGE_MODULES) {
					throw new Error(
						`[pluxel:prebuild] External package at ${pkgRoot} exceeds the ${MAX_EXTERNAL_PACKAGE_MODULES}-module traversal limit. Emit package-level prebuild fragments during \`vp pack\` (\`pluginPackage({ prebuild })\`) so downstream builds do not traverse package internals.`,
					)
				}
				visitedInPkg.add(current)
				if (bundledModules.has(current)) continue

				const rawDisk = await readFile(current, 'utf8').catch((): undefined => undefined)
				if (rawDisk === undefined) continue
				addWatchFile(current)

				let disk = rawDisk
				if (
					TS_SOURCE_EXT.test(current) &&
					!/(?:^|[\\/])node_modules[\\/]/.test(current) &&
					semanticHint(rawDisk) &&
					!rawDisk.includes('// [pluxel-plugin-semantics] Injected facts')
				) {
					const lower = await getLowerer(pkgRoot, seed.pkgJsonPath)
					disk = await lower(rawDisk, current)
				}

				found.push({ id: current, code: disk })

				const localImports = readModuleImports(rawDisk, current)
				if (!localImports) continue
				const currentDir = dirname(current)
				for (const imp of localImports.imports) {
					if (imp.typeOnly) continue
					const s = imp.specifier
					if (!s.startsWith('.') && (!s.startsWith('#') || s.startsWith('#i18n'))) continue
					const childHit =
						activeResolver.sync(currentDir, s).path ?? sourceResolver.sync(currentDir, s).path
					if (!childHit || !SOURCE_MODULE_EXT.test(childHit)) continue
					const childResolved = await realpath(childHit).catch(() => resolve(childHit))
					if (
						(childResolved === pkgRoot || childResolved.startsWith(pkgRoot + sep)) &&
						!visitedInPkg.has(childResolved) &&
						!bundledModules.has(childResolved)
					) {
						queue.push(childResolved)
					}
				}
			}
		}

		walkedExternalByRoot.set(pkgRoot, found)
		return found
	}

	return {
		packages: sortedPackages,
		async loadModulesForEvaluation(excludePackageRoots) {
			const modules = new Map<string, PrebuildSourceModule>(bundledModules)
			const allModulesById = new Map<string, string>(baseAllModulesById)
			for (const pkgRoot of externalSeedsByRoot.keys()) {
				if (excludePackageRoots?.has(pkgRoot)) continue
				const walked = await walkExternalPackage(pkgRoot)
				for (const mod of walked) {
					if (!modules.has(mod.id)) modules.set(mod.id, mod)
					if (!allModulesById.has(mod.id)) allModulesById.set(mod.id, mod.code)
				}
			}
			return {
				modules: Object.freeze([...modules.values()]),
				allModulesById,
			}
		},
	}
}
