import { isAbsolute } from 'node:path'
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
import type { ModuleRunner } from 'vite/module-runner'
import { createHostModuleClassifier } from './host-modules'
import { hostViteProfile } from './profile'

export const HOST_VITE_ENVIRONMENT = 'pluxel'

type HostEnvironmentState = {
	classifier: ReturnType<typeof createHostModuleClassifier>
	singletonFiles: Set<string>
	nativeFiles: Set<string>
}

const environments = new WeakMap<DevEnvironment, HostEnvironmentState>()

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
		classifier: createHostModuleClassifier(),
		singletonFiles: new Set(),
		nativeFiles: new Set(),
	}
	environments.set(environment, state)
	const fetchModule = environment.fetchModule.bind(environment)
	// Vite exposes a runnable factory, but its class constructor is type-only.
	// Assemble the policy here before Vite initializes or exposes the environment.
	environment.fetchModule = async (id, importer, options) => {
		// Vite already resolved filesystem URLs during import analysis. Reuse only
		// an exact graph hit; format and singleton admission still run for each fetch.
		const physical = id.startsWith('/@fs/')
			? environment.moduleGraph.urlToModuleMap.get(id)
			: undefined
		const resolved = physical?.id
			? physical
			: await environment.pluginContainer.resolveId(id, importer)
		if (resolved?.id && isAbsolute(resolved.id)) {
			const file = normalizePath(resolved.id.split(/[?#]/, 1)[0]!)
			const decision = state.singletonFiles.has(file)
				? null
				: await state.classifier.classifyFile(file)
			if (state.singletonFiles.has(file) || decision) {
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

export function invalidateHostModuleClassifiers(server: ViteDevServer): void {
	clearOxcResolveCache()
	// Vite caches package manifests independently of its module graph.
	const packageCache = (server.config as unknown as { packageCache?: Map<string, unknown> })
		.packageCache
	packageCache?.clear()
	getHostEnvironmentState(server.environments[HOST_VITE_ENVIRONMENT]).classifier.clear()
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

/** Original inputs attached to the exact evaluated/cached module, never a fresh disk reread. */
export function collectHostEvaluatedInputs(
	server: ViteDevServer,
	entry: string,
): ReadonlyMap<string, string> {
	const runner = getHostModuleRunner(server)
	const graph = runner.evaluatedModules
	const queue = [...(graph.getModulesByFile(normalizePath(entry)) ?? [])]
	const seen = new Set<string>()
	const inputs = new Map<string, string>()
	while (queue.length > 0) {
		const node = queue.shift()!
		if (seen.has(node.id)) continue
		seen.add(node.id)
		if (seen.size > 4096) throw new Error('Evaluated script graph exceeds 4096 modules')
		if (!node.meta || !('code' in node.meta)) continue
		for (const id of node.imports) {
			const dependency = graph.getModuleById(id) ?? graph.getModuleByUrl(id)
			if (dependency) queue.push(dependency)
		}
		if (!node.file || !isAbsolute(node.file) || node.file.includes('/node_modules/')) continue
		const map = graph.getModuleSourceMapById(node.id)
		if (!map?.map.sourcesContent?.length)
			throw new Error(`Evaluated module has no verifiable original input: ${node.file}`)
		let original = false
		for (const [index, source] of map.resolvedSources.entries()) {
			if (!isAbsolute(source) || source.includes('\0') || source.includes('/node_modules/'))
				continue
			const content = map.map.sourcesContent[index]
			if (typeof content !== 'string')
				throw new Error(`Evaluated source map omits its input: ${source}`)
			const path = normalizePath(source)
			if (inputs.has(path) && inputs.get(path) !== content)
				throw new Error(`Evaluated graph contains different inputs for ${path}`)
			inputs.set(path, content)
			original = true
		}
		if (!original) throw new Error(`Evaluated module has no local source input: ${node.file}`)
	}
	if (!inputs.has(normalizePath(entry)))
		throw new Error(`Script entry has no evaluated source input: ${entry}`)
	return inputs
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
