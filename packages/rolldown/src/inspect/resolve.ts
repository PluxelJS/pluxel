import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { parseSync } from 'oxc-parser'
import { getLangFromId, type AstNode } from '../compiler/ast'
import { getRequestedPackageName } from '../resolver/installed-package'
import { createOxcFileResolver, resolveWithOxc, type OxcResolveResult } from '../resolver/oxc'
import { hasExportCondition } from '../source-exports'
import {
	InspectionError,
	type InspectionDiagnostic,
	type InspectionSourceLocation,
	type ListWorkspacePackagesOptions,
	type ResolvedExportEntry,
	type ResolveImportRequest,
	type ResolvedImportResult,
	type ResolvedSymbolKind,
	type ResolvedSymbolResult,
	type ResolveImportsOptions,
	type WorkspacePackageSummary,
} from './contracts'
import { discoverPackages, InspectionWorkspaceError, type InspectionPackage } from './workspace'

const DEFAULT_SOURCE_CONDITIONS = [
	'@pluxel/hmr',
	'@pluxel/source',
	'development',
	'types',
	'import',
	'module',
	'default',
] as const

const SOURCE_EXTENSION_ALIAS: Record<string, string[]> = {
	'.js': ['.ts', '.tsx', '.d.ts', '.js', '.jsx'],
	'.jsx': ['.tsx', '.ts', '.jsx', '.js'],
	'.mjs': ['.mts', '.d.mts', '.mjs'],
	'.cjs': ['.cts', '.d.cts', '.cjs'],
}

const MAX_REEXPORT_DEPTH = 16
const MAX_VISITED_MODULES = 64
const MAX_SOURCE_BYTES = 2 * 1024 * 1024
const PARSEABLE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|d\.[cm]?ts)$/i

function checkSignal(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new InspectionError('aborted', 'Source resolution was aborted', {
			cause: signal.reason,
		})
	}
}

function invalid(message: string): never {
	throw new InspectionError('invalid_input', message)
}

function validateKeys(value: unknown, allowed: readonly string[]): void {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		invalid('Expected an options object')
	}
	const known = new Set(allowed)
	for (const key of Object.keys(value)) {
		if (!known.has(key)) invalid(`Unknown option: ${key}`)
	}
}

function normalizeRequest(raw: string | ResolveImportRequest): ResolveImportRequest {
	if (typeof raw === 'string') {
		const trimmed = raw.trim()
		if (!trimmed) invalid('Expected a non-empty import specifier')
		// '#' at index 0 is a package subpath import (e.g. '#i18n'); later '#' splits symbol shorthand.
		const hash = trimmed.indexOf('#', 1)
		if (hash !== -1) {
			const specifier = trimmed.slice(0, hash).trim()
			const symbol = trimmed.slice(hash + 1).trim()
			if (!specifier) invalid(`Missing import specifier before '#': ${raw}`)
			if (!symbol) invalid(`Missing symbol name after '#': ${raw}`)
			return Object.freeze({ specifier, symbol })
		}
		return Object.freeze({ specifier: trimmed })
	}
	validateKeys(raw, ['specifier', 'symbol'])
	if (typeof raw.specifier !== 'string' || !raw.specifier.trim()) {
		invalid('Expected a non-empty request.specifier')
	}
	if (raw.symbol !== undefined && (typeof raw.symbol !== 'string' || !raw.symbol.trim())) {
		invalid('Expected a non-empty request.symbol when provided')
	}
	return Object.freeze({
		specifier: raw.specifier.trim(),
		...(raw.symbol !== undefined ? { symbol: raw.symbol.trim() } : {}),
	})
}

function isBarePackageSpecifier(specifier: string): boolean {
	return !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('#')
}

function buildLineStarts(code: string): number[] {
	const starts = [0]
	for (let i = 0; i < code.length; i++) {
		if (code.charCodeAt(i) === 10) starts.push(i + 1)
	}
	return starts
}

function offsetToPosition(
	starts: readonly number[],
	offset: number,
): { line: number; column: number } {
	let lo = 0
	let hi = starts.length - 1
	while (lo <= hi) {
		const mid = (lo + hi) >> 1
		if (starts[mid]! <= offset) lo = mid + 1
		else hi = mid - 1
	}
	const lineIdx = Math.max(0, hi)
	return { line: lineIdx + 1, column: offset - starts[lineIdx]! + 1 }
}

function spanToLocation(
	file: string,
	starts: readonly number[],
	startOffset: number,
	endOffset: number,
): InspectionSourceLocation {
	const start = offsetToPosition(starts, Math.max(0, startOffset))
	const end = offsetToPosition(starts, Math.max(startOffset, endOffset))
	return Object.freeze({
		file,
		start: Object.freeze(start),
		end: Object.freeze(end),
	})
}

