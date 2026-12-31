import type { Context } from '@pluxel/core'
import { installedPackageFacts } from '@pluxel/host/internal'
import { resolveNodeModuleHost } from '@pluxel/services/internal'
import type { NodeModuleSourceAnalysis } from '@pluxel/rolldown/internal/node-artifact'
import type { FSWatcher } from 'chokidar'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { dirname, join, normalize, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readNodeModuleDeclaration, type NodeModuleDeclaration } from '../node/declaration'
import { nodeArtifactRoot, readNodeInventory } from '../node/packaged-artifacts'
import type { NodeModuleSourceSubscription } from '../node/service'

export type NodeArtifactCompilerOptions = Readonly<{
	root?: string
	cacheDir?: string
	/** Watch and reconcile automatically for standalone hosts. Defaults to true. */
	watch?: boolean
}>

/** Prepared Node artifacts are committed synchronously before their consumers are notified. */
export type NodeArtifactCandidate = Readonly<{
	commit(): undefined
	afterCommit(): Promise<void>
	rollback(): undefined
}>

type NodeModuleListener = {
	onUpdate: (url: URL) => void | Promise<void>
	onError: (error: unknown) => void
	url?: URL
}
type NodeModuleCompileEntry = {
	key: string
	entryPath: string
	watchFiles: Set<string>
	observedPaths: Set<string>
	i18nProjects: Map<string, NodeModuleSourceAnalysis['i18nProjects'][number]>
	listeners: Set<NodeModuleListener>
	watcher?: FSWatcher
	finishWatch?: () => void
	activeUrl?: URL
	dirty: boolean
	task?: Promise<void>
}
type PreparedNodeModule = {
	entry: NodeModuleCompileEntry
	url: URL
	watchFiles: Set<string>
	i18nProjects: NodeModuleSourceAnalysis['i18nProjects']
}

const NODE_ARTIFACT_BUILD_CONCURRENCY = 2
const ARTIFACT_CACHE_KEEP = 5

function toPosix(path: string): string {
	return normalize(path.replaceAll('\\', '/')).replaceAll('\\', '/')
}

/** Shared Node source compiler used by standalone Host and Runtime development assemblies. */
export class NodeArtifactCompiler {
	private readonly nodeEntries = new Map<string, NodeModuleCompileEntry>()
	private readonly pendingInventories = new Map<string, ReturnType<typeof readNodeInventory>>()
	private activeNodeBuilds = 0
	private readonly nodeBuildWaiters: Array<() => void> = []
	private readonly tasks = new Set<Promise<unknown>>()
	private closeTask?: Promise<void>
	private readonly root: string
	private readonly cacheDir: string
	private readonly watchSources: boolean

	constructor(
		private readonly ctx: Context,
		options: NodeArtifactCompilerOptions = {},
		private readonly observe?: (paths: readonly string[]) => void,
	) {
		this.root = toPosix(resolve(options.root ?? process.cwd()))
		this.cacheDir = toPosix(
			resolve(options.cacheDir ?? resolve(this.root, '.pluxel/plugin-artifacts')),
		)
		this.watchSources = options.watch ?? true
	}

	dispose(): Promise<void> {
		if (this.closeTask) return this.closeTask
		this.closeTask = (async () => {
			const entries = [...this.nodeEntries.values()]
			const closing = Promise.allSettled(entries.map((entry) => this.release(entry)))
			await Promise.allSettled(this.tasks)
			for (const result of await closing) {
				if (result.status === 'rejected') throw result.reason
			}
		})()
		return this.closeTask
	}

	tracks(file: string): boolean {
		const path = toPosix(file)
		return [...this.nodeEntries.values()].some((entry) => this.tracksEntry(entry, path))
	}

	async prepareCandidate(): Promise<NodeArtifactCandidate> {
		const candidates = await settleAll(
			[...this.nodeEntries.values()].map(async (entry) => {
				await entry.task
				return this.isActive(entry) ? this.prepare(entry) : undefined
			}),
			'Node module build failed',
		)
		const prepared = candidates.filter((candidate) => candidate !== undefined)
		let state: 'prepared' | 'committed' | 'discarded' = 'prepared'
		let settlement: Promise<void> | undefined
		return {
			commit: () => {
				if (state !== 'prepared') return
				state = 'committed'
				for (const candidate of prepared) this.commit(candidate)
			},
			afterCommit: async () => {
				if (state !== 'committed') return
				settlement ??= settleAll(
					prepared.map((candidate) => this.settle(candidate)),
					'Node module update failed',
				).then((): undefined => undefined)
				await settlement
			},
			rollback: () => {
				if (state === 'prepared') state = 'discarded'
			},
		}
	}

