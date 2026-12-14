import { normalizePath, type EnvironmentModuleNode, type ViteDevServer } from 'vite'
import type { EvaluatedModuleNode } from 'vite/module-runner'
import type { HostPluginControls } from './control'
import type { HostViteChange } from './driver'
import {
	getHostModuleRunner,
	invalidateHostModuleClassifierFiles,
	invalidateHostModuleClassifiers,
	HOST_VITE_ENVIRONMENT,
} from './environment'

export function invalidateHostChangedModules(options: {
	server: ViteDevServer
	changes: readonly Readonly<{
		file: string
		type?: HostViteChange['type']
		allowMissing: boolean
	}>[]
	controls?: Pick<HostPluginControls, 'owners' | 'declarationRoots'>
	applicationFiles: ReadonlySet<string>
	recoverMissingImports: boolean
	/** A rejected candidate can leave transforms whose semantic facts were rolled back. */
	recovering?: boolean
	/** Only old dependencies whose evaluated bytes changed may be evicted. */
	changedDependencies?: readonly string[]
}): void {
	const { server, changes, applicationFiles, recoverMissingImports } = options
	const queue: EnvironmentModuleNode[] = []
	const seen = new Set<EnvironmentModuleNode>()
	const invalidatedGraph = new Set<EnvironmentModuleNode>()
	// The watcher path is the direct update authority. Keep it alongside graph IDs/files because
	// Vite may index a package-root module through its symlink while semantic transforms use the
	// physical file (or vice versa).
	const rootsByFile = new Set<string>()
	const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
	let retryApplication = recoverMissingImports
	const enqueue = (file: string): boolean => {
		rootsByFile.add(normalizePath(file))
		const changed = graph.getModulesByFile(file)
		if (!changed?.size) return false
		for (const mod of changed) queue.push(mod)
		return true
	}
	const owners = new Set<string>()
	for (const change of changes) {
		const affected = options.controls?.owners.get(change.file)
		if (affected) for (const owner of affected) owners.add(owner)
		if (enqueue(change.file) || change.allowMissing) continue
		const roots = options.controls?.declarationRoots
		if (
			change.type === 'update' &&
			roots?.size &&
			affected?.size &&
			/\.[cm]?[jt]sx?$/.test(change.file) &&
			!applicationFiles.has(change.file)
		) {
			// TypeScript may erase the import even from emitted declarations, e.g. an
			// inferred primitive return type. Include every current declaration root.
			for (const root of roots) owners.add(root)
		} else retryApplication = true
	}
	for (const file of owners) {
		if (!enqueue(file)) retryApplication = true
	}
	// New producer entries don't evict unrelated fixed plugins; unresolved imports do.
	if (retryApplication) {
		for (const file of applicationFiles) enqueue(file)
	}
	for (const file of options.changedDependencies ?? []) enqueue(file)

	// Vite already propagates invalidation to static importers, retaining eligible
	// transforms. Direct roots still need a hard invalidation even when reached via
	// another root. The runner below must always reevaluate the entire closure.
	const roots = queue.length
	const reuse =
		!retryApplication &&
		!options.recovering &&
		!options.changedDependencies?.length &&
		changes.every((change) => change.type === 'update' && /\.[cm]?[jt]sx?$/.test(change.file))
	const targetedClassifiers =
		reuse &&
		changes.length > 0 &&
		changes.every((change) => !normalizePath(change.file).includes('/node_modules/'))
	if (targetedClassifiers) {
		const classifierFiles = new Set<string>(rootsByFile)
		for (let index = 0; index < roots; index++) {
			const file = queue[index]?.file
			if (file) classifierFiles.add(file)
		}
		invalidateHostModuleClassifierFiles(server, classifierFiles)
	} else {
		invalidateHostModuleClassifiers(server)
	}
	for (let index = 0; index < queue.length; index++) {
		const mod = queue[index]!
		if (seen.has(mod)) continue
		seen.add(mod)
		if (
			!reuse ||
			index < roots ||
			!invalidatedGraph.has(mod) ||
			mod.info?.meta.pluxelLocalTransform !== true
		)
			graph.invalidateModule(mod, invalidatedGraph)
		for (const importer of mod.importers ?? []) queue.push(importer)
	}
	// Invalidate the evaluated namespace once per batch, including console importers.
	const runner = getHostModuleRunner(server)
	const evaluated: EvaluatedModuleNode[] = []
	// A direct edit invalidates all queries for a file. Indirect propagation follows
	// exact module IDs: the catalog and assembly share a file, but not their imports.
	for (const file of rootsByFile) {
		for (const module of runner.evaluatedModules.getModulesByFile(file) ?? [])
			evaluated.push(module)
	}
	for (const mod of seen) {
		const module = mod.id && runner.evaluatedModules.getModuleById(mod.id)
		if (module) evaluated.push(module)
	}
	const visited = new Set<string>()
	for (let index = 0; index < evaluated.length; index++) {
		const current = evaluated[index]!
		if (visited.has(current.id)) continue
		visited.add(current.id)
		// Vite retains reverse edges after clearing a previous evaluation’s imports.
		for (const importer of current.importers) {
			const module = runner.evaluatedModules.getModuleById(importer)
			if (module?.imports.has(current.id)) evaluated.push(module)
		}
		runner.evaluatedModules.invalidateModule(current)
	}
}
