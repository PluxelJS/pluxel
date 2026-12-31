import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { serverFS } from 'tsrs/fs'
import { API, DiagnosticCategory, type Diagnostic } from 'tsrs/sync'

export interface TypecheckDiagnostic {
	readonly code: number
	readonly text: string
	readonly file?: string
	readonly line?: number
	readonly column?: number
	readonly category: DiagnosticCategory
}

export interface TypecheckResult {
	readonly ok: boolean
	readonly diagnostics: readonly TypecheckDiagnostic[]
	readonly sourceFileNames: readonly string[]
	format(): string
}

export interface TypecheckRunOptions {
	/** Path to an existing tsconfig file, or virtual tsconfig content/object. */
	readonly tsconfig?: string | Record<string, unknown>
	/** Virtual files overlaid on top of the OS filesystem (relative to session `cwd` or absolute). */
	readonly files?: Readonly<Record<string, string>>
	/** Restrict semantic diagnostics to specific files (relative to `cwd` or absolute). Defaults to whole program. */
	readonly checkFiles?: readonly string[]
}

export interface TypecheckSessionOptions {
	readonly cwd: string
}

export interface TypecheckSession extends Disposable {
	check(options?: TypecheckRunOptions): TypecheckResult
	close(): void
}

function flattenDiagnosticText(diagnostic: Diagnostic): string {
	const parts = [diagnostic.text]
	if (diagnostic.messageChain) {
		for (const child of diagnostic.messageChain) {
			parts.push(flattenDiagnosticText(child))
		}
	}
	return parts.join('\n')
}

function resolveLineColumn(
	filePath: string | undefined,
	pos: number | undefined,
	readVirtual: (path: string) => string | undefined,
): { line?: number; column?: number } {
	if (!filePath || pos === undefined || pos < 0) return {}
	let content = readVirtual(filePath)
	if (content === undefined) {
		try {
			content = readFileSync(filePath, 'utf8')
		} catch {
			return {}
		}
	}
	const prefix = content.slice(0, pos)
	const line = (prefix.match(/\n/g)?.length ?? 0) + 1
	const column = prefix.length - prefix.lastIndexOf('\n')
	return { line, column }
}

export function formatTypecheckDiagnostics(diagnostics: readonly TypecheckDiagnostic[]): string {
	return diagnostics
		.map((item) => {
			const location = item.file
				? `${item.file}${item.line === undefined ? '' : `:${item.line}:${item.column}`}`
				: 'tsrs'
			return `${location}: error TS${item.code}: ${item.text}`
		})
		.join('\n')
}

/**
 * Persistent in-memory virtual-FS typechecking session backed by one `tsrs/sync` process.
 *
 * Reuses parsed standard library and `node_modules` declarations across multiple `check()` calls
 * without spawning subprocesses or creating temporary directories on disk.
 */