	/** Bind a source or packaged declaration, checking the Plugin's package identity when known. */
	async watchNodeModule(
		declaration: NodeModuleDeclaration,
		onUpdate: (url: URL) => void | Promise<void>,
		onError: (error: unknown) => void,
		expectedPackage?: string,
	): Promise<NodeModuleSourceSubscription> {
		if (this.closeTask) throw new Error('[services/node] Node artifact compiler is disposed')
		const descriptor = readNodeModuleDeclaration(declaration)
		const declarationFile = fileURLToPath(descriptor.moduleUrl)
		// A lowered declaration owns a packaged artifact. Its source literal can be absent
		// or unrelated in the published layout and must never enter a compiler or watcher.
		if (descriptor.artifactKey !== undefined) {
			const task = this.packagedUrl(declarationFile, descriptor.artifactKey, expectedPackage)
			this.tasks.add(task)
			try {
				const url = await task
				if (this.closeTask) throw new Error('[services/node] Node artifact compiler is disposed')
				return { url, dispose() {} }
			} finally {
				this.tasks.delete(task)
			}
		}
		const { resolveNodeModuleArtifactKey } = await import('@pluxel/rolldown/internal/node-artifact')
		if (this.closeTask) throw new Error('[services/node] Node artifact compiler is disposed')
		const entryPath = toPosix(fileURLToPath(new URL(descriptor.entryPath, descriptor.moduleUrl)))
		const key = resolveNodeModuleArtifactKey(this.root, declarationFile, descriptor.entryPath)
		let entry = this.nodeEntries.get(key)
		if (entry && entry.entryPath !== entryPath) {
			throw new Error(`[services/node] Node module declaration key collision: ${key}`)
		}
		if (!entry) {
			entry = {
				key,
				entryPath,
				watchFiles: new Set([entryPath]),
				observedPaths: new Set(),
				i18nProjects: new Map(),
				listeners: new Set(),
				dirty: true,
			}
			this.nodeEntries.set(key, entry)
		}
		const current = entry
		const listener: NodeModuleListener = { onUpdate, onError }
		const dispose = async () => {
			if (current.listeners.delete(listener) && current.listeners.size === 0) {
				await this.release(current)
			}
		}
		current.listeners.add(listener)
		try {
			if (!current.activeUrl) await this.reconcile(current)
			const url = current.activeUrl
			if (!this.isActive(current) || !url)
				throw new Error(`[services/node] Node module build produced no artifact: ${key}`)
			listener.url = url
			return { url, dispose }
		} catch (error) {
			await dispose()
			throw error
		}
	}

	private async packagedUrl(file: string, key: string, expectedPackage?: string): Promise<URL> {
		const owner = installedPackageFacts(file)
		if (!owner?.name || owner.manifest.pluxel?.nodeArtifacts !== true)
			throw new TypeError(
				`[node] lowered declaration requires a package with nodeArtifacts: ${file}`,
			)
		if (expectedPackage !== undefined && expectedPackage !== owner.name)
			throw new TypeError(
				`[node] Node declaration belongs to ${owner.name}, expected ${expectedPackage}`,
			)
		const output = nodeArtifactRoot(owner)
		// Coalesce concurrent bindings, but revalidate future bindings after replacement.
		let pending = this.pendingInventories.get(output)
		if (!pending) {
			pending = readNodeInventory(owner.root, output)
			this.pendingInventories.set(output, pending)
		}
		try {
			const inventory = await pending
			const path = inventory.get(key)
			if (!path) throw new Error(`[node] missing packaged Node artifact ${key} in ${owner.name}`)
			// A nested dependency can be lexically inside this package and still own its own files.
			if (installedPackageFacts(path)?.root !== owner.root)
				throw new TypeError(`[node] Node artifact ${key} belongs to a different package`)
			return pathToFileURL(path)
		} finally {
			if (this.pendingInventories.get(output) === pending) this.pendingInventories.delete(output)
		}
	}

	private isActive(entry: NodeModuleCompileEntry): boolean {
		return this.nodeEntries.get(entry.key) === entry
	}

	private tracksEntry(entry: NodeModuleCompileEntry, file: string): boolean {
		return (
			entry.watchFiles.has(file) ||
			[...entry.i18nProjects.values()].some((project) => project.matchesSource(file))
		)
	}

