import { isBuiltin } from 'node:module'
import { dirname, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { clearOxcResolveCache } from '@pluxel/rolldown/resolver/oxc'
import {
	createRunnableDevEnvironment,
	defaultClientConditions,
	defaultServerConditions,
	normalizePath,
	type DevEnvironment,
	type Plugin,
	type ResolvedConfig,
	type RunnableDevEnvironment,
	type ViteDevServer,
} from 'vite'
import type { EvaluatedModuleNode, ModuleRunner } from 'vite/module-runner'
import { createHostModuleClassifier } from './host-modules'
import { hostViteProfile } from './profile'

export const HOST_VITE_ENVIRONMENT = 'pluxel'

type HostEnvironmentState = {
	classifier: ReturnType<typeof createHostModuleClassifier>
	singletonFiles: Set<string>
	nativeFiles: Set<string>
	classifierInvalidators: Set<() => void>
}

const environments = new WeakMap<DevEnvironment, HostEnvironmentState>()
const protectedPackagesByConfig = new WeakMap<ResolvedConfig, Set<string>>()

function getProtectedPackages(config: ResolvedConfig): Set<string> {
	let set = protectedPackagesByConfig.get(config)
	if (!set) {
		set = new Set()
		protectedPackagesByConfig.set(config, set)
	}
	return set
}

export function registerHostProtectedPackages(
	config: ResolvedConfig,
	packages: Iterable<string>,
): void {
	const set = getProtectedPackages(config)
	for (const name of packages) set.add(name)
}

/** Own the Node SSR environment, including its runner and native module policy. */
export function hostEnvironment(): Plugin {
	return {
		name: 'pluxel:host-environment',
		apply: 'serve',
		config(config) {
			if (config.environments?.[HOST_VITE_ENVIRONMENT]?.dev?.createEnvironment) {
				throw new TypeError(
					'[host-vite] The pluxel environment is owned by hostVite(); remove its custom createEnvironment factory',
				)
			}
			const sourceConditions =
				hostViteProfile(config.plugins ?? []) === 'development'
					? ['@pluxel/hmr', '@pluxel/source']
					: []
			return {
				resolve: { tsconfigPaths: config.resolve?.tsconfigPaths ?? true },
				environments: {
					client: {
						resolve: { conditions: [...sourceConditions, ...defaultClientConditions] },
					},
					[HOST_VITE_ENVIRONMENT]: {
						consumer: 'server',
						dev: { createEnvironment: createHostEnvironment },
						resolve: {
							conditions: [...sourceConditions, ...defaultServerConditions],
							externalConditions: ['node', 'import', 'default'],
							preserveSymlinks: false,
							noExternal: true,
							external: [],
						},
					},
				},
			}
		},
		configResolved(config) {
			if (
				config.environments[HOST_VITE_ENVIRONMENT].dev.createEnvironment !== createHostEnvironment
			) {
				throw new TypeError(
					'[host-vite] Another plugin replaced the Host pluxel environment factory',
				)
			}
		},
	}
}

function createHostEnvironment(name: string, config: ResolvedConfig): RunnableDevEnvironment {
	const environment = createRunnableDevEnvironment(name, config, {
		runnerOptions: { hmr: false, sourcemapInterceptor: 'prepareStackTrace' },
	})
	const state: HostEnvironmentState = {
		classifier: createHostModuleClassifier({
			protectedPackages: getProtectedPackages(config),
		}),
		singletonFiles: new Set(),
		nativeFiles: new Set(),
		classifierInvalidators: new Set(),
	}
	environments.set(environment, state)
	const fetchModule = environment.fetchModule.bind(environment)
	// Vite exposes a runnable factory, but its class constructor is type-only.
	// Assemble the policy here before Vite initializes or exposes the environment.
	environment.fetchModule = async (id, importer, options) => {
		if (id.startsWith('data:') || isBuiltin(id)) return fetchModule(id, importer, options)
		// Vite already resolved root-relative and /@fs/ URLs during import analysis.
		// Reuse only an exact graph hit; format and singleton admission still run for each fetch.
		const physical = id.startsWith('/') ? environment.moduleGraph.urlToModuleMap.get(id) : undefined
		const resolved = physical?.id
			? physical
			: await environment.pluginContainer.resolveId(id, importer)
		if (resolved?.id && isAbsolute(resolved.id)) {
			const hasQuery = resolved.id.includes('?') || resolved.id.includes('#')
			const file = normalizePath(resolved.id.split(/[?#]/, 1)[0]!)
			const isSingleton = !hasQuery && state.singletonFiles.has(file)
			const decision = isSingleton || hasQuery ? null : await state.classifier.classifyFile(file)
			if (isSingleton || decision) {
				state.nativeFiles.add(file)
				return { externalize: pathToFileURL(file).href, type: decision?.format ?? 'module' }
			}
		}
		return fetchModule(id, importer, options)
	}
	return environment
}

function getHostEnvironmentState(environment: DevEnvironment): HostEnvironmentState {
	const state = environments.get(environment)
	if (!state) throw new TypeError('[host-vite] This operation requires the Host pluxel environment')
	return state
}

export function registerHostSingleton(environment: DevEnvironment, file: string): void {
	getHostEnvironmentState(environment).singletonFiles.add(normalizePath(file))
}

export function registerHostClassifierInvalidator(
	environment: DevEnvironment,
	invalidate: () => void,
): void {
	getHostEnvironmentState(environment).classifierInvalidators.add(invalidate)
}

export function invalidateHostModuleClassifiers(server: ViteDevServer): void {
	clearOxcResolveCache()
	// Vite caches package manifests independently of its module graph.
	const packageCache = (server.config as unknown as { packageCache?: Map<string, unknown> })
		.packageCache
	packageCache?.clear()
	const state = getHostEnvironmentState(server.environments[HOST_VITE_ENVIRONMENT])
	state.classifier.clear()
	for (const invalidate of state.classifierInvalidators) invalidate()
}

export function invalidateHostModuleClassifierFiles(
	server: ViteDevServer,
	files: Iterable<string>,
): void {
	const { classifier } = getHostEnvironmentState(server.environments[HOST_VITE_ENVIRONMENT])
	for (const file of files) classifier.invalidateFile(normalizePath(file))
}

/** Vite owns this environment's single runner and closes it after plugin cleanup. */
export function getHostModuleRunner(server: ViteDevServer): ModuleRunner {
	const environment = server.environments[HOST_VITE_ENVIRONMENT]
	getHostEnvironmentState(environment)
	return (environment as RunnableDevEnvironment).runner
}

export async function importHostModule<T = Record<string, unknown>>(
	server: ViteDevServer,
	id: string,
): Promise<T> {
	const runner = getHostModuleRunner(server)
	return runner.import<T>(id)
}

type CachedEvaluatedInputs = Readonly<{
	file: string
	entries: readonly (readonly [path: string, content: string])[]
}>

type InlineEvaluatedMeta = Readonly<{ code: string }>

type CapturedEvaluatedNode = Readonly<{
	rootIndex: number
	file: string
	meta: InlineEvaluatedMeta
}>

export type HostEvaluatedInputsSnapshot = Readonly<{
	read(): ReadonlyMap<string, string>
}>

// Split the directive token so bundlers/tools never confuse this constant with a real sourcemap comment.
const INLINE_SOURCEMAP_PREFIX = ['//# sourceMa', 'ppingURL=data:application/json;base64,'].join('')
const evaluatedInputCache = new WeakMap<object, CachedEvaluatedInputs>()

function parseInlineSourceMap(
	code: string,
	file: string,
): { resolvedSources: string[]; sourcesContent?: (string | null)[] } | null {
	const start = code.lastIndexOf(INLINE_SOURCEMAP_PREFIX)
	if (start === -1) return null
	if (start > 0 && code.charCodeAt(start - 1) !== 10 && code.charCodeAt(start - 1) !== 13) {
		return null
	}
	const dataStart = start + INLINE_SOURCEMAP_PREFIX.length
	let dataEnd = code.indexOf('\n', dataStart)
	if (dataEnd === -1) dataEnd = code.length
	if (code.charCodeAt(dataEnd - 1) === 13) dataEnd--
	const raw = JSON.parse(
		Buffer.from(code.slice(dataStart, dataEnd), 'base64').toString('utf8'),
	) as {
		sources?: (string | null)[]
		sourcesContent?: (string | null)[]
	}
	const originDir = dirname(file)
	const resolvedSources = (raw.sources ?? []).map((source) =>
		normalizePath(resolve(originDir, source || '')),
	)
	return { resolvedSources, sourcesContent: raw.sourcesContent }
}

function collectSourceMapInputs(
	file: string,
	meta: object,
	resolvedSources: readonly string[],
	sourcesContent: readonly (string | null)[] | undefined,
): readonly (readonly [path: string, content: string])[] {
	if (!sourcesContent?.length)
		throw new Error(`Evaluated module has no verifiable original input: ${file}`)
	const local = new Map<string, string>()
	for (const [index, source] of resolvedSources.entries()) {
		if (!isAbsolute(source) || source.includes('\0') || source.includes('/node_modules/')) continue
		const content = sourcesContent[index]
		if (typeof content !== 'string')
			throw new TypeError(`Evaluated source map omits its input: ${source}`)
		const path = normalizePath(source)
		if (local.has(path) && local.get(path) !== content)
			throw new Error(`Evaluated graph contains different inputs for ${path}`)
		local.set(path, content)
	}
	if (local.size === 0) throw new Error(`Evaluated module has no local source input: ${file}`)
	const entries = [...local] as const
	evaluatedInputCache.set(meta, { file, entries })
	return entries
}

function extractNodeEvaluatedInputs(
	graph: ModuleRunner['evaluatedModules'],
	node: EvaluatedModuleNode,
): readonly (readonly [path: string, content: string])[] {
	const meta = node.meta!
	const file = node.file!
	const cached = evaluatedInputCache.get(meta)
	if (cached && cached.file === file) return cached.entries
	const map = graph.getModuleSourceMapById(node.id)
	return collectSourceMapInputs(file, meta, map?.resolvedSources ?? [], map?.map.sourcesContent)
}

function extractMetaEvaluatedInputs(
	file: string,
	meta: InlineEvaluatedMeta,
): readonly (readonly [path: string, content: string])[] {
	const cached = evaluatedInputCache.get(meta)
	if (cached && cached.file === file) return cached.entries
	const map = parseInlineSourceMap(meta.code, file)
	return collectSourceMapInputs(file, meta, map?.resolvedSources ?? [], map?.sourcesContent)
}

function captureEvaluatedGraphNodes(
	server: ViteDevServer,
	roots: Iterable<string>,
): {
	normalizedRoots: readonly { raw: string; normalized: string }[]
	nodes: readonly { rootIndex: number; node: EvaluatedModuleNode }[]
} {
	const runner = getHostModuleRunner(server)
	const graph = runner.evaluatedModules
	const seen = new Set<string>()
	const normalizedRoots: { raw: string; normalized: string }[] = []
	const nodes: { rootIndex: number; node: EvaluatedModuleNode }[] = []
	let rootIndex = 0
	for (const root of roots) {
		const normalized = normalizePath(root)
		const rootModules = graph.getModulesByFile(normalized)
		if (!rootModules?.size) throw new Error(`Script entry has no evaluated source input: ${root}`)
		normalizedRoots.push({ raw: root, normalized })
		const queue = [...rootModules]
		for (let index = 0; index < queue.length; index++) {
			const node = queue[index]!
			if (seen.has(node.id)) continue
			seen.add(node.id)
			if (seen.size > 4096) throw new Error('Evaluated script graph exceeds 4096 modules')
			if (!node.meta || !('code' in node.meta)) continue
			for (const id of node.imports) {
				const dependency = graph.getModuleById(id) ?? graph.getModuleByUrl(id)
				if (dependency && !seen.has(dependency.id)) queue.push(dependency)
			}
			if (!node.file || !isAbsolute(node.file) || node.file.includes('/node_modules/')) continue
			nodes.push({ rootIndex, node })
		}
		rootIndex += 1
	}
	return { normalizedRoots, nodes }
}

function mergeEvaluatedEntries(
	normalizedRoots: readonly { raw: string; normalized: string }[],
	items: readonly {
		rootIndex: number
		entries: readonly (readonly [path: string, content: string])[]
	}[],
	crossRootConflictPrefix: string,
): ReadonlyMap<string, string> {
	const inputs = new Map<string, string>()
	const inputOrigin = new Map<string, number>()
	for (const { rootIndex, entries } of items) {
		for (const [path, content] of entries) {
			const existing = inputs.get(path)
			if (existing !== undefined && existing !== content) {
				if (inputOrigin.get(path) !== rootIndex)
					throw new Error(`${crossRootConflictPrefix}${path}`)
				throw new Error(`Evaluated graph contains different inputs for ${path}`)
			}
			inputs.set(path, content)
			if (!inputOrigin.has(path)) inputOrigin.set(path, rootIndex)
		}
	}
	for (const { raw, normalized } of normalizedRoots) {
		if (!inputs.has(normalized))
			throw new Error(`Script entry has no evaluated source input: ${raw}`)
	}
	return inputs
}

function collectEvaluatedInputsFromRoots(
	server: ViteDevServer,
	roots: Iterable<string>,
	crossRootConflictPrefix: string,
): ReadonlyMap<string, string> {
	const graph = getHostModuleRunner(server).evaluatedModules
	const { normalizedRoots, nodes } = captureEvaluatedGraphNodes(server, roots)
	return mergeEvaluatedEntries(
		normalizedRoots,
		nodes.map(({ rootIndex, node }) => ({
			rootIndex,
			entries: extractNodeEvaluatedInputs(graph, node),
		})),
		crossRootConflictPrefix,
	)
}

/**
 * Synchronously pin immutable evaluated module metadata for control verification,
 * deferring inline sourcemap parsing until control generation actually runs.
 */
export function captureHostEvaluatedInputsSnapshot(
	server: ViteDevServer,
	roots: Iterable<string>,
): HostEvaluatedInputsSnapshot {
	const { normalizedRoots, nodes } = captureEvaluatedGraphNodes(server, roots)
	const pinned: CapturedEvaluatedNode[] = nodes.map(({ rootIndex, node }) => ({
		rootIndex,
		file: node.file!,
		meta: node.meta as InlineEvaluatedMeta,
	}))
	let materialized: ReadonlyMap<string, string> | undefined
	let materializeError: { error: unknown } | undefined
	return Object.freeze({
		read(): ReadonlyMap<string, string> {
			if (materializeError) throw materializeError.error
			if (materialized) return materialized
			try {
				materialized = mergeEvaluatedEntries(
					normalizedRoots,
					pinned.map(({ rootIndex, file, meta }) => ({
						rootIndex,
						entries: extractMetaEvaluatedInputs(file, meta),
					})),
					'source_changed: evaluated roots contain different inputs for ',
				)
				return materialized
			} catch (error) {
				materializeError = { error }
				throw error
			}
		},
	})
}

/** Original inputs attached to the exact evaluated/cached module, never a fresh disk reread. */
export function collectHostEvaluatedInputs(
	server: ViteDevServer,
	entry: string,
): ReadonlyMap<string, string> {
	return collectEvaluatedInputsFromRoots(
		server,
		[entry],
		'Evaluated graph contains different inputs for ',
	)
}

/** Original inputs across multiple independent runner roots, visiting each evaluated node at most once. */
export function collectHostEvaluatedInputsForRoots(
	server: ViteDevServer,
	roots: Iterable<string>,
): ReadonlyMap<string, string> {
	return collectEvaluatedInputsFromRoots(
		server,
		roots,
		'source_changed: evaluated roots contain different inputs for ',
	)
}

export function invalidateHostModule(server: ViteDevServer, file: string): number {
	const runner = getHostModuleRunner(server)
	const queue = [...(runner.evaluatedModules.getModulesByFile(file) ?? [])]
	const seen = new Set<string>()
	let invalidated = 0
	while (queue.length > 0) {
		const current = queue.shift()!
		if (seen.has(current.id)) continue
		seen.add(current.id)
		// Vite retains reverse edges after clearing a previous evaluation’s imports.
		for (const importer of current.importers) {
			const importerModule = runner.evaluatedModules.getModuleById(importer)
			if (importerModule?.imports.has(current.id)) queue.push(importerModule)
		}
		runner.evaluatedModules.invalidateModule(current)
		invalidated++
	}
	return invalidated
}

type ViteSsrModuleGraphEntry = {
	file?: string | null
	importedModules?: Set<ViteSsrModuleGraphEntry>
}

export function collectHostImportFiles(server: ViteDevServer, entry: string): Set<string> {
	const files = new Set<string>([normalizePath(entry)])
	const queue = [
		...(server.environments[HOST_VITE_ENVIRONMENT].moduleGraph.getModulesByFile(entry) ?? []),
	] as ViteSsrModuleGraphEntry[]
	const seen = new Set<ViteSsrModuleGraphEntry>()

	while (queue.length > 0) {
		const module = queue.shift()!
		if (seen.has(module)) continue
		seen.add(module)
		// Native imports are shared process identities, outside this runner's reload
		// closure. Traversing Core here would invalidate every unrelated plugin.
		if (
			module.file &&
			getHostEnvironmentState(server.environments[HOST_VITE_ENVIRONMENT]).nativeFiles.has(
				normalizePath(module.file),
			)
		)
			continue
		// Compiler helpers can have a virtual `file` ID. Traverse their imports, but only
		// physical inputs participate in filesystem observation and accepted byte snapshots.
		if (module.file && isAbsolute(module.file) && !module.file.includes('\0'))
			files.add(normalizePath(module.file))
		for (const imported of module.importedModules ?? []) {
			if (!seen.has(imported)) queue.push(imported)
		}
	}
	return files
}

export function invalidateHostModuleGraphFiles(
	server: ViteDevServer,
	files: Iterable<string>,
): number {
	const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
	let invalidated = 0
	for (const file of files) {
		for (const module of graph.getModulesByFile(file) ?? []) {
			graph.invalidateModule(module)
			invalidated++
		}
	}
	return invalidated
}

export function isHostNativeModule(server: ViteDevServer, file: string): boolean {
	return getHostEnvironmentState(server.environments[HOST_VITE_ENVIRONMENT]).nativeFiles.has(
		normalizePath(file),
	)
}