function readNodeName(node: unknown): string | undefined {
	if (!node || typeof node !== 'object') return undefined
	const rec = node as AstNode
	if (typeof rec.name === 'string') return rec.name
	if (typeof rec.value === 'string') return rec.value
	return undefined
}

function readSpan(node: unknown): readonly [number, number] | undefined {
	if (!node || typeof node !== 'object') return undefined
	const rec = node as AstNode
	if (typeof rec.start === 'number' && typeof rec.end === 'number') {
		return [rec.start, rec.end]
	}
	return undefined
}

function collectPatternBindings(
	pattern: unknown,
	out: Array<{ name: string; node: AstNode }>,
): void {
	if (!pattern || typeof pattern !== 'object') return
	const node = pattern as AstNode
	switch (node.type) {
		case 'Identifier':
			if (typeof node.name === 'string') out.push({ name: node.name, node })
			break
		case 'ObjectPattern':
			if (Array.isArray(node.properties)) {
				for (const prop of node.properties) {
					if (!prop || typeof prop !== 'object') continue
					const p = prop as AstNode
					if (p.type === 'RestElement') collectPatternBindings(p.argument, out)
					else collectPatternBindings(p.value, out)
				}
			}
			break
		case 'ArrayPattern':
			if (Array.isArray(node.elements)) {
				for (const el of node.elements) collectPatternBindings(el, out)
			}
			break
		case 'AssignmentPattern':
			collectPatternBindings(node.left, out)
			break
		case 'RestElement':
			collectPatternBindings(node.argument, out)
			break
	}
}

interface LocalDeclaration {
	readonly name: string
	readonly kind: ResolvedSymbolKind
	readonly isType: boolean
	readonly location: InspectionSourceLocation
}

interface LocalImport {
	readonly localName: string
	readonly importedName: string | '*'
	readonly source: string
	readonly isType: boolean
	readonly location: InspectionSourceLocation
}

interface NamedExport {
	readonly exportedName: string
	readonly localName?: string
	readonly source?: string
	readonly importedName?: string
	readonly isType: boolean
	readonly kind?: ResolvedSymbolKind
	readonly location: InspectionSourceLocation
}

interface NamespaceReexport {
	readonly exportedName: string
	readonly source: string
	readonly isType: boolean
	readonly location: InspectionSourceLocation
}

interface StarReexport {
	readonly source: string
	readonly isType: boolean
	readonly location: InspectionSourceLocation
}

interface ParsedModuleExports {
	readonly file: string
	readonly declarations: ReadonlyMap<string, LocalDeclaration>
	readonly imports: ReadonlyMap<string, LocalImport>
	readonly namedExports: ReadonlyMap<string, NamedExport>
	readonly namespaceReexports: ReadonlyMap<string, NamespaceReexport>
	readonly starReexports: readonly StarReexport[]
	readonly defaultExport?: Readonly<{
		kind: ResolvedSymbolKind
		isType: boolean
		location: InspectionSourceLocation
		localName?: string
	}>
	readonly parseErrors: readonly InspectionDiagnostic[]
}

function indexDeclarationStatement(
	file: string,
	starts: readonly number[],
	stmt: AstNode,
	target: Map<string, LocalDeclaration>,
): LocalDeclaration[] {
	const added: LocalDeclaration[] = []
	const span = readSpan(stmt)
	if (!span) return added
	const loc = spanToLocation(file, starts, span[0], span[1])

	const push = (
		name: string | undefined,
		kind: ResolvedSymbolKind,
		isType: boolean,
		nodeLocation: InspectionSourceLocation = loc,
	) => {
		if (!name) return
		const decl: LocalDeclaration = { name, kind, isType, location: nodeLocation }
		if (!target.has(name)) target.set(name, decl)
		added.push(decl)
	}

	switch (stmt.type) {
		case 'FunctionDeclaration':
		case 'TSDeclareFunction':
			push(readNodeName(stmt.id), 'function', false)
			break
		case 'ClassDeclaration':
			push(readNodeName(stmt.id), 'class', false)
			break
		case 'TSTypeAliasDeclaration':
			push(readNodeName(stmt.id), 'type', true)
			break
		case 'TSInterfaceDeclaration':
			push(readNodeName(stmt.id), 'interface', true)
			break
		case 'TSEnumDeclaration':
			push(readNodeName(stmt.id), 'enum', false)
			break
		case 'TSModuleDeclaration':
			push(readNodeName(stmt.id), 'namespace', false)
			break
		case 'VariableDeclaration':
			if (Array.isArray(stmt.declarations)) {
				for (const declarator of stmt.declarations) {
					if (!declarator || typeof declarator !== 'object') continue
					const d = declarator as AstNode
					const bindings: Array<{ name: string; node: AstNode }> = []
					collectPatternBindings(d.id, bindings)
					const dSpan = readSpan(d) ?? span
					const dLoc = spanToLocation(file, starts, dSpan[0], dSpan[1])
					for (const binding of bindings) {
						push(binding.name, 'variable', false, dLoc)
					}
				}
			}
			break
	}
	return added
}