	private async release(entry: NodeModuleCompileEntry): Promise<void> {
		if (this.isActive(entry)) this.nodeEntries.delete(entry.key)
		entry.listeners.clear()
		entry.finishWatch?.()
		await entry.watcher?.close()
	}

	private async reconcile(entry: NodeModuleCompileEntry): Promise<void> {
		if (entry.task) return entry.task
		const task = (async () => {
			do {
				entry.dirty = false
				try {
					const candidate = await this.prepare(entry).catch((error) => {
						if (entry.activeUrl) {
							for (const listener of entry.listeners) this.notifyError(entry, listener, error)
						}
						throw error
					})
					this.commit(candidate)
					await this.settle(candidate)
				} catch (error) {
					if (!entry.activeUrl) throw error
					this.report(entry, error)
				}
			} while (this.isActive(entry) && entry.dirty)
		})()
		entry.task = task
		this.tasks.add(task)
		try {
			await task
		} finally {
			this.tasks.delete(task)
			entry.task = undefined
		}
	}

	private async prepare(entry: NodeModuleCompileEntry): Promise<PreparedNodeModule> {
		const tools = await import('@pluxel/rolldown/internal/node-artifact')
		const analysis = await tools.analyzeNodeModuleSourceGraph(entry.entryPath, this.root)
		const watchFiles = new Set([
			...analysis.sourceFiles,
			...analysis.i18nProjects.flatMap((project) => project.watchFiles),
		])
		if (this.isActive(entry)) {
			for (const file of watchFiles) entry.watchFiles.add(file)
			for (const project of analysis.i18nProjects)
				entry.i18nProjects.set(project.packageRoot, project)
			await this.observeSources(entry, [
				...watchFiles,
				...analysis.i18nProjects.flatMap((project) => project.watchRoots),
			])
		}
		const hash = createHash('sha256')
		hash.update('node-module-compiler:2')
		hash.update(entry.key)
		hash.update(tools.resolveNodeModuleBuildSignature({ minify: false }))
		tools.hashNodeModuleSources(hash, analysis)
		const sourceHash = hash.digest('hex').slice(0, 16)
		const outFile = toPosix(join(this.cacheDir, 'node', entry.key, `${sourceHash}.mjs`))
		const url = pathToFileURL(outFile)
		if (this.isActive(entry) && (entry.activeUrl?.href !== url.href || !existsSync(outFile))) {
			let reusable = existsSync(outFile)
			if (reusable) {
				try {
					await tools.validateNodeModuleArtifact(outFile)
				} catch {
					reusable = false
				}
			}
			if (!reusable) {
				await this.withNodeBuildSlot(async () => {
					if (!this.isActive(entry)) return
					await tools.buildNodeModule({
						root: this.root,
						entryPath: entry.entryPath,
						outFile,
						minify: false,
						analysis,
					})
				})
			}
		}
		return { entry, url, watchFiles, i18nProjects: analysis.i18nProjects }
	}

	private commit({ entry, url, watchFiles, i18nProjects }: PreparedNodeModule): void {
		if (!this.isActive(entry)) return
		entry.activeUrl = url
		entry.watchFiles = watchFiles
		entry.i18nProjects = new Map(i18nProjects.map((project) => [project.packageRoot, project]))
	}

	private async settle({ entry, url }: PreparedNodeModule): Promise<void> {
		if (!this.isActive(entry) || entry.activeUrl?.href !== url.href) return
		await settleAll(
			[...entry.listeners].map(async (listener) => {
				if (listener.url?.href === url.href) return
				// The first binding takes the committed URL directly.
				if (listener.url) {
					try {
						await listener.onUpdate(url)
					} catch (error) {
						this.notifyError(entry, listener, error)
						throw error
					}
				}
				listener.url = url
			}),
			`Failed to switch Node module consumers for ${entry.key}`,
		)
		await this.cleanupNodeCache(url).catch((error) => {
			this.ctx.logger.warn('failed to prune Node module cache ({artifactKey})', {
				artifactKey: entry.key,
				error,
			})
		})
	}