export function createTypecheckSession(options: TypecheckSessionOptions): TypecheckSession {
	const cwd = resolve(options.cwd)
	let overlay = new Map<string, string>()
	let overlayDirs = new Set<string>()
	const api = new API({
		cwd,
		fs: {
			fileExists: (path) => (overlay.has(resolve(path)) ? true : serverFS.useOS),
			readFile: (path) => overlay.get(resolve(path)) ?? serverFS.useOS,
			directoryExists: (path) => (overlayDirs.has(resolve(path)) ? true : serverFS.useOS),
			getAccessibleEntries: serverFS.useOS,
			realpath: (path) => {
				const key = resolve(path)
				return overlay.has(key) || overlayDirs.has(key) ? key : serverFS.useOS
			},
			stat: serverFS.useOS,
			writeFile: serverFS.useOS,
			removeFile: serverFS.useOS,
		},
	})
	let closed = false
	let previousSnapshot: ReturnType<API['createSnapshot']> | undefined
	let previousConfig: string | undefined
	let previousOverlay = new Map<string, string>()

	const close = (): void => {
		if (closed) return
		closed = true
		previousSnapshot?.dispose()
		previousSnapshot = undefined
		overlay.clear()
		overlayDirs.clear()
		previousOverlay.clear()
		api.close()
	}

	return {
		check(runOptions: TypecheckRunOptions = {}): TypecheckResult {
			if (closed) throw new Error('TypecheckSession has already been closed')
			const nextOverlay = new Map<string, string>()
			const nextOverlayDirs = new Set<string>()
			const addOverlayFile = (absPath: string, content: string): void => {
				nextOverlay.set(absPath, content)
				for (let dir = dirname(absPath); dir !== cwd && dir.startsWith(cwd);) {
					nextOverlayDirs.add(dir)
					const parent = dirname(dir)
					if (parent === dir) break
					dir = parent
				}
			}
			if (runOptions.files) {
				for (const [filePath, content] of Object.entries(runOptions.files)) {
					addOverlayFile(resolve(cwd, filePath), content)
				}
			}
			let configPath: string
			if (typeof runOptions.tsconfig === 'string') {
				configPath = resolve(cwd, runOptions.tsconfig)
			} else if (runOptions.tsconfig && typeof runOptions.tsconfig === 'object') {
				configPath = resolve(cwd, `.tsconfig-tsrs-${randomUUID()}.json`)
				addOverlayFile(configPath, JSON.stringify(runOptions.tsconfig))
			} else {
				configPath = resolve(cwd, 'tsconfig.json')
			}

			const created: string[] = []
			const changed: string[] = []
			const deleted: string[] = []
			for (const [path, content] of nextOverlay) {
				if (!previousOverlay.has(path)) created.push(path)
				else if (previousOverlay.get(path) !== content) changed.push(path)
			}
			for (const path of previousOverlay.keys()) {
				if (!nextOverlay.has(path)) deleted.push(path)
			}

			overlay = nextOverlay
			overlayDirs = nextOverlayDirs
			let snapshot: ReturnType<API['createSnapshot']>
			if (previousSnapshot) {
				snapshot = previousSnapshot.update({
					openProjects: [configPath],
					...(previousConfig && previousConfig !== configPath
						? { closeProjects: [previousConfig] }
						: {}),
					fileNotifications: {
						...(created.length > 0 ? { created } : {}),
						...(changed.length > 0 ? { changed } : {}),
						...(deleted.length > 0 ? { deleted } : {}),
					},
				})
				previousSnapshot.dispose()
			} else {
				snapshot = api.createSnapshot({ openProjects: [configPath] })
			}
			previousSnapshot = snapshot
			previousConfig = configPath
			previousOverlay = nextOverlay

			const project = snapshot.getConfiguredProject(configPath)
			if (!project) {
				throw new Error(`tsrs did not open configured project ${configPath}`)
			}

			const rawDiagnostics: Diagnostic[] = [
				...project.program.getConfigFileParsingDiagnostics(),
				...project.program.getProgramDiagnostics(),
				...project.program.getGlobalDiagnostics(),
				...(runOptions.checkFiles
					? runOptions.checkFiles.flatMap((file) => {
							const abs = resolve(cwd, file)
							return [
								...project.program.getSyntacticDiagnostics(abs),
								...project.program.getSemanticDiagnostics(abs),
							]
						})
					: [
							...project.program.getSyntacticDiagnostics(),
							...project.program.getSemanticDiagnostics(),
						]),
			]

			const errors: TypecheckDiagnostic[] = []
			for (const item of rawDiagnostics) {
				if (item.category !== DiagnosticCategory.Error) continue
				const { line, column } = resolveLineColumn(item.fileName, item.pos, (p) =>
					nextOverlay.get(resolve(p)),
				)
				const entry: {
					code: number
					text: string
					category: DiagnosticCategory
					file?: string
					line?: number
					column?: number
				} = {
					code: item.code,
					text: flattenDiagnosticText(item),
					category: item.category,
				}
				if (item.fileName !== undefined) entry.file = item.fileName
				if (line !== undefined) entry.line = line
				if (column !== undefined) entry.column = column
				errors.push(entry)
			}

			const sourceFileNames = project.program.getSourceFileNames()
			return {
				ok: errors.length === 0,
				diagnostics: errors,
				sourceFileNames,
				format: () => formatTypecheckDiagnostics(errors),
			}
		},
		close,
		[Symbol.dispose]: close,
	}
}

/** One-shot virtual-FS typecheck backed by `tsrs/sync`. */
export function typecheckProject(
	options: TypecheckSessionOptions & TypecheckRunOptions,
): TypecheckResult {
	using session = createTypecheckSession({ cwd: options.cwd })
	return session.check(options)
}