function parseModuleExports(file: string, code: string): ParsedModuleExports {
	const starts = buildLineStarts(code)
	const parsed = parseSync(file, code, {
		lang: getLangFromId(file),
		sourceType: /\.c[jt]s$/i.test(file) ? 'commonjs' : 'module',
	})

	const parseErrors: InspectionDiagnostic[] = parsed.errors.slice(0, 5).map((err) => ({
		code: 'parse_error',
		message: err.message,
		file,
	}))

	const declarations = new Map<string, LocalDeclaration>()
	const imports = new Map<string, LocalImport>()
	const namedExports = new Map<string, NamedExport>()
	const namespaceReexports = new Map<string, NamespaceReexport>()
	const starReexports: StarReexport[] = []
	let defaultExport: ParsedModuleExports['defaultExport']

	const body = parsed.program.body as unknown as readonly AstNode[]

	for (const stmt of body) {
		if (!stmt || typeof stmt !== 'object') continue
		const span = readSpan(stmt)
		const stmtLoc = span ? spanToLocation(file, starts, span[0], span[1]) : undefined

		if (stmt.type === 'ImportDeclaration') {
			const source = readNodeName(stmt.source)
			if (!source || !Array.isArray(stmt.specifiers) || !stmtLoc) continue
			const stmtIsType = stmt.importKind === 'type'
			for (const spec of stmt.specifiers) {
				if (!spec || typeof spec !== 'object') continue
				const s = spec as AstNode
				const localName = readNodeName(s.local)
				if (!localName) continue
				const sSpan = readSpan(s)
				const sLoc = sSpan ? spanToLocation(file, starts, sSpan[0], sSpan[1]) : stmtLoc
				const isType = stmtIsType || s.importKind === 'type'
				if (s.type === 'ImportSpecifier') {
					const importedName = readNodeName(s.imported)
					if (importedName) {
						imports.set(localName, { localName, importedName, source, isType, location: sLoc })
					}
				} else if (s.type === 'ImportDefaultSpecifier') {
					imports.set(localName, {
						localName,
						importedName: 'default',
						source,
						isType,
						location: sLoc,
					})
				} else if (s.type === 'ImportNamespaceSpecifier') {
					imports.set(localName, { localName, importedName: '*', source, isType, location: sLoc })
				}
			}
			continue
		}

		if (stmt.type === 'ExportNamedDeclaration') {
			const source = readNodeName(stmt.source)
			const stmtIsType = stmt.exportKind === 'type'
			if (stmt.declaration && typeof stmt.declaration === 'object') {
				const added = indexDeclarationStatement(
					file,
					starts,
					stmt.declaration as AstNode,
					declarations,
				)
				for (const decl of added) {
					namedExports.set(decl.name, {
						exportedName: decl.name,
						localName: decl.name,
						isType: stmtIsType || decl.isType,
						kind: decl.kind,
						location: decl.location,
					})
				}
			}
			if (Array.isArray(stmt.specifiers) && stmtLoc) {
				for (const spec of stmt.specifiers) {
					if (!spec || typeof spec !== 'object') continue
					const s = spec as AstNode
					const exportedName = readNodeName(s.exported)
					const localName = readNodeName(s.local)
					if (!exportedName || !localName) continue
					const sSpan = readSpan(s)
					const sLoc = sSpan ? spanToLocation(file, starts, sSpan[0], sSpan[1]) : stmtLoc
					const isType = stmtIsType || s.exportKind === 'type'
					if (source) {
						namedExports.set(exportedName, {
							exportedName,
							importedName: localName,
							source,
							isType,
							location: sLoc,
						})
					} else {
						namedExports.set(exportedName, {
							exportedName,
							localName,
							isType,
							location: sLoc,
						})
					}
				}
			}
			continue
		}

		if (stmt.type === 'ExportDefaultDeclaration' && stmtLoc) {
			const decl = stmt.declaration as AstNode | undefined
			let kind: ResolvedSymbolKind = 'default'
			let localName: string | undefined
			if (decl?.type === 'FunctionDeclaration' || decl?.type === 'TSDeclareFunction') {
				kind = 'function'
				const name = readNodeName(decl.id)
				if (name) indexDeclarationStatement(file, starts, decl, declarations)
			} else if (decl?.type === 'ClassDeclaration') {
				kind = 'class'
				const name = readNodeName(decl.id)
				if (name) indexDeclarationStatement(file, starts, decl, declarations)
			} else if (decl?.type === 'Identifier') {
				localName = readNodeName(decl)
			}
			defaultExport = { kind, isType: false, location: stmtLoc, localName }
			continue
		}

		if (stmt.type === 'ExportAllDeclaration' && stmtLoc) {
			const source = readNodeName(stmt.source)
			if (!source) continue
			const isType = stmt.exportKind === 'type'
			const exportedName = readNodeName(stmt.exported)
			if (exportedName) {
				namespaceReexports.set(exportedName, { exportedName, source, isType, location: stmtLoc })
			} else {
				starReexports.push({ source, isType, location: stmtLoc })
			}
			continue
		}

		indexDeclarationStatement(file, starts, stmt, declarations)
	}

	return {
		file,
		declarations,
		imports,
		namedExports,
		namespaceReexports,
		starReexports,
		defaultExport,
		parseErrors,
	}
}

