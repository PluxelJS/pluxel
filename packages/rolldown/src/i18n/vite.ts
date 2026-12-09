import { realpathSync } from 'node:fs'
import { normalize, resolve } from 'pathe'
import type { DevEnvironment, EnvironmentModuleNode, Plugin, ViteDevServer } from 'vite'
import { paraglideViteBuildPlugin } from './vite-build'
import { isParaglideGeneratedFile } from './bundler'
import { ParaglideManifestError } from './manifest'
import {
	compilePluxelParaglide,
	ensureParaglideForImport,
	isPluxelParaglideImport,
	paraglideImportPackageRoot,
	PLUXEL_PARAGLIDE_SETTINGS,
	readPluxelParaglideProject,
	type CompiledPluxelParaglideProject,
	type PluxelParaglideProject,
} from './paraglide'

type ViteProject = {
	root: string
	settingsPath: string
	environments: Set<string>
	failedImporters: Map<string, Set<string>>
	project?: PluxelParaglideProject
	manifestFailed?: boolean
}

export type ParaglideViteUpdates = Readonly<{
	tracks(file: string): boolean
	isGenerated(file: string): boolean
	/** Compile eligible projects before the Host invalidates its evaluated modules. */
	prepare(files?: readonly string[]): Promise<readonly string[]>
}>

/** Prepare package-local #i18n imports in a standalone Vite build or dev server. */
export function pluxelParaglideVitePlugin(options: { root?: string } = {}): Plugin {
	return {
		...createParaglideViteIntegration(options).plugin,
		config(config) {
			if (config.server?.watch === null) return undefined
			return { server: { watch: { ignored: ['**/.pluxel/**'] } } }
		},
	}
}

