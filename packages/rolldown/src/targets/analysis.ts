import { readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { HOST_TARGETS, parsePluginTargets, type HostTarget } from '@pluxel/core/plugin-targets'
import { ResolverFactory } from 'oxc-resolver'
import {
	builtins,
	hasNativeMetadata,
	readPackageName,
	sourceExtensionAliases,
} from '../artifacts/node-module-imports'
import { findInstalledPackageRoot } from '../resolver/installed-package'
import { readModuleImports } from '../compiler/imports'
import { hasExportCondition, readSourceExportEntries } from '../source-exports'
import { readRawManifest } from '../workspace/manifest'
import type { WorkspacePackageJson } from '../workspace/package-json'
import { PLUXEL_IMPORT_META_HINT, pruneCodeForTarget } from './runtime-meta'

export type Witness = Readonly<{
	target: HostTarget
	kind:
		| 'node-builtin'
		| 'dynamic-node-builtin'
		| 'native'
		| 'node-framework'
		| 'missing-entry'
		| 'cloudflare-builtin'
	chain: readonly string[]
}>

export type PluginTargetAnalysis = Readonly<{
	compatibleTargets: readonly HostTarget[]
	witnesses: readonly Witness[]
	/** Framework libraries that publish Plugins only through their companion export. */
	companionEntries?: ReadonlySet<string>
}>

export function targetConditions(target: HostTarget, require = false): string[] {
	const kind = require ? 'require' : 'import'
	if (target === 'node') return ['node', kind, 'module', 'default']
	if (target === 'embedded') return ['browser', 'worker', kind, 'module', 'default']
	return ['workerd', 'worker', kind, 'module', 'default']
}

const NODE_FRAMEWORK_EXPORTS = new Set(['@pluxel/host/sources'])
export const runtimeCodeFile: RegExp = /\.[cm]?[jt]sx?$/
const MAX_PACKAGE_HOPS = 3
const MAX_PACKAGE_FILES = 200

export function importTargetWitness(
	target: HostTarget,
	specifier: string,
	dynamic: boolean,
	chain: readonly string[],
): Witness | undefined {
	if (specifier.startsWith('node:') || builtins.has(specifier)) {
		if (target !== 'node')
			return { target, kind: dynamic ? 'dynamic-node-builtin' : 'node-builtin', chain }
	} else if (!dynamic) {
		if (target !== 'node' && specifier.endsWith('.node')) return { target, kind: 'native', chain }
		if (target !== 'node' && NODE_FRAMEWORK_EXPORTS.has(specifier))
			return { target, kind: 'node-framework', chain }
		if (target !== 'cloudflare' && specifier.startsWith('cloudflare:'))
			return { target, kind: 'cloudflare-builtin', chain }
	}
	return undefined
}

function isRequiredDependency(manifest: WorkspacePackageJson, name: string): boolean {
	return (
		Object.hasOwn(manifest.dependencies ?? {}, name) &&
		!Object.hasOwn(manifest.optionalDependencies ?? {}, name) &&
		!Object.hasOwn(manifest.peerDependencies ?? {}, name)
	)
}

type TargetImport = {
	specifier: string
	dynamic: boolean
	require?: true
	reachableTargets?: ReadonlySet<HostTarget>
}

const NODE_MODULES_SEGMENT = `${sep}node_modules${sep}`

function parseRawTargetImports(code: string, file: string): TargetImport[] | undefined {
	const module = readModuleImports(code, file, { commonjs: true })
	if (!module) return undefined
	const imports: TargetImport[] = []
	for (const { specifier, typeOnly, kind, require } of module.imports) {
		if (typeOnly) continue
		if (require) imports.push({ specifier, dynamic: false, require })
		else imports.push({ specifier, dynamic: kind === 'dynamic' })
	}
	return imports
}

export function parseTargetImports(code: string, file: string): TargetImport[] | undefined {
	const base = parseRawTargetImports(code, file)
	if (!base || base.length === 0 || !code.includes(PLUXEL_IMPORT_META_HINT)) return base

	const keyOf = (item: TargetImport): string =>
		`${item.specifier}\0${item.dynamic ? '1' : '0'}\0${item.require ? '1' : '0'}`
	const targetsByKey = new Map<string, Set<HostTarget>>()
	for (const target of HOST_TARGETS) {
		const prunedCode = pruneCodeForTarget(code, file, target)
		const prunedImports = parseRawTargetImports(prunedCode, 'module.mjs') ?? base
		for (const item of prunedImports) {
			const key = keyOf(item)
			let set = targetsByKey.get(key)
			if (!set) {
				set = new Set()
				targetsByKey.set(key, set)
			}
			set.add(target)
		}
	}

	const out: TargetImport[] = []
	for (const item of base) {
		const reachable = targetsByKey.get(keyOf(item))
		if (!reachable || reachable.size === 0) continue
		if (reachable.size === HOST_TARGETS.length) {
			out.push(item)
		} else {
			out.push({ ...item, reachableTargets: reachable })
		}
	}
	return out
}

export function readTargetImports(file: string): TargetImport[] {
	const imports = parseTargetImports(readFileSync(file, 'utf8'), file)
	if (!imports) throw new Error(`[pluxel:targets] Cannot parse ${file}`)
	return imports
}

type ExternalWitnessVerdict = Readonly<{
	kind: Witness['kind']
	relativeChain: readonly string[]
}>

type ExternalBoundaryResult = Readonly<{
	verdicts: readonly ExternalWitnessVerdict[]
	stopped: boolean
}>

/**
 * Reusable session for workspace-wide target checks. Shares native OXC resolvers,
 * physical file import facts, manifests, and immutable `node_modules` package verdicts
 * across packages while keeping each package's own manifest overrides isolated.
 */
export type TargetAnalysisSession = Readonly<{
	resolvers: Map<string, ResolverFactory>
	importCache: Map<string, ReturnType<typeof readTargetImports>>
	manifestCache: Map<string, WorkspacePackageJson>
	canonicalPaths: Map<string, string>
	installationCache: Map<string, string | null>
	externalVerdicts: Map<string, ExternalBoundaryResult>
}>

export function createTargetAnalysisSession(): TargetAnalysisSession {
	return Object.freeze({
		resolvers: new Map(),
		importCache: new Map(),
		manifestCache: new Map(),
		canonicalPaths: new Map(),
		installationCache: new Map(),
		externalVerdicts: new Map(),
	})
}

function getTargetResolver(
	session: TargetAnalysisSession,
	target: HostTarget,
	require = false,
): ResolverFactory {
	const key = `${target}${require ? ':require' : ''}`
	let resolver = session.resolvers.get(key)
	if (!resolver) {
		resolver = new ResolverFactory({
			conditionNames: targetConditions(target, require),
			mainFields: target === 'embedded' ? ['browser', 'module', 'main'] : ['module', 'main'],
			extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.node'],
			extensionAlias: sourceExtensionAliases,
		})
		session.resolvers.set(key, resolver)
	}
	return resolver
}

type PackageState = {
	files: Map<string, number>
	stopped: boolean
}

type Evaluation = {
	target: HostTarget
	packages: Map<string, PackageState>
}

type ImportEntry = {
	file: string
	owner: string
	hops: number
	evaluations: Evaluation[]
}

function companionExports(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
	const entries = Object.entries(value)
	const pluginEntry = entries.find(([name]) => name === './plugins')
	if (!pluginEntry || !hasExportCondition(pluginEntry[1], '@pluxel/hmr')) return undefined
	const library = entries.some(
		([name, target]) =>
			name !== './plugins' &&
			target &&
			typeof target === 'object' &&
			Object.hasOwn(target, '@pluxel/source'),
	)
	if (
		!library ||
		entries.some(
			([name, target]) => name !== './plugins' && hasExportCondition(target, '@pluxel/hmr'),
		)
	)
		return undefined
	return Object.fromEntries([pluginEntry])
}

/**
 * Inspect executable source exports and their installed dependency closure. The graph
 * uses physical paths and fresh per-target resolvers. It never loads modules or creates artifacts.
 */
export function analyzePluginTargets(
	packageJsonPath: string,
	manifest: WorkspacePackageJson = readRawManifest(packageJsonPath).data,
	options: {
		outDir?: string
		watchFile?: (path: string) => void
		session?: TargetAnalysisSession
	} = {},
): PluginTargetAnalysis {
	const watched = new Set<string>()
	function watch(file: string) {
		if (!options.watchFile || watched.has(file)) return
		watched.add(file)
		options.watchFile(file)
	}
	watch(packageJsonPath)
	const owner = realpathSync(packageJsonPath)
	const root = dirname(owner)
	watch(owner)
	let declared: readonly HostTarget[] | undefined
	try {
		declared = parsePluginTargets((manifest.pluxel as { targets?: unknown })?.targets)
	} catch {
		// Schema diagnostics are reported uniformly by collectPluginTargetIssues.
	}
	if (manifest.exports === undefined) return { compatibleTargets: HOST_TARGETS, witnesses: [] }
	const artifactRoot = (manifest.pluxel as { artifactRoot?: unknown })?.artifactRoot
	const output =
		typeof artifactRoot === 'string' ? resolve(root, artifactRoot) : resolve(root, 'dist')
	const session = options.session ?? createTargetAnalysisSession()
	const canCacheExternal = !options.watchFile
	const witnesses: Witness[] = []
	const excluded = new Set<HostTarget>()
	const seenWitnesses = new Set<string>()
	const { importCache, manifestCache, canonicalPaths, installationCache, externalVerdicts } =
		session
	const evaluations = HOST_TARGETS.map((target): Evaluation => ({
		target,
		packages: new Map(),
	}))

	function readManifest(path: string) {
		watch(path)
		if (path === owner) return manifest
		let value = manifestCache.get(path)
		if (!value) {
			try {
				value = readRawManifest(path).data
			} catch (cause) {
				throw new Error(`[pluxel:targets] Cannot read package manifest ${path}`, { cause })
			}
			manifestCache.set(path, value)
		}
		return value
	}

	function manifestPath(path: string) {
		watch(path)
		let canonical = canonicalPaths.get(path)
		if (!canonical) {
			canonical = realpathSync(path)
			canonicalPaths.set(path, canonical)
		}
		return canonical
	}

	function isInstalled(directory: string, name: string) {
		const key = `${directory}\0${name}`
		let installedRoot = installationCache.get(key)
		if (installedRoot === undefined) {
			installedRoot = findInstalledPackageRoot(directory, name)
			installationCache.set(key, installedRoot)
		}
		if (installedRoot !== null) watch(resolve(installedRoot, 'package.json'))
		return installedRoot !== null
	}

	function record(witness: Witness, state?: PackageState) {
		const key = JSON.stringify(witness)
		if (seenWitnesses.has(key)) return
		seenWitnesses.add(key)
		witnesses.push(witness)
		if (witness.kind === 'dynamic-node-builtin') return
		excluded.add(witness.target)
		// An authored compatibility claim can allow Node builtins. Continue through
		// that branch to detect any hard conflict concealed by the first warning.
		if (state && (witness.kind !== 'node-builtin' || !declared?.includes(witness.target)))
			state.stopped = true
	}

	function evaluateExternalBoundary(
		file: string,
		boundaryOwner: string,
		target: HostTarget,
		startHops: number,
		stopOnNodeBuiltin: boolean,
	): ExternalBoundaryResult {
		const cacheKey = `${target}\0${file}\0${MAX_PACKAGE_HOPS - startHops}\0${stopOnNodeBuiltin ? '1' : '0'}`
		const cached = externalVerdicts.get(cacheKey)
		if (cached) return cached

		const collected: ExternalWitnessVerdict[] = []
		const seen = new Set<string>()
		const packages = new Map<string, PackageState>()

		function recordLocal(
			kind: Witness['kind'],
			relativeChain: readonly string[],
			state?: PackageState,
		) {
			const key = `${kind}\0${relativeChain.join('\0')}`
			if (seen.has(key)) return
			seen.add(key)
			collected.push({ kind, relativeChain })
			if (kind === 'dynamic-node-builtin') return
			if (state && (kind !== 'node-builtin' || stopOnNodeBuiltin)) state.stopped = true
		}

		function walkExternal(
			currentFile: string,
			currentOwner: string,
			hops: number,
			relativeChain: readonly string[],
		): void {
			let state = packages.get(currentOwner)
			if (!state) {
				state = { files: new Map(), stopped: false }
				packages.set(currentOwner, state)
			}
			const previousDepth = state.files.get(currentFile)
			if (state.stopped || (previousDepth !== undefined && previousDepth <= hops)) return
			if (previousDepth === undefined && state.files.size >= MAX_PACKAGE_FILES) return
			state.files.set(currentFile, hops)
			const pkg = readManifest(currentOwner)
			if (target !== 'node' && (currentFile.endsWith('.node') || hasNativeMetadata(pkg))) {
				recordLocal('native', relativeChain, state)
				return
			}
			if (!runtimeCodeFile.test(currentFile)) return
			let imports = importCache.get(currentFile)
			if (!imports) {
				imports = readTargetImports(currentFile)
				importCache.set(currentFile, imports)
			}
			for (const { specifier, dynamic, require, reachableTargets } of imports) {
				if (state.stopped) break
				if (reachableTargets && !reachableTargets.has(target)) continue
				if (specifier === '#i18n' || specifier === '#i18n/messages') continue
				const nextChain = [...relativeChain, specifier]
				const name = readPackageName(specifier)
				const external = name !== null && name !== pkg.name
				const witness = importTargetWitness(target, specifier, dynamic, nextChain)
				if (witness) recordLocal(witness.kind, nextChain, state)
				if (
					witness ||
					dynamic ||
					specifier.includes(':') ||
					builtins.has(specifier) ||
					(external && (!isRequiredDependency(pkg, name) || hops === MAX_PACKAGE_HOPS))
				)
					continue
				const directory = dirname(currentFile)
				const hit = getTargetResolver(session, target, require).sync(directory, specifier)
				if (!hit.path) {
					if (external && isInstalled(directory, name))
						recordLocal('missing-entry', nextChain, state)
					continue
				}
				const nextOwner = hit.packageJsonPath ? manifestPath(hit.packageJsonPath) : currentOwner
				const nextHops = hops + Number(currentOwner !== nextOwner)
				if (nextHops > MAX_PACKAGE_HOPS) continue
				if (!external && nextOwner !== currentOwner) {
					const nextName = readManifest(nextOwner).name
					if (!nextName || !isRequiredDependency(pkg, nextName)) continue
				}
				if (nextOwner !== currentOwner && nextOwner.includes(NODE_MODULES_SEGMENT)) {
					let nestedState = packages.get(nextOwner)
					if (nestedState?.stopped) continue
					const nested = evaluateExternalBoundary(
						hit.path,
						nextOwner,
						target,
						nextHops,
						stopOnNodeBuiltin,
					)
					if (!nestedState) {
						nestedState = { files: new Map(), stopped: false }
						packages.set(nextOwner, nestedState)
					}
					for (const item of nested.verdicts) {
						recordLocal(item.kind, [...nextChain, ...item.relativeChain])
					}
					if (nested.stopped) nestedState.stopped = true
					continue
				}
				walkExternal(hit.path, nextOwner, nextHops, nextChain)
			}
		}

		walkExternal(file, boundaryOwner, startHops, [])
		const result: ExternalBoundaryResult = {
			verdicts: collected,
			stopped: packages.get(boundaryOwner)?.stopped === true,
		}
		externalVerdicts.set(cacheKey, result)
		return result
	}

	function visit(entry: ImportEntry, chain: readonly string[]): void {
		const { file, owner: path, hops } = entry
		watch(file)
		const pkg = readManifest(path)
		const active = new Map<Evaluation, PackageState>()
		for (const evaluation of entry.evaluations) {
			let state = evaluation.packages.get(path)
			if (!state) {
				state = { files: new Map(), stopped: false }
				evaluation.packages.set(path, state)
			}
			const previousDepth = state.files.get(file)
			if (state.stopped || (previousDepth !== undefined && previousDepth <= hops)) continue
			if (hops > 0 && previousDepth === undefined && state.files.size >= MAX_PACKAGE_FILES) continue
			state.files.set(file, hops)
			if (evaluation.target !== 'node' && (file.endsWith('.node') || hasNativeMetadata(pkg))) {
				record({ target: evaluation.target, kind: 'native', chain }, state)
			} else {
				active.set(evaluation, state)
			}
		}
		if (active.size === 0 || !runtimeCodeFile.test(file)) return
		let imports = importCache.get(file)
		if (!imports) {
			imports = readTargetImports(file)
			importCache.set(file, imports)
		}
		for (const { specifier, dynamic, require, reachableTargets } of imports) {
			if (specifier === '#i18n' || specifier === '#i18n/messages') continue
			const importChain = [...chain, specifier]
			const name = readPackageName(specifier)
			const external = name !== null && name !== pkg.name
			const children = new Map<string, ImportEntry>()
			for (const [evaluation, state] of active) {
				if (state.stopped) continue
				const { target } = evaluation
				if (reachableTargets && !reachableTargets.has(target)) continue
				const witness = importTargetWitness(target, specifier, dynamic, importChain)
				if (witness) record(witness, state)
				if (
					witness ||
					dynamic ||
					specifier.includes(':') ||
					builtins.has(specifier) ||
					(external && (!isRequiredDependency(pkg, name) || hops === MAX_PACKAGE_HOPS))
				)
					continue
				const directory = dirname(file)
				const hit = getTargetResolver(session, target, require).sync(directory, specifier)
				if (hit.packageJsonPath) watch(hit.packageJsonPath)
				if (!hit.path) {
					if (external && isInstalled(directory, name))
						record({ target, kind: 'missing-entry', chain: importChain }, state)
					continue
				}
				const nextOwner = hit.packageJsonPath ? manifestPath(hit.packageJsonPath) : path
				const nextHops = hops + Number(path !== nextOwner)
				if (nextHops > MAX_PACKAGE_HOPS) continue
				if (!external && nextOwner !== path) {
					const nextName = readManifest(nextOwner).name
					if (!nextName || !isRequiredDependency(pkg, nextName)) continue
				}
				if (canCacheExternal && nextOwner !== path && nextOwner.includes(NODE_MODULES_SEGMENT)) {
					let boundaryState = evaluation.packages.get(nextOwner)
					if (boundaryState?.stopped) continue
					const stopOnNodeBuiltin = !declared?.includes(target)
					const boundary = evaluateExternalBoundary(
						hit.path,
						nextOwner,
						target,
						nextHops,
						stopOnNodeBuiltin,
					)
					if (!boundaryState) {
						boundaryState = { files: new Map(), stopped: false }
						evaluation.packages.set(nextOwner, boundaryState)
					}
					for (const verdict of boundary.verdicts) {
						record({
							target,
							kind: verdict.kind,
							chain: [...importChain, ...verdict.relativeChain],
						})
					}
					if (boundary.stopped) boundaryState.stopped = true
					continue
				}
				const child = children.get(hit.path)
				if (child) child.evaluations.push(evaluation)
				else
					children.set(hit.path, {
						file: hit.path,
						owner: nextOwner,
						hops: nextHops,
						evaluations: [evaluation],
					})
			}
			for (const child of children.values()) {
				visit(child, child.owner === path ? [...chain, relative(root, child.file)] : importChain)
			}
		}
	}

	const companion = companionExports(manifest.exports)
	const entries = new Map<string, ImportEntry>()
	for (const evaluation of evaluations) {
		const sources = readSourceExportEntries(
			companion ?? manifest.exports,
			root,
			(message) => {
				throw new Error(`${packageJsonPath}: ${message}`)
			},
			true,
			targetConditions(evaluation.target),
		)
		for (const [subpath, file] of sources) {
			if (
				subpath === './control' ||
				[output, options.outDir].some((dir) => dir && dir !== root && file.startsWith(dir + sep))
			)
				continue
			const source = relative(root, file)
			if (isAbsolute(source) || source === '..' || source.startsWith(`..${sep}`))
				throw new Error(`[pluxel:targets] Public source export escapes its package: ${subpath}`)
			watch(file)
			const physical = realpathSync(file)
			const entry = entries.get(physical)
			if (entry) {
				if (!entry.evaluations.includes(evaluation)) entry.evaluations.push(evaluation)
			} else {
				entries.set(physical, { file: physical, owner, hops: 0, evaluations: [evaluation] })
			}
		}
	}
	for (const entry of entries.values()) visit(entry, [relative(root, entry.file)])
	return {
		compatibleTargets: HOST_TARGETS.filter((target) => !excluded.has(target)),
		witnesses,
		companionEntries: companion ? new Set(entries.keys()) : undefined,
	}
}