class ModuleAnalysisContext {
	private readonly parsedCache = new Map<string, ParsedModuleExports>()
	private readonly manifestNameCache = new Map<string, string | null>()
	private readonly fileResolver: (file: string, request: string) => OxcResolveResult | null
	private workspacePackagesPromise?: Promise<readonly InspectionPackage[]>

	constructor(
		readonly root: string,
		readonly conditions: readonly string[],
		readonly signal?: AbortSignal,
	) {
		this.fileResolver = createOxcFileResolver({
			conditionNames: conditions,
			extensionAlias: SOURCE_EXTENSION_ALIAS,
			tsconfig: 'auto',
		})
	}

	async getWorkspacePackages(): Promise<readonly InspectionPackage[]> {
		this.workspacePackagesPromise ??= discoverPackages(this.root, { signal: this.signal })
		return this.workspacePackagesPromise
	}

	async readPackageName(packageJsonPath: string | undefined): Promise<string | null> {
		if (!packageJsonPath) return null
		const cached = this.manifestNameCache.get(packageJsonPath)
		if (cached !== undefined) return cached
		try {
			const parsed = JSON.parse(await readFile(packageJsonPath, 'utf8')) as { name?: unknown }
			const name = typeof parsed.name === 'string' ? parsed.name : null
			this.manifestNameCache.set(packageJsonPath, name)
			return name
		} catch {
			this.manifestNameCache.set(packageJsonPath, null)
			return null
		}
	}

	resolveFromFile(
		fromFile: string,
		specifier: string,
	): { ok: true; hit: OxcResolveResult } | { ok: false; reason: string } {
		try {
			const hit = this.fileResolver(fromFile, specifier)
			if (hit) return { ok: true, hit }
			return { ok: false, reason: `Cannot resolve "${specifier}" from ${fromFile}` }
		} catch (error) {
			return {
				ok: false,
				reason: error instanceof Error ? error.message : String(error),
			}
		}
	}

	async resolveFromRoot(
		specifier: string,
	): Promise<{ ok: true; hit: OxcResolveResult } | { ok: false; reason: string }> {
		checkSignal(this.signal)
		let rootError: string | undefined
		try {
			const hit = resolveWithOxc(this.root, specifier, {
				conditionNames: this.conditions,
				extensionAlias: SOURCE_EXTENSION_ALIAS,
				tsconfig: 'auto',
			})
			if (hit) return { ok: true, hit }
		} catch (error) {
			rootError = error instanceof Error ? error.message : String(error)
		}

		// When resolving from a workspace root without --from, fall back to declared workspace
		// packages so members not listed in the root package.json still resolve cleanly.
		if (isBarePackageSpecifier(specifier)) {
			const pkgName = getRequestedPackageName(specifier)
			if (pkgName) {
				const packages = await this.getWorkspacePackages()
				const match = packages.find((pkg) => pkg.manifest.name === pkgName)
				if (match) {
					try {
						const hit = resolveWithOxc(match.root, specifier, {
							conditionNames: this.conditions,
							extensionAlias: SOURCE_EXTENSION_ALIAS,
							tsconfig: 'auto',
						})
						if (hit) return { ok: true, hit }
					} catch (error) {
						return {
							ok: false,
							reason: error instanceof Error ? error.message : String(error),
						}
					}
					return {
						ok: false,
						reason: `Package "${pkgName}" exists at ${match.root}, but "${specifier}" is not exported`,
					}
				}
			}
		}

		return {
			ok: false,
			reason: rootError ?? `Cannot resolve "${specifier}" from ${this.root}`,
		}
	}

