import { readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { HOST_TARGETS, parsePluginTargets, type HostTarget } from '@pluxel/core/plugin-targets'
import { parseSync, visitorKeys } from 'oxc-parser'
import { ResolverFactory } from 'oxc-resolver'
import {
	builtins,
	collectNodeModuleImports,
	hasNativeMetadata,
	readPackageName,
} from '../artifacts/node-module-imports'
import { findInstalledPackageRoot } from '../resolver/installed-package'
import {
	getLangFromId,
	parseStandaloneWithLang,
	readLiteralString,
	visitAstNodes,
	type EstreeNode,
} from '../compiler/ast'
import { readImportSource } from '../compiler/imports'
import { hasExportCondition, readSourceExportEntries } from '../source-exports'
import { readRawManifest } from '../workspace/manifest'
import type { WorkspacePackageJson } from '../workspace/package-json'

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

export const targetConditions: Record<HostTarget, string[]> = {
	node: ['node', 'import', 'module', 'default'],
	embedded: ['browser', 'worker', 'import', 'module', 'default'],
	cloudflare: ['workerd', 'worker', 'import', 'module', 'default'],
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
		if (dynamic) return { target, kind: 'dynamic-node-builtin', chain }
		if (target !== 'node') return { target, kind: 'node-builtin', chain }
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

type TargetImport = { specifier: string; dynamic: boolean; require?: true }

const EMPTY_REEXPORT_PATTERN =
	/\bexport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*\{(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*\}(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*from\b/

function collectRequireImportsFromAst(
	ast: NonNullable<ReturnType<typeof parseStandaloneWithLang>>,
	imports: TargetImport[],
): void {
	// Published dependencies or generated output may use CommonJS require().
	visitAstNodes(ast as unknown as EstreeNode, visitorKeys, (node) => {
		if (node.type !== 'CallExpression' || !Array.isArray(node.arguments)) return
		const callee = node.callee as { type?: string; name?: string } | undefined
		if (callee?.type !== 'Identifier' || callee.name !== 'require') return
		const specifier = readLiteralString(node.arguments[0])
		if (specifier) imports.push({ specifier, dynamic: false, require: true })
	})
}

export function collectTargetImportsFromAst(
	ast: NonNullable<ReturnType<typeof parseStandaloneWithLang>>,
	includeRequire: boolean,
): TargetImport[] {
	const imports: TargetImport[] = collectNodeModuleImports(ast).map(({ specifier, kind }) => ({
		specifier,
		dynamic: kind === 'dynamic',
	}))
	if (includeRequire) collectRequireImportsFromAst(ast, imports)
	return imports
}

function readDynamicImportSpecifier(raw: string): string | null {
	if (raw.length >= 2) {
		const quote = raw[0]
		if (
			(quote === "'" || quote === '"' || quote === '`') &&
			raw[raw.length - 1] === quote &&
			!raw.includes('\\') &&
			(quote !== '`' || !raw.includes('${'))
		) {
			return raw.slice(1, -1)
		}
	}
	const parsed = parseSync('dynamic-import.js', `import(${raw})`, {
		lang: 'js',
		sourceType: 'module',
	})
	if (parsed.errors.length > 0) return null
	const statement = parsed.program.body[0] as
		| { type?: string; expression?: { type?: string; source?: unknown } }
		| undefined
	return statement?.type === 'ExpressionStatement' &&
		statement.expression?.type === 'ImportExpression'
		? readImportSource(statement.expression.source)
		: null
}

const NODE_MODULES_SEGMENT = `${sep}node_modules${sep}`

export function readTargetImports(file: string): TargetImport[] {
	const code = readFileSync(file, 'utf8')
	// Keep AST-based filtering for TypeScript files so type-only imports/re-exports are erased.
	if (!/\.[cm]?jsx?$/.test(file)) {
		// Third-party dependency files should not evict author source ASTs from the shared cache.
		const ast = parseStandaloneWithLang(code, file, {
			cache: !file.includes(NODE_MODULES_SEGMENT),
		})
		if (!ast) throw new Error(`[pluxel:targets] Cannot parse ${file}`)
		return collectTargetImportsFromAst(ast, false)
	}

	const includeRequire = /\.[cm]?js$/.test(file)
	const parsed = parseSync(file, code, {
		lang: getLangFromId(file),
		sourceType: file.endsWith('.cjs') ? 'commonjs' : 'module',
	})
	if (parsed.errors.length > 0) throw new Error(`[pluxel:targets] Cannot parse ${file}`)
	// oxc-parser omits `export {} from '...'` from module.staticExports; fall back to AST there.
	if (EMPTY_REEXPORT_PATTERN.test(code)) {
		return collectTargetImportsFromAst(parsed.program, includeRequire)
	}

	const imports: TargetImport[] = []
	const { staticImports, staticExports, dynamicImports } = parsed.module
	const seenStaticStarts = new Set<number>()
	for (const imp of staticImports) seenStaticStarts.add(imp.moduleRequest.start)
	const reexports: Array<{ start: number; specifier: string }> = []
	for (const exp of staticExports) {
		for (const entry of exp.entries) {
			const req = entry.moduleRequest
			if (req && !seenStaticStarts.has(req.start)) {
				seenStaticStarts.add(req.start)
				reexports.push({ start: exp.start, specifier: req.value })
				break
			}
		}
	}
	// Merge staticImports and staticExports in source order without touching parsed.program.
	let i = 0
	let j = 0
	while (i < staticImports.length && j < reexports.length) {
		const imp = staticImports[i]!
		const exp = reexports[j]!
		if (imp.start <= exp.start) {
			if (imp.moduleRequest.value)
				imports.push({ specifier: imp.moduleRequest.value, dynamic: false })
			i++
		} else {
			if (exp.specifier) imports.push({ specifier: exp.specifier, dynamic: false })
			j++
		}
	}
	while (i < staticImports.length) {
		const specifier = staticImports[i++]!.moduleRequest.value
		if (specifier) imports.push({ specifier, dynamic: false })
	}
	while (j < reexports.length) {
		const specifier = reexports[j++]!.specifier
		if (specifier) imports.push({ specifier, dynamic: false })
	}
	for (const dyn of dynamicImports) {
		const raw = code.slice(dyn.moduleRequest.start, dyn.moduleRequest.end)
		const specifier = readDynamicImportSpecifier(raw)
		if (specifier) imports.push({ specifier, dynamic: true })
	}
	if (includeRequire && (/\brequire\b/.test(code) || code.includes('\\u'))) {
		collectRequireImportsFromAst(parsed.program, imports)
	}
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
	resolvers: Map<HostTarget, ResolverFactory>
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

function getTargetResolver(session: TargetAnalysisSession, target: HostTarget): ResolverFactory {
	let resolver = session.resolvers.get(target)
	if (!resolver) {
		resolver = new ResolverFactory({
			conditionNames: targetConditions[target],
			mainFields: target === 'embedded' ? ['browser', 'module', 'main'] : ['module', 'main'],
			extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.node'],
			extensionAlias: {
				'.js': ['.js', '.ts', '.tsx'],
				'.mjs': ['.mjs', '.mts'],
				'.cjs': ['.cjs', '.cts'],
			},
		})
		session.resolvers.set(target, resolver)
	}
	return resolver
}

type PackageState = {
	files: Map<string, number>
	stopped: boolean
}

type Evaluation = {
	target: HostTarget
	resolver: ResolverFactory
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
		resolver: getTargetResolver(session, target),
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
		resolver: ResolverFactory,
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
			for (const { specifier, dynamic } of imports) {
				if (state.stopped) break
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
				const hit = resolver.sync(directory, specifier)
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
						resolver,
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
		for (const { specifier, dynamic } of imports) {
			if (specifier === '#i18n' || specifier === '#i18n/messages') continue
			const importChain = [...chain, specifier]
			const name = readPackageName(specifier)
			const external = name !== null && name !== pkg.name
			const children = new Map<string, ImportEntry>()
			for (const [evaluation, state] of active) {
				if (state.stopped) continue
				const { target, resolver } = evaluation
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
				const hit = resolver.sync(directory, specifier)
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
						resolver,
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
			targetConditions[evaluation.target],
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