export function createParaglideViteIntegration(
	options: { root?: string } = {},
	host?: { environment: string; watch(files: readonly string[]): Promise<void> },
): { plugin: Plugin; updates: ParaglideViteUpdates } {
	const projects = new Map<string, ViteProject>()
	const cache = new Map<string, Promise<CompiledPluxelParaglideProject | undefined>>()
	let server: ViteDevServer | undefined
	let watchTail: Promise<void> = Promise.resolve()
	function register(root: string, environment: string): ViteProject {
		let state = projects.get(root)
		if (!state) {
			state = {
				root,
				settingsPath: resolve(root, PLUXEL_PARAGLIDE_SETTINGS),
				environments: new Set(),
				failedImporters: new Map(),
			}
			projects.set(root, state)
		}
		state.environments.add(environment)
		return state
	}

	function prepare(state: ViteProject): Promise<CompiledPluxelParaglideProject | undefined> {
		const pending = (async () => {
			await observe(state)
			// Discover the inputs before compiling so correcting bad messages can retry a cold load.
			const project = server
				? await readPluxelParaglideProject(state.root).catch((): undefined => undefined)
				: undefined
			if (project) {
				state.project = project
				await observe(state)
			}
			const compiled = await compilePluxelParaglide(state.root).catch((error) => {
				if (error instanceof ParaglideManifestError) state.manifestFailed = true
				throw error
			})
			if (compiled) {
				state.project = compiled
				state.manifestFailed = false
				await observe(state)
			} else if (state.project) throw new Error(`[pluxel:i18n] Missing ${state.settingsPath}`)
			return compiled
		})()
		cache.set(state.root, pending)
		void pending.catch(() => {
			if (cache.get(state.root) === pending) cache.delete(state.root)
		})
		return pending
	}

	async function observe(state: ViteProject): Promise<void> {
		if (!server) return
		const project = state.project
		const inputs = (item: ViteProject) => {
			const manifest = resolve(item.root, 'package.json')
			if (!item.project) return [item.settingsPath, manifest]
			return item.manifestFailed ? [...item.project.watchFiles, manifest] : item.project.watchFiles
		}
		server.watcher.add([...(project?.watchRoots ?? []), ...inputs(state)])
		if (!host || !state.environments.has(host.environment)) return
		// Serialize watcher replacements while independent package resolutions run in parallel.
		const pending = watchTail.then(() =>
			host.watch(matchingProjects(host.environment).flatMap(inputs)),
		)
		watchTail = pending.catch(() => {})
		await pending
	}

	function matchingProjects(environment: string, files?: readonly string[]): ViteProject[] {
		return [...projects.values()].filter(
			(state) =>
				state.environments.has(environment) &&
				(!files ||
					files.some(
						(file) =>
							file === state.settingsPath ||
							((!state.project || state.manifestFailed) &&
								file === resolve(state.root, 'package.json')) ||
							state.project?.matchesSource(file),
					)),
		)
	}

	async function refresh(states: readonly ViteProject[]): Promise<ReadonlySet<string>> {
		const compiled = await Promise.all(states.map(prepare))
		return new Set(compiled.flatMap((project) => (project ? [project.outdir] : [])))
	}

	const plugin: Plugin = {
		name: 'pluxel:paraglide',
		enforce: 'pre',
		configureServer(value) {
			server = value
		},
		applyToEnvironment(environment) {
			return environment.config.command === 'build'
				? paraglideViteBuildPlugin(
						resolve(options.root ?? environment.config.root),
						environment.getTopLevelConfig(),
					)
				: true
		},
		async buildStart() {
			const root = resolve(options.root ?? this.environment.config.root)
			const canonical = normalize(realpathSync.native(root))
			try {
				const pending = cache.get(canonical) ?? compilePluxelParaglide(canonical)
				const project = await pending
				if (!project) return
				const state = register(canonical, this.environment.name)
				state.project = project
				cache.set(canonical, pending)
				await observe(state)
			} catch (cause) {
				if (cause instanceof ParaglideManifestError) throw cause
				// Keep the dev watcher alive so fixing the catalog can complete a cold start.
				const state = register(canonical, this.environment.name)
				state.project = await readPluxelParaglideProject(canonical).catch(
					(): undefined => undefined,
				)
				await observe(state)
				this.warn(cause instanceof Error ? cause : String(cause))
			}
		},
		async resolveId(source, importer) {
			if (!isPluxelParaglideImport(source)) return null
			const root = paraglideImportPackageRoot(importer)
			const environment = this.environment.name
			const firstUse = root !== undefined && !projects.get(root)?.environments.has(environment)
			const state = root === undefined ? undefined : register(root, environment)
			try {
				const project = await ensureParaglideForImport(source, importer, { cache })
				if (state && project && (state.project !== project || state.manifestFailed || firstUse)) {
					state.project = project
					state.manifestFailed = false
					await observe(state)
				}
			} catch (error) {
				if (state) {
					if (error instanceof ParaglideManifestError) state.manifestFailed = true
					const pending = cache.get(state.root)
					void pending?.catch(() => {
						if (cache.get(state.root) === pending) cache.delete(state.root)
					})
					const failed = state.failedImporters.get(environment) ?? new Set<string>()
					failed.add(normalize(importer!.split(/[?#]/, 1)[0]!))
					state.failedImporters.set(environment, failed)
					// Keep observing authored inputs even when their first compile fails.
					state.project ??= await readPluxelParaglideProject(state.root).catch(
						(): undefined => undefined,
					)
					await observe(state)
				}
				throw error
			}
			return null
		},
		async hotUpdate({ file, modules, read, timestamp, type }) {
			const states = matchingProjects(this.environment.name, [file]).filter(
				(state) => !host || !state.environments.has(host.environment),
			)
			if (states.length === 0) return undefined
			if (type === 'update') await read()
			const roots = await refresh(states)
			const graph = this.environment.moduleGraph
			const files = affectedFiles(this.environment, roots, states)
			const updates = new Set(modules)
			const invalidated = new Set<EnvironmentModuleNode>()
			for (const path of files) {
				for (const module of graph.getModulesByFile(path) ?? []) {
					graph.invalidateModule(module, invalidated, timestamp, true)
					updates.add(module)
				}
			}
			return [...updates]
		},
	}
	return {
		plugin,
		updates: {
			tracks: (file) =>
				host !== undefined && matchingProjects(host.environment, [normalize(file)]).length > 0,
			isGenerated: isParaglideGeneratedFile,
			async prepare(files) {
				if (!server || !host) return []
				const states = matchingProjects(host.environment, files)
				if (states.length === 0) return []
				const roots = await refresh(states)
				return affectedFiles(server.environments[host.environment], roots, states)
			},
		},
	}
}

function affectedFiles(
	environment: DevEnvironment,
	roots: ReadonlySet<string>,
	states: readonly ViteProject[],
): string[] {
	const prefixes = [...roots].map((root) => `${root}/`)
	const files = new Set(
		[...environment.moduleGraph.fileToModulesMap.keys()].filter((file) =>
			prefixes.some((prefix) => file.startsWith(prefix)),
		),
	)
	for (const state of states) {
		for (const file of state.failedImporters.get(environment.name) ?? []) files.add(file)
		state.failedImporters.delete(environment.name)
	}
	return [...files]
}