	async parse(file: string): Promise<ParsedModuleExports | { error: InspectionDiagnostic }> {
		checkSignal(this.signal)
		const cached = this.parsedCache.get(file)
		if (cached) return cached
		if (!PARSEABLE_EXTENSIONS.test(file)) {
			return {
				error: {
					code: 'unsupported_module',
					message: `File extension is not a JS/TS module: ${file}`,
					file,
				},
			}
		}
		try {
			const info = await stat(file)
			if (info.size > MAX_SOURCE_BYTES) {
				return {
					error: {
						code: 'file_too_large',
						message: `File exceeds ${MAX_SOURCE_BYTES} byte inspection limit: ${file}`,
						file,
					},
				}
			}
			const code = await readFile(file, 'utf8')
			const parsed = parseModuleExports(file, code)
			this.parsedCache.set(file, parsed)
			return parsed
		} catch (error) {
			return {
				error: {
					code: 'read_failed',
					message: error instanceof Error ? error.message : String(error),
					file,
				},
			}
		}
	}

	async findSymbol(entryFile: string, symbolName: string): Promise<ResolvedSymbolResult> {
		const visited = new Set<string>()
		const gaps: InspectionDiagnostic[] = []
		const found = await this.traceSymbol(entryFile, symbolName, [], visited, gaps, 0)
		if (found) return found
		return Object.freeze({
			status: 'not-found',
			name: symbolName,
			reason:
				gaps.length > 0
					? `Symbol "${symbolName}" was not found statically (${gaps[0]!.message})`
					: `Symbol "${symbolName}" is not exported from ${entryFile}`,
			gaps: Object.freeze(gaps),
		})
	}

	private async traceSymbol(
		file: string,
		symbolName: string,
		via: readonly string[],
		visited: Set<string>,
		gaps: InspectionDiagnostic[],
		depth: number,
	): Promise<Extract<ResolvedSymbolResult, { status: 'found' }> | undefined> {
		checkSignal(this.signal)
		if (depth > MAX_REEXPORT_DEPTH) {
			gaps.push({
				code: 'depth_limit',
				message: `Re-export depth limit (${MAX_REEXPORT_DEPTH}) exceeded while tracing "${symbolName}"`,
				file,
			})
			return undefined
		}
		const visitKey = `${file}\0${symbolName}`
		if (visited.has(visitKey)) return undefined
		if (visited.size >= MAX_VISITED_MODULES) {
			gaps.push({
				code: 'budget_exceeded',
				message: `Visited module limit (${MAX_VISITED_MODULES}) exceeded while tracing "${symbolName}"`,
				file,
			})
			return undefined
		}
		visited.add(visitKey)

		const parsed = await this.parse(file)
		if ('error' in parsed) {
			gaps.push(parsed.error)
			return undefined
		}
		if (parsed.parseErrors.length > 0) gaps.push(...parsed.parseErrors)

		if (symbolName === 'default') {
			if (parsed.defaultExport) {
				const def = parsed.defaultExport
				if (def.localName) {
					const localDecl = parsed.declarations.get(def.localName)
					if (localDecl) {
						return Object.freeze({
							status: 'found',
							name: symbolName,
							kind: localDecl.kind,
							isType: localDecl.isType,
							declaration: localDecl.location,
							via: Object.freeze([...via]),
						})
					}
					const localImport = parsed.imports.get(def.localName)
					if (localImport) {
						return this.followImport(file, localImport, symbolName, via, visited, gaps, depth)
					}
				}
				return Object.freeze({
					status: 'found',
					name: symbolName,
					kind: def.kind,
					isType: def.isType,
					declaration: def.location,
					via: Object.freeze([...via]),
				})
			}
			// Check `export { foo as default }` or `export { default } from './mod'`
		}

		const named = parsed.namedExports.get(symbolName)
		if (named) {
			if (named.source && named.importedName) {
				const resolved = this.resolveFromFile(file, named.source)
				if ('reason' in resolved) {
					gaps.push({
						code: 'unresolved_reexport',
						message: resolved.reason,
						file,
						location: named.location,
					})
					return undefined
				}
				const targetFile = await canonicalFile(resolved.hit.path)
				const next = await this.traceSymbol(
					targetFile,
					named.importedName,
					[...via, file],
					visited,
					gaps,
					depth + 1,
				)
				if (next)
					return Object.freeze({ ...next, name: symbolName, isType: named.isType || next.isType })
				return undefined
			}
			if (named.kind) {
				return Object.freeze({
					status: 'found',
					name: symbolName,
					kind: named.kind,
					isType: named.isType,
					declaration: named.location,
					via: Object.freeze([...via]),
				})
			}
			if (named.localName) {
				const localDecl = parsed.declarations.get(named.localName)
				if (localDecl) {
					return Object.freeze({
						status: 'found',
						name: symbolName,
						kind: localDecl.kind,
						isType: named.isType || localDecl.isType,
						declaration: localDecl.location,
						via: Object.freeze([...via]),
					})
				}
				const localImport = parsed.imports.get(named.localName)
				if (localImport) {
					const followed = await this.followImport(
						file,
						localImport,
						symbolName,
						via,
						visited,
						gaps,
						depth,
					)
					if (followed) {
						return Object.freeze({ ...followed, isType: named.isType || followed.isType })
					}
					return undefined
				}
				return Object.freeze({
					status: 'found',
					name: symbolName,
					kind: 're-export',
					isType: named.isType,
					declaration: named.location,
					via: Object.freeze([...via]),
				})
			}
		}

		const ns = parsed.namespaceReexports.get(symbolName)
		if (ns) {
			const resolved = this.resolveFromFile(file, ns.source)
			if ('hit' in resolved) {
				const targetFile = await canonicalFile(resolved.hit.path)
				return Object.freeze({
					status: 'found',
					name: symbolName,
					kind: 'namespace',
					isType: ns.isType,
					declaration: Object.freeze({
						file: targetFile,
						start: Object.freeze({ line: 1, column: 1 }),
						end: Object.freeze({ line: 1, column: 1 }),
					}),
					via: Object.freeze([...via, file]),
				})
			}
			gaps.push({
				code: 'unresolved_reexport',
				message: resolved.reason,
				file,
				location: ns.location,
			})
			return undefined
		}

		// Follow `export * from '...'` barrels.
		if (symbolName !== 'default') {
			for (const star of parsed.starReexports) {
				const resolved = this.resolveFromFile(file, star.source)
				if ('reason' in resolved) {
					gaps.push({
						code: 'unresolved_reexport',
						message: resolved.reason,
						file,
						location: star.location,
					})
					continue
				}
				const targetFile = await canonicalFile(resolved.hit.path)
				const next = await this.traceSymbol(
					targetFile,
					symbolName,
					[...via, file],
					visited,
					gaps,
					depth + 1,
				)
				if (next) return Object.freeze({ ...next, isType: star.isType || next.isType })
			}
		}

		return undefined
	}

