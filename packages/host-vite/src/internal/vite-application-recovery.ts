import { existsSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { watch, type FSWatcher } from 'chokidar'
import { normalizePath, type Plugin, type ViteDevServer } from 'vite'
import { collectHostImportFiles, HOST_VITE_ENVIRONMENT } from '../environment'
import { viteFsPath } from './vite-fs-path'
import { createViteDiagnostics, type HostDiagnostics } from './update-error'
import { hostFileWatchOptions } from './watch-policy'

type Resolution = { importer: string; source: string; resolved?: string; failed: boolean }
type Candidate = { entries: Set<string>; resolutions: Resolution[] }

/** Observed candidate dependencies are recovery inputs, never the committed application graph. */
export class ViteApplicationRecovery {
	private candidate?: Candidate
	private closed = false
	private closing?: Promise<void>
	private readonly pending = new Set<Promise<PromiseSettledResult<unknown>[]>>()
	private files = new Set<string>()
	private unresolvedFiles = new Set<string>()
	private packageRoots = new Set<string>()
	private watcher?: FSWatcher
	private watcherKey?: string
	private settleWatcherReady?: () => void
	private server?: ViteDevServer
	private onChange?: (file: string, type: 'create' | 'update' | 'delete') => Promise<unknown>
	private onError?: (error: unknown) => void

	readonly plugin: Plugin
	private readonly diagnostics: HostDiagnostics

	constructor(diagnostics?: HostDiagnostics) {
		this.diagnostics = diagnostics ?? createViteDiagnostics(() => this.server!.config.logger)
		const activeCandidate = () => this.candidate
		this.plugin = {
			name: 'pluxel:application-recovery',
			apply: 'serve',
			enforce: 'post',
			applyToEnvironment(environment) {
				return environment.name === HOST_VITE_ENVIRONMENT
			},
			resolveId(source, importer, options) {
				const candidate = activeCandidate()
				const importerFile = importer && filePath(importer)
				if (!candidate || !options.ssr || !importerFile || isBuiltin(source)) return null
				candidate.resolutions.push({ importer: importerFile, source, failed: true })
				return null
			},
		}
	}

	attach(
		server: ViteDevServer,
		onChange: (file: string, type: 'create' | 'update' | 'delete') => Promise<unknown>,
		onError?: (error: unknown) => void,
	): void {
		this.server = server
		this.onChange = onChange
		this.onError = onError
	}

	begin(entry: string): void {
		if (this.closed) return
		this.candidate = { entries: new Set([entry]), resolutions: [] }
	}

	/** Dynamic roots are evaluated separately and need not appear in the application import graph. */
	includeEntry(entry: string): void {
		this.candidate?.entries.add(normalizePath(entry))
	}

	matches(file: string): boolean {
		const normalized = normalizePath(file)
		return (
			this.files.has(normalized) || [...this.packageRoots].some((root) => within(normalized, root))
		)
	}

	/** Only missing resolution inputs need broad importer recovery; syntax errors have a graph. */
	requiresResolutionRetry(file: string): boolean {
		const normalized = normalizePath(file)
		return (
			this.unresolvedFiles.has(normalized) ||
			[...this.packageRoots].some((root) => within(normalized, root))
		)
	}

	invalidationFiles(committed: ReadonlySet<string>): Set<string> {
		return new Set([...committed, ...this.files])
	}

	async failed(): Promise<
		{ modules: ReadonlySet<string>; imports: readonly Resolution[] } | undefined
	> {
		const candidate = this.candidate
		const server = this.server
		if (!candidate || !server || this.closed) return undefined
		const modules = new Set<string>()
		const graphResolutions: Resolution[] = []
		const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
		const seenEdges = new Set<string>()
		for (const entry of candidate.entries) {
			for (const file of collectHostImportFiles(server, entry)) {
				const path = filePath(file)
				if (path) modules.add(path)
			}
			// Reconstruct resolved import edges from Vite's module graph without reentering resolveId.
			const rootNodes = [...(graph.getModulesByFile(entry) ?? [])]
			const queue = rootNodes.map((node) => ({
				node,
				importer: (node.file && filePath(node.file)) ?? (node.id && filePath(node.id)),
			}))
			const visited = new Set(rootNodes)
			for (let index = 0; index < queue.length; index++) {
				const { node: current, importer: importerFile } = queue[index]!
				for (const imported of current.importedModules ?? []) {
					const resolvedFile =
						(imported.file && filePath(imported.file)) ?? (imported.id && filePath(imported.id))
					if (importerFile && resolvedFile && importerFile !== resolvedFile) {
						const edgeKey = `${importerFile}\0${resolvedFile}`
						if (!seenEdges.has(edgeKey)) {
							seenEdges.add(edgeKey)
							graphResolutions.push({
								importer: importerFile,
								source: resolvedFile,
								resolved: resolvedFile,
								failed: false,
							})
						}
					}
					if (!visited.has(imported)) {
						visited.add(imported)
						queue.push({ node: imported, importer: resolvedFile ?? importerFile })
					}
				}
			}
		}
		// Resolution hints can include missing files, package manifests and native modules.
		// Only the evaluated closure belongs to the rejected candidate's module cache.
		const files = new Set(modules)
		const packageRoots = new Set<string>()
		const unresolvedFiles = new Set<string>()
		const supplementalFiles = new Set<string>()
		const remaining = new Set([...graphResolutions, ...candidate.resolutions])
		const imports: Resolution[] = []
		// Failed imports may never enter Vite's graph. Follow only observations reachable from this
		// application, excluding concurrent SSR requests made while the candidate was evaluating.
		let changed = true
		while (changed) {
			changed = false
			for (const observation of remaining) {
				if (!files.has(observation.importer)) continue
				remaining.delete(observation)
				imports.push(observation)
				changed = true
				if (observation.resolved) files.add(observation.resolved)
				// Resolution may return a package entry that does not exist yet. Loading that
				// entry fails later, but its source spelling and manifest still permit recovery.
				const missingResolved = observation.resolved && !existsSync(observation.resolved)
				if (missingResolved) {
					unresolvedFiles.add(observation.resolved!)
					const packageRoot = nodeModulesPackageRoot(observation.resolved!)
					if (packageRoot) packageRoots.add(packageRoot)
				}
				if (missingResolved && !within(observation.resolved!, normalizePath(server.config.root))) {
					supplementalFiles.add(observation.resolved!)
				}
				if (!observation.failed && !missingResolved) continue
				const { source, importer } = observation
				if (missingResolved && source === observation.resolved) continue
				if (source.startsWith('.') || isAbsolute(source)) {
					const base = normalizePath(resolve(dirname(importer), source.split(/[?#]/, 1)[0]!))
					const candidates = new Set([`${base}/package.json`])
					for (const extension of ['', ...server.config.resolve.extensions]) {
						candidates.add(`${base}${extension}`)
						candidates.add(`${base}/index${extension}`)
					}
					// Vite can satisfy JavaScript import spellings with TypeScript source. These are
					// watch hints only: Vite still resolves the next candidate after a file appears.
					if (/\.(?:js|mjs|cjs|jsx)$/.test(base)) candidates.add(base.replace(/js(x?)$/, 'ts$1'))
					if (base.endsWith('.js')) candidates.add(`${base.slice(0, -3)}.tsx`)
					for (const file of candidates) {
						files.add(file)
						unresolvedFiles.add(file)
						if (!within(file, normalizePath(server.config.root))) supplementalFiles.add(file)
					}
				} else if (!source.startsWith('\0') && !source.includes(':')) {
					const name = source.startsWith('@')
						? source.split('/').slice(0, 2).join('/')
						: source.split('/')[0]!
					for (let directory = dirname(importer); ; directory = dirname(directory)) {
						if (!source.startsWith('#')) {
							packageRoots.add(normalizePath(resolve(directory, 'node_modules', name)))
						}
						const manifest = normalizePath(resolve(directory, 'package.json'))
						files.add(manifest)
						unresolvedFiles.add(manifest)
						if (directory === dirname(directory)) break
					}
				}
			}
		}
		this.files = files
		this.unresolvedFiles = unresolvedFiles
		this.packageRoots = packageRoots
		this.candidate = undefined
		await this.replacePackageWatcher(supplementalFiles)
		return {
			modules,
			imports: imports.map(({ importer, source, resolved, failed }) => ({
				importer,
				source,
				resolved,
				failed,
			})),
		}
	}

	async committed(): Promise<void> {
		this.candidate = undefined
		this.files.clear()
		this.unresolvedFiles.clear()
		this.packageRoots.clear()
		await this.closeWatcher()
	}

	close(): Promise<void> {
		return (this.closing ??= (async () => {
			this.closed = true
			this.candidate = undefined
			this.onChange = undefined
			this.onError = undefined
			const accepted = [...this.pending]
			const released = Promise.allSettled([this.closeWatcher()])
			const callbacks = await Promise.all(accepted)
			const results = [...(await released), ...callbacks.flat()]
			const errors = [
				...new Set(
					results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
				),
			]
			if (errors.length > 0)
				throw new AggregateError(errors, '[host-vite] recovery watcher shutdown failed', {
					cause: errors[0],
				})
		})())
	}

	private async closeWatcher(): Promise<void> {
		const watcher = this.watcher
		this.watcher = undefined
		this.watcherKey = undefined
		this.settleWatcherReady?.()
		await watcher?.close()
	}

	private async replacePackageWatcher(supplementalFiles: ReadonlySet<string>): Promise<void> {
		const server = this.server!
		const roots = [...this.packageRoots, ...supplementalFiles].sort()
		const key = JSON.stringify(roots)
		if (this.watcher && this.watcherKey === key) return
		const beforeSetup = new Map(
			[...roots, ...[...this.packageRoots].map((root) => `${root}/package.json`)].map((file) => [
				file,
				fileStamp(file),
			]),
		)
		const policy =
			!this.closed && server.config.server.watch !== null && roots.length > 0
				? hostFileWatchOptions()
				: undefined
		await this.closeWatcher()
		if (this.closed || server.config.server.watch === null || roots.length === 0) return
		this.watcherKey = key
		const anchors = new Set(
			roots.map((root) => {
				let anchor = root
				while (!existsSync(anchor) && dirname(anchor) !== anchor) anchor = dirname(anchor)
				return anchor
			}),
		)
		// Vite ignores node_modules and does not discover missing imports outside its root. Fill only
		// these observed gaps until the application accepts a new generation.
		// An ancestor already scans every relevant descendant through the same ignore filter.
		// Passing overlapping roots makes Chokidar race its initial directory inventories and can
		// remove a live descendant's watch before reporting ready, losing later package installs.
		const watchRoots = [...anchors].filter(
			(anchor) => ![...anchors].some((other) => other !== anchor && within(anchor, other)),
		)
		const watcher = (this.watcher = watch(watchRoots, {
			...policy,
			ignoreInitial: true,
			ignored: (path) =>
				!roots.some(
					(root) => within(normalizePath(path), root) || within(root, normalizePath(path)),
				),
		}))
		const changed = (file: string, type: 'create' | 'update' | 'delete') => {
			if (this.closed || this.watcher !== watcher || !this.matches(file)) return
			const onChange = this.onChange
			const onError = this.onError
			const notified = Promise.resolve().then(async (): Promise<void> => {
				const changes = await Promise.allSettled(
					Object.values(server.environments).map((environment) =>
						environment.pluginContainer.watchChange(file, { event: type }),
					),
				)
				const errors = changes.flatMap((result) =>
					result.status === 'rejected' ? [result.reason] : [],
				)
				if (errors.length === 1) throw errors[0]
				if (errors.length > 1)
					throw new AggregateError(
						errors,
						`[host-vite] Vite recovery watchChange failed for ${file}`,
						{ cause: errors[0] },
					)
				return undefined
			})
			const operation = (async () => {
				try {
					await notified
				} catch (error) {
					if (!onError) throw error
					onError(error)
					return
				}
				await onChange?.(normalizePath(file), type)
			})()
			const reported = operation.catch((cause: unknown) => {
				const error =
					cause instanceof Error ? cause : new Error('Recovery update failed', { cause })
				this.diagnostics.error('Application recovery update failed', { error })
			})
			const accepted = Promise.allSettled([notified, operation, reported])
			this.pending.add(accepted)
			void accepted.then(() => this.pending.delete(accepted))
		}
		watcher.on('add', (file) => changed(file, 'create'))
		watcher.on('change', (file) => changed(file, 'update'))
		watcher.on('unlink', (file) => changed(file, 'delete'))
		await new Promise<void>((resolveReady) => {
			const settleReady = () => {
				if (this.settleWatcherReady === settleReady) this.settleWatcherReady = undefined
				resolveReady()
			}
			this.settleWatcherReady = settleReady
			watcher.once('ready', settleReady)
			// Keep the error listener for the watcher's whole lifetime. Closing during setup releases
			// the same readiness gate, so shutdown never waits for a ready event that cannot arrive.
			watcher.on('error', (cause: unknown) => {
				if (this.watcher !== watcher || this.closed) return
				const error =
					cause instanceof Error ? cause : new Error('Recovery watcher failed', { cause })
				if (this.onError) this.onError(error)
				else this.diagnostics.error('Application recovery watcher failed', { error })
				settleReady()
			})
		})
		// ignoreInitial must not swallow an installation or creation completed while the watcher
		// was scanning. One comparison closes that setup gap without retrying unchanged failures.
		for (const [file, before] of beforeSetup) {
			const after = fileStamp(file)
			if (before === after) continue
			changed(file, after === null ? 'delete' : before === null ? 'create' : 'update')
			break
		}
	}
}

function fileStamp(file: string): string | null {
	try {
		const stat = statSync(file, { throwIfNoEntry: false })
		return stat ? `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}` : null
	} catch {
		return null
	}
}

function filePath(id: string): string | undefined {
	if (id.includes('\0')) return undefined
	const clean = id.split(/[?#]/, 1)[0]!
	if (clean.startsWith('file:')) return normalizePath(fileURLToPath(clean))
	const fsPath = viteFsPath(clean)
	if (fsPath !== undefined) return fsPath
	return isAbsolute(clean) ? normalizePath(clean) : undefined
}

function nodeModulesPackageRoot(file: string): string | undefined {
	const marker = '/node_modules/'
	const index = file.lastIndexOf(marker)
	if (index === -1) return undefined
	const rest = file.slice(index + marker.length)
	const parts = rest.split('/')
	const name = parts[0]?.startsWith('@')
		? parts.length >= 2
			? `${parts[0]}/${parts[1]}`
			: undefined
		: parts[0]
	return name ? `${file.slice(0, index + marker.length)}${name}` : undefined
}

function within(file: string, root: string): boolean {
	return file === root || file.startsWith(root.endsWith('/') ? root : `${root}/`)
}