	private async observeSources(
		entry: NodeModuleCompileEntry,
		paths: readonly string[],
	): Promise<void> {
		const added = [...new Set(paths.map((path) => toPosix(path)))].filter(
			(path) => !entry.observedPaths.has(path),
		)
		if (added.length === 0) return
		for (const path of added) entry.observedPaths.add(path)
		this.observe?.(added)
		if (!this.watchSources) return
		if (entry.watcher) {
			entry.watcher.add(added)
			return
		}
		const { watch } = await import('chokidar')
		if (!this.isActive(entry)) return
		if (entry.watcher) {
			entry.watcher.add(added)
			return
		}
		const watcher = watch(added, {
			ignoreInitial: true,
			awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
			ignored: (file) => /(?:^|\/)(?:\.git|\.pluxel|node_modules)(?:\/|$)/.test(toPosix(file)),
		})
		entry.watcher = watcher
		watcher.on('all', (event, file) => {
			if (event.endsWith('Dir') || !this.isActive(entry) || !this.tracksEntry(entry, toPosix(file)))
				return
			entry.dirty = true
			void this.reconcile(entry).catch((error) => this.report(entry, error))
		})
		const ready = Promise.withResolvers<void>()
		entry.finishWatch = ready.resolve
		watcher.once('ready', ready.resolve)
		watcher.on('error', (error) => {
			if (entry.finishWatch) ready.reject(error)
			else this.report(entry, error)
		})
		try {
			await ready.promise
		} finally {
			entry.finishWatch = undefined
		}
	}

	private report(entry: NodeModuleCompileEntry, error: unknown): void {
		this.ctx.logger.error('failed to rebuild Node module ({artifactKey})', {
			artifactKey: entry.key,
			error,
		})
	}

	private notifyError(
		entry: NodeModuleCompileEntry,
		listener: NodeModuleListener,
		error: unknown,
	): void {
		try {
			listener.onError(error)
		} catch (reportError) {
			this.ctx.logger.error('failed to report Node module update error ({artifactKey})', {
				artifactKey: entry.key,
				error: reportError,
			})
		}
	}

	private async cleanupNodeCache(url: URL): Promise<void> {
		const current = fileURLToPath(url)
		const dir = dirname(current)
		const files = await readdir(dir, { withFileTypes: true })
		const builds: Array<{ path: string; mtime: number }> = []
		for (const file of files) {
			if (!file.isFile() || !/^[a-f\d]{16}\.mjs$/.test(file.name)) continue
			const path = join(dir, file.name)
			if (path === normalize(current)) continue
			const info = await stat(path).catch((): undefined => undefined)
			if (info) builds.push({ path, mtime: info.mtimeMs })
		}
		builds.sort((a, b) => b.mtime - a.mtime)
		for (const stale of builds.slice(ARTIFACT_CACHE_KEEP - 1)) {
			await rm(stale.path, { force: true })
		}
	}

	private async withNodeBuildSlot<T>(build: () => Promise<T>): Promise<T> {
		if (this.activeNodeBuilds >= NODE_ARTIFACT_BUILD_CONCURRENCY) {
			await new Promise<void>((resolveSlot) => this.nodeBuildWaiters.push(resolveSlot))
		}
		this.activeNodeBuilds += 1
		try {
			return await build()
		} finally {
			this.activeNodeBuilds -= 1
			this.nodeBuildWaiters.shift()?.()
		}
	}
}

async function settleAll<T>(tasks: readonly Promise<T>[], message: string): Promise<T[]> {
	const settled = await Promise.allSettled(tasks)
	const errors = settled.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
	if (errors.length === 1) throw errors[0]
	if (errors.length > 1) throw new AggregateError(errors, message, { cause: errors[0] })
	return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
}

export interface NodeArtifactCompilerAttachment {
	dispose(): Promise<void>
}

/** Attaches one shared source compiler to an installed NodeModules backend. The caller owns disposal. */
export function attachNodeArtifactCompiler(
	ctx: Context,
	options: NodeArtifactCompilerOptions = {},
): NodeArtifactCompilerAttachment {
	const { dispose } = attachNodeSourceCompiler(ctx, options)
	return Object.freeze({ dispose })
}

export function attachNodeSourceCompiler(
	ctx: Context,
	options: NodeArtifactCompilerOptions,
	observe?: (paths: readonly string[]) => void,
): { compiler: NodeArtifactCompiler; dispose: () => Promise<void> } {
	if (ctx !== ctx.root) throw new TypeError('Node artifact host requires a root Context')
	const backend = resolveNodeModuleHost(ctx)
	if (backend.hasArtifactConfiguration)
		throw new TypeError('Node source compilation conflicts with explicit artifact configuration')
	const compiler = new NodeArtifactCompiler(ctx, options, observe)
	const detach = backend.attachSourceBinder(compiler.watchNodeModule.bind(compiler))
	let closeTask: Promise<void> | undefined
	return {
		compiler,
		dispose: () => {
			if (!closeTask) {
				detach()
				closeTask = compiler.dispose()
			}
			return closeTask
		},
	}
}