	private async followImport(
		file: string,
		localImport: LocalImport,
		exportedName: string,
		via: readonly string[],
		visited: Set<string>,
		gaps: InspectionDiagnostic[],
		depth: number,
	): Promise<Extract<ResolvedSymbolResult, { status: 'found' }> | undefined> {
		const resolved = this.resolveFromFile(file, localImport.source)
		if ('reason' in resolved) {
			gaps.push({
				code: 'unresolved_reexport',
				message: resolved.reason,
				file,
				location: localImport.location,
			})
			return undefined
		}
		const targetFile = await canonicalFile(resolved.hit.path)
		if (localImport.importedName === '*') {
			return Object.freeze({
				status: 'found',
				name: exportedName,
				kind: 'namespace',
				isType: localImport.isType,
				declaration: Object.freeze({
					file: targetFile,
					start: Object.freeze({ line: 1, column: 1 }),
					end: Object.freeze({ line: 1, column: 1 }),
				}),
				via: Object.freeze([...via, file]),
			})
		}
		const next = await this.traceSymbol(
			targetFile,
			localImport.importedName,
			[...via, file],
			visited,
			gaps,
			depth + 1,
		)
		if (next) {
			return Object.freeze({
				...next,
				name: exportedName,
				isType: localImport.isType || next.isType,
			})
		}
		return undefined
	}

	async collectExports(entryFile: string): Promise<{
		readonly status: 'complete' | 'partial'
		readonly entries: readonly ResolvedExportEntry[]
		readonly gaps: readonly InspectionDiagnostic[]
	}> {
		const byName = new Map<string, ResolvedExportEntry>()
		const visited = new Set<string>()
		const gaps: InspectionDiagnostic[] = []
		await this.walkExports(entryFile, byName, visited, gaps, 0, true, false)
		const entries = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
		return Object.freeze({
			status: gaps.length === 0 ? 'complete' : 'partial',
			entries: Object.freeze(entries),
			gaps: Object.freeze(gaps),
		})
	}

