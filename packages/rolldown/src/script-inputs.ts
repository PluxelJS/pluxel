import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { hash, randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { serverFS } from 'typescript/fs'
import {
	API,
	DiagnosticCategory,
	SignatureKind,
	SymbolFlags,
	TypeFlags,
	type Diagnostic,
} from 'typescript/async'
import type { ScriptDiagnostic } from '@pluxel/host/internal/agent/runtime'

export class ScriptTypecheckError extends Error {
	override readonly name = 'ScriptTypecheckError'
	readonly code = 'typecheck_failed'
	constructor(readonly diagnostics: readonly ScriptDiagnostic[]) {
		super(
			diagnostics
				.map((item) => {
					const location = item.file
						? `${item.file}${item.line === undefined ? '' : `:${item.line}:${item.column}`}`
						: 'TypeScript'
					return `${location}: TS${item.code}: ${item.message}`
				})
				.join('\n'),
		)
	}
}

export type ScriptReadSet = Readonly<{
	links: ReadonlyMap<string, string>
	directories: ReadonlyMap<string, boolean>
	files: ReadonlyMap<string, string | null>
}>

function digest(content: string | null): string | null {
	return content === null ? null : hash('sha256', content)
}

/** One compile owns the bytes read by both the native checker and Rolldown. */
export class ScriptInputs {
	private readonly contents = new Map<string, string | null>()
	private readonly links = new Map<string, string>()
	private readonly virtualPaths = new Set<string>()
	private readonly requiredCheckedFiles = new Set<string>()
	private totalBytes = 0
	private readonly directories = new Map<string, boolean>()
	private reusable = true

	constructor(private readonly signal?: AbortSignal) {}

	/** A bundled control entry must use the declaration from its verified file map. */
	requireCheckedFile(path: string): void {
		this.requiredCheckedFiles.add(this.canonical(path))
	}

	snapshot(): ReadonlyMap<string, string> {
		return new Map(
			[...this.contents].flatMap(([path, text]) =>
				text === null || this.virtualPaths.has(path) ? [] : [[path, text]],
			),
		)
	}

	read(path: string): string | null {
		this.signal?.throwIfAborted()
		const key = resolve(path)
		if (this.contents.has(key)) return this.contents.get(key)!
		const canonical = this.canonical(key)
		if (this.contents.has(canonical)) {
			const content = this.contents.get(canonical)!
			this.contents.set(key, content)
			return content
		}
		let content: string | null
		try {
			content = readFileSync(canonical, 'utf8')
		} catch (error) {
			if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'EISDIR')
				throw error
			content = null
		}
		this.totalBytes += content === null ? 0 : Buffer.byteLength(content)
		if (this.contents.size >= 50_000 || this.totalBytes > 128 * 1024 * 1024)
			throw new Error('Script compiler input exceeds its 50000-file / 128 MiB budget')
		this.contents.set(key, content)
		this.contents.set(canonical, content)
		return content
	}

	private canonical(path: string): string {
		const key = resolve(path)
		const previous = this.links.get(key)
		if (previous) return previous
		// Pin each lexical directory prefix before resolving its child. A later
		// atomic `current` symlink switch must not put JS from A and declarations
		// from B into the same successful compilation.
		const parent = dirname(key)
		const bound = parent === key ? key : resolve(this.canonical(parent), basename(key))
		let result: string
		try {
			result = realpathSync(bound)
		} catch (error) {
			if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
			result = bound
		}
		this.links.set(key, result)
		return result
	}

	/** Retain proofs only, never source text, the caller's signal or the native project. */
	readSet(): ScriptReadSet | undefined {
		if (!this.reusable) return undefined
		const files = new Map<string, string | null>()
		for (const [path, content] of this.contents) {
			if (!this.virtualPaths.has(path)) files.set(path, digest(content))
		}
		return { files, directories: this.directories, links: this.links }
	}

	/** Replay negative lookups and link targets too. A newly resolvable file can change the program. */
	async matches(previous: ScriptReadSet): Promise<boolean> {
		let count = 0
		for (const [path, expected] of previous.links) {
			if (++count % 128 === 0) await setImmediate(undefined, { signal: this.signal })
			if (this.canonical(path) !== expected) return false
		}
		for (const [path, expected] of previous.directories) {
			if (++count % 128 === 0) await setImmediate(undefined, { signal: this.signal })
			if (this.directoryExists(path) !== expected) return false
		}
		for (const [path, expected] of previous.files) {
			if (++count % 128 === 0) await setImmediate(undefined, { signal: this.signal })
			if (digest(this.read(path)) !== expected) return false
		}
		return true
	}

	private directoryExists(path: string): boolean {
		const known = this.directories.get(path)
		if (known !== undefined) return known
		const result = this.isDirectory(path)
		this.directories.set(path, result)
		return result
	}

	private isDirectory(path: string): boolean {
		try {
			return statSync(this.canonical(path)).isDirectory()
		} catch (error) {
			if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
			return false
		}
	}

	async check(file: string, exportName?: string): Promise<void> {
		let directory = dirname(file)
		let parentConfig: string | undefined
		for (;;) {
			const candidate = resolve(directory, 'tsconfig.json')
			if (this.read(candidate) !== null) {
				parentConfig = candidate
				break
			}
			const parent = dirname(directory)
			if (parent === directory) break
			directory = parent
		}
		const config = resolve(dirname(file), `.pluxel-script-${randomUUID()}.json`)
		this.virtualPaths.add(config)
		this.contents.set(
			config,
			JSON.stringify({
				...(parentConfig ? { extends: parentConfig } : {}),
				files: [file],
				include: [],
				exclude: [],
				compilerOptions: {
					...(!parentConfig
						? {
								target: 'ES2023',
								module: 'ESNext',
								moduleResolution: 'Bundler',
								strict: true,
								skipLibCheck: true,
							}
						: {}),
					noEmit: true,
					incremental: false,
					composite: false,
					declaration: false,
					emitDeclarationOnly: false,
					allowJs: true,
					checkJs: true,
				},
			}),
		)
		const api = new API({
			cwd: dirname(parentConfig ?? file),
			fs: {
				readFile: (path) => this.read(path) ?? undefined,
				fileExists: (path) => this.read(path) !== null,
				directoryExists: (path) => this.directoryExists(path),
				// Native directory enumeration (e.g. ambient type discovery) is not a fixed read.
				getAccessibleEntries: () => {
					this.reusable = false
					return serverFS.useOS
				},
				realpath: (path) => this.canonical(path),
				stat: serverFS.useOS,
				writeFile: serverFS.useOS,
				removeFile: serverFS.useOS,
			},
		})
		const cancel = (): void => void api.close().catch((): undefined => undefined)
		this.signal?.addEventListener('abort', cancel, { once: true })
		try {
			this.signal?.throwIfAborted()
			const snapshot = await api.createSnapshot({ openProjects: [config] })
			try {
				const project = snapshot.getConfiguredProject(config)
				if (!project) throw new Error('Native TypeScript did not open the script project')
				const groups = await Promise.all([
					project.program.getConfigFileParsingDiagnostics(),
					project.program.getProgramDiagnostics(),
					project.program.getGlobalDiagnostics(),
					project.program.getSyntacticDiagnostics(),
					project.program.getSemanticDiagnostics(),
				])
				const diagnostics = groups
					.flat()
					.filter((item) => item.category === DiagnosticCategory.Error)
				if (diagnostics.length > 0)
					throw new ScriptTypecheckError(
						diagnostics.map((diagnostic) => this.diagnostic(diagnostic)),
					)
				if (exportName !== undefined) {
					const source = await project.program.getSourceFile(file)
					const module = source && (await project.checker.getSymbolAtLocation(source))
					let selected =
						module && (await project.checker.getMemberInModuleExports(module, exportName))
					if (!selected) throw new Error(`Module ${file} does not export ${exportName}`)
					if (selected.flags & SymbolFlags.Alias)
						selected = await project.checker.getAliasedSymbol(selected)
					const type = await project.checker.getTypeOfSymbol(selected)
					// Unknown and union values remain the execution boundary's responsibility.
					if (type && !(type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Union))) {
						const signatures = await project.checker.getSignaturesOfType(type, SignatureKind.Call)
						if (signatures.length === 0)
							throw new Error(`Selected script export ${exportName} must be a function`)
					}
				}
				const checkedFiles = await project.program.getSourceFileNames()
				const checked = new Set(checkedFiles.map((path) => this.canonical(path)))
				for (const required of this.requiredCheckedFiles)
					if (!checked.has(required))
						throw new Error(
							`Native TypeScript did not consume the control declaration paired with its bundled module: ${required}`,
						)
			} finally {
				if (!this.signal?.aborted) await snapshot.dispose()
			}
		} finally {
			this.signal?.removeEventListener('abort', cancel)
			await api.close()
		}
	}

	private diagnostic(diagnostic: Diagnostic): ScriptDiagnostic {
		const file = diagnostic.fileName
		const content = file && this.read(file)
		const prefix =
			typeof content === 'string' && diagnostic.pos >= 0
				? content.slice(0, diagnostic.pos)
				: undefined
		const detail = (item: Diagnostic): string =>
			[item.text, ...(item.messageChain ?? []).map(detail)].join('\n')
		return {
			...(file === undefined ? {} : { file }),
			...(prefix === undefined
				? {}
				: {
						line: (prefix.match(/\n/g)?.length ?? 0) + 1,
						column: prefix.length - prefix.lastIndexOf('\n'),
					}),
			code: diagnostic.code,
			message: detail(diagnostic),
		}
	}
}