	private async walkExports(
		file: string,
		byName: Map<string, ResolvedExportEntry>,
		visited: Set<string>,
		gaps: InspectionDiagnostic[],
		depth: number,
		includeDefault: boolean,
		forceType: boolean,
	): Promise<void> {
		checkSignal(this.signal)
		if (visited.has(file)) return
		if (depth > 8 || visited.size >= 32) {
			gaps.push({
				code: 'budget_exceeded',
				message: `Export traversal limit reached at ${file}`,
				file,
			})
			return
		}
		visited.add(file)

		const parsed = await this.parse(file)
		if ('error' in parsed) {
			gaps.push(parsed.error)
			return
		}
		if (parsed.parseErrors.length > 0) gaps.push(...parsed.parseErrors)

		if (includeDefault && parsed.defaultExport && !byName.has('default')) {
			const def = parsed.defaultExport
			const decl = def.localName ? parsed.declarations.get(def.localName) : undefined
			byName.set(
				'default',
				Object.freeze({
					name: 'default',
					isType: forceType || decl?.isType || def.isType,
					kind: decl?.kind ?? def.kind,
					location: decl?.location ?? def.location,
				}),
			)
		}

		for (const named of parsed.namedExports.values()) {
			if (named.exportedName === 'default' && !includeDefault) continue
			if (byName.has(named.exportedName)) continue
			if (named.source) {
				byName.set(
					named.exportedName,
					Object.freeze({
						name: named.exportedName,
						isType: forceType || named.isType,
						kind: 're-export',
						location: named.location,
						source: named.source,
					}),
				)
			} else if (named.kind) {
				byName.set(
					named.exportedName,
					Object.freeze({
						name: named.exportedName,
						isType: forceType || named.isType,
						kind: named.kind,
						location: named.location,
					}),
				)
			} else if (named.localName) {
				const decl = parsed.declarations.get(named.localName)
				const imp = decl ? undefined : parsed.imports.get(named.localName)
				byName.set(
					named.exportedName,
					Object.freeze({
						name: named.exportedName,
						isType: forceType || named.isType || decl?.isType || imp?.isType || false,
						kind: decl?.kind ?? 're-export',
						location: decl?.location ?? named.location,
						...(imp ? { source: imp.source } : {}),
					}),
				)
			}
		}

		for (const ns of parsed.namespaceReexports.values()) {
			if (byName.has(ns.exportedName)) continue
			byName.set(
				ns.exportedName,
				Object.freeze({
					name: ns.exportedName,
					isType: forceType || ns.isType,
					kind: 'namespace',
					location: ns.location,
					source: ns.source,
				}),
			)
		}

		for (const star of parsed.starReexports) {
			const resolved = this.resolveFromFile(file, star.source)
			if ('reason' in resolved) {
				gaps.push({
					code: 'unresolved_reexport',
					message: resolved.reason,
					file,
					location: star.location,
				})
				continue
			}
			const targetFile = await canonicalFile(resolved.hit.path)
			await this.walkExports(
				targetFile,
				byName,
				visited,
				gaps,
				depth + 1,
				false,
				forceType || star.isType,
			)
		}
	}
}

async function canonicalFile(path: string): Promise<string> {
	try {
		return await realpath(path)
	} catch {
		return resolve(path)
	}
}

async function resolveRootDirectory(rootInput: string | undefined): Promise<string> {
	const raw = rootInput === undefined ? process.cwd() : rootInput
	if (typeof raw !== 'string' || !raw.trim()) invalid('Expected a root directory path')
	try {
		const canonical = await realpath(resolve(raw))
		const info = await stat(canonical)
		if (!info.isDirectory()) throw new Error('Not a directory')
		return canonical
	} catch (cause) {
		throw new InspectionError('project_not_found', `Project directory not found: ${raw}`, { cause })
	}
}

/**
 * Resolve one or more module specifiers (optionally with `#Symbol` or `{ specifier, symbol }`)
 * to author source files using OXC with Pluxel source conditions, and optionally trace exported
 * symbols across static re-export chains or enumerate module exports.
 */
export async function resolveImports(
	requests: readonly (string | ResolveImportRequest)[],
	options: ResolveImportsOptions = {},
): Promise<readonly ResolvedImportResult[]> {
	validateKeys(options, ['root', 'from', 'includeExports', 'conditions', 'signal'])
	checkSignal(options.signal)
	if (!Array.isArray(requests) || requests.length === 0) {
		invalid('Pass at least one import specifier')
	}
	if (options.includeExports !== undefined && typeof options.includeExports !== 'boolean') {
		invalid('Expected includeExports to be a boolean')
	}
	if (
		options.conditions !== undefined &&
		(!Array.isArray(options.conditions) ||
			options.conditions.some((c) => typeof c !== 'string' || !c.trim()))
	) {
		invalid('Expected conditions to be an array of non-empty strings')
	}

	const normalized = requests.map(normalizeRequest)
	const root = await resolveRootDirectory(options.root)

	let fromFile: string | undefined
	if (options.from !== undefined) {
		if (typeof options.from !== 'string' || !options.from.trim()) {
			invalid('Expected a non-empty `from` file path')
		}
		const candidate = isAbsolute(options.from) ? options.from : resolve(root, options.from)
		try {
			const canonical = await realpath(candidate)
			const info = await stat(canonical)
			if (!info.isFile()) {
				invalid(`Expected \`from\` to be an existing file: ${options.from}`)
			}
			fromFile = canonical
		} catch (cause) {
			if (cause instanceof InspectionError) throw cause
			throw new InspectionError('invalid_input', `Importing file not found: ${options.from}`, {
				cause,
			})
		}
	}

	const conditions = options.conditions?.length
		? [...options.conditions]
		: [...DEFAULT_SOURCE_CONDITIONS]
	const ctx = new ModuleAnalysisContext(root, conditions, options.signal)

	const results: ResolvedImportResult[] = []
	for (const request of normalized) {
		checkSignal(options.signal)
		const resolved = fromFile
			? ctx.resolveFromFile(fromFile, request.specifier)
			: await ctx.resolveFromRoot(request.specifier)

		if ('reason' in resolved) {
			results.push(
				Object.freeze({
					status: 'not-found',
					request,
					from: fromFile ?? root,
					reason: resolved.reason,
				}),
			)
			continue
		}

		const file = await canonicalFile(resolved.hit.path)
		const packageJsonPath = resolved.hit.packageJsonPath
			? await canonicalFile(resolved.hit.packageJsonPath)
			: undefined
		const packageRoot = packageJsonPath ? dirname(packageJsonPath) : null
		const packageName = await ctx.readPackageName(packageJsonPath)
		const symbol = request.symbol ? await ctx.findSymbol(file, request.symbol) : undefined
		const exports = options.includeExports ? await ctx.collectExports(file) : undefined

		results.push(
			Object.freeze({
				status: 'resolved',
				request,
				from: fromFile ?? root,
				file,
				packageName,
				packageRoot,
				...(symbol ? { symbol } : {}),
				...(exports ? { exports } : {}),
			}),
		)
	}

	return Object.freeze(results)
}

function readDeclaredExportKeys(exportsField: unknown): readonly string[] {
	if (typeof exportsField === 'string') return Object.freeze(['.'])
	if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
		return Object.freeze([])
	}
	const keys = Object.keys(exportsField as Record<string, unknown>)
	if (keys.length === 0) return Object.freeze([])
	// Condition map at top level (e.g. { import: './dist/index.mjs' }) means single '.' export.
	if (keys.every((key) => !key.startsWith('.'))) return Object.freeze(['.'])
	return Object.freeze(keys)
}

/**
 * List declared workspace packages with their directory paths, plugin status, and package.json
 * export subpaths.
 */
export async function listWorkspacePackages(
	options: ListWorkspacePackagesOptions = {},
): Promise<readonly WorkspacePackageSummary[]> {
	validateKeys(options, ['root', 'filter', 'pluginsOnly', 'signal'])
	checkSignal(options.signal)
	if (options.filter !== undefined && typeof options.filter !== 'string') {
		invalid('Expected filter to be a string')
	}
	if (options.pluginsOnly !== undefined && typeof options.pluginsOnly !== 'boolean') {
		invalid('Expected pluginsOnly to be a boolean')
	}

	const root = await resolveRootDirectory(options.root)
	let discovered: readonly InspectionPackage[]
	try {
		discovered = await discoverPackages(root, { signal: options.signal })
	} catch (cause) {
		if (cause instanceof InspectionWorkspaceError) {
			throw new InspectionError(cause.code, cause.message, { cause })
		}
		throw cause
	}

	const needle = options.filter?.trim().toLowerCase()
	const items: WorkspacePackageSummary[] = []
	for (const pkg of discovered) {
		checkSignal(options.signal)
		const rel = relative(root, pkg.root) || '.'
		const name = typeof pkg.manifest.name === 'string' ? pkg.manifest.name : null
		const version = typeof pkg.manifest.version === 'string' ? pkg.manifest.version : null
		const isPlugin = hasExportCondition(pkg.manifest.exports, '@pluxel/hmr')
		if (options.pluginsOnly && !isPlugin) continue
		if (needle) {
			const hitName = name?.toLowerCase().includes(needle) ?? false
			const hitPath = rel.toLowerCase().includes(needle)
			if (!hitName && !hitPath) continue
		}
		items.push(
			Object.freeze({
				name,
				root: pkg.root,
				relativeRoot: rel,
				manifest: pkg.manifestPath,
				version,
				private: pkg.manifest.private === true,
				isPlugin,
				exports: readDeclaredExportKeys(pkg.manifest.exports),
			}),
		)
	}
	return Object.freeze(items)
}
