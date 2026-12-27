import { readFileSync, realpathSync, existsSync, globSync, statSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { version } from 'typescript'
import { serverFS } from 'typescript/fs'
import {
	API,
	DiagnosticCategory,
	SymbolFlags,
	type Project,
	type Symbol as NativeSymbol,
} from 'typescript/sync'
import {
	CommentDirectiveType,
	createScanner,
	ScriptKind,
	SyntaxKind,
	type ClassDeclaration,
	type ExportDeclaration,
	type Identifier,
	type ImportDeclaration,
	type ImportTypeNode,
	type Node,
	type SourceFile,
	type StringLiteral,
	type VariableDeclaration,
} from 'typescript/ast'
import { parseSync, Visitor, type Node as OxcNode } from 'oxc-parser'
import type { PluginDefinitionAddress } from '@pluxel/core'
import type { InspectedSemanticOwner } from '../compiler/semantics.ts'
import type { ConfigDeclarationFact } from '../compiler/config-schema.ts'
import { parseStandaloneWithLang } from '../compiler/ast.ts'
import { createJsonArtifactStore, isArtifactCacheDisabled } from '../cache/artifact-store.ts'
import { isPathInside } from '../internal/fs-utils.ts'
import type {
	ControlCatalogEntry,
	PluginControlDependencies,
	PluginControlManifest,
} from '@pluxel/core/internal/control-manifest'
import { publicInstanceMembers, readDocumentation } from './public-members'
import { emitNativeDeclarations } from '../typescript/emit-declarations'

type CompilerContracts = Pick<
	typeof import('@pluxel/core/internal/control-manifest'),
	| 'PLUGIN_CONTROL_MANIFEST_FORMAT'
	| 'encodeControlData'
	| 'isControlExportName'
	| 'renderControlCatalog'
	| 'renderPluginDescriptors'
	| 'verifyPluginControlMaterial'
> & {
	pluginDefinitionIndexKey: (typeof import('@pluxel/core'))['pluginDefinitionIndexKey']
	formatPluginDefinitionReference: (typeof import('@pluxel/core'))['formatPluginDefinitionReference']
	controlSha256(content: string | Uint8Array): string
}

export type PluginControlSource = Readonly<{
	moduleId: string
	className: string
	definition: PluginDefinitionAddress
	forkable?: boolean
	dependencies?: PluginControlDependencies
}>
export type ServiceControlSource = PluginControlSource &
	Readonly<{ access: 'all' | 'root' | 'owner' }>

export type PluginControlGeneration = Readonly<{
	format: PluginControlManifest['format']
	snapshot: string
	manifest: PluginControlManifest
	files: Readonly<Record<string, string>>
	/** Original physical files read by this compilation, including type-only dependencies. */
	inputs: Readonly<Record<string, string>>
	/** Relevant frozen inputs per canonical definition, for selective type-only HMR. */
	definitionInputs: Readonly<Record<string, readonly string[]>>
}>

const posix = (path: string): string => path.split(sep).join('/')
const moduleFile = (id: string): string => resolve(id.split(/[?#]/, 1)[0]!)
const NODE_MODULES_SEGMENT = `${sep}node_modules${sep}`
const CONTROL_CACHE_VERSION = 5
const MAX_TRACKED_MISSING_PATHS = 2048
const FILE_IO_BATCH_SIZE = 64
const SYMBOL_QUERY_BATCH_SIZE = 1024
const DEFAULT_NO_PROJECT_LIB = ['ES2024', 'ESNext.Disposable', 'DOM', 'DOM.Iterable'] as const
const fail = (message: string): never => {
	throw new Error(`[pluxel:control] ${message}`)
}

function resolveNodeTypes(projectDir: string, root: string): string {
	const candidates = projectDir === root ? [projectDir] : [projectDir, root]
	for (const directory of candidates) {
		try {
			return dirname(
				createRequire(resolve(directory, 'package.json')).resolve('@types/node/package.json'),
			)
		} catch {}
	}
	return dirname(createRequire(import.meta.url).resolve('@types/node/package.json'))
}

function batchGetSymbolsAtLocations(
	checker: Project['checker'],
	nodes: readonly Node[],
): Map<Node, NativeSymbol | undefined> {
	const results = new Map<Node, NativeSymbol | undefined>()
	if (nodes.length === 0) return results
	const unique: Node[] = []
	for (const node of nodes) {
		if (!results.has(node)) {
			results.set(node, undefined)
			unique.push(node)
		}
	}
	for (let index = 0; index < unique.length; index += SYMBOL_QUERY_BATCH_SIZE) {
		const chunk = unique.slice(index, index + SYMBOL_QUERY_BATCH_SIZE)
		const symbols = checker.getSymbolAtLocation(chunk)
		for (let i = 0; i < chunk.length; i++) {
			results.set(chunk[i]!, symbols[i])
		}
	}
	return results
}

function isPureDeclarationName(child: Node): boolean {
	const parent = child.parent
	if (!parent) return false
	switch (parent.kind) {
		case SyntaxKind.Parameter:
		case SyntaxKind.TypeParameter:
		case SyntaxKind.PropertySignature:
		case SyntaxKind.MethodSignature:
		case SyntaxKind.PropertyDeclaration:
		case SyntaxKind.MethodDeclaration:
		case SyntaxKind.GetAccessor:
		case SyntaxKind.SetAccessor:
		case SyntaxKind.NamedTupleMember:
		case SyntaxKind.EnumMember:
			return (parent as { name?: Node }).name === child
		default:
			return false
	}
}

/**
 * Sound fast-path proving a declaration file is a pure ES module that cannot contribute
 * ambient declarations (`!externalModuleIndicator`, triple-slash type/lib directives, or
 * `declare global`). Any uncertain case returns `false` and falls back to TS7's SourceFile.
 */
function isDefinitelyPureExternalModule(text: string): boolean {
	if (
		text.includes('///') ||
		text.includes('\\u') ||
		/\bglobal\b/.test(text) ||
		/\bexport\s+as\s+namespace\b/.test(text) ||
		(!text.includes('import') && !text.includes('export'))
	) {
		return false
	}
	const scanner = createScanner(true, undefined, text)
	let braceDepth = 0
	let parenDepth = 0
	let bracketDepth = 0
	let prevToken: SyntaxKind | undefined
	let token = scanner.scan()
	while (token !== SyntaxKind.EndOfFile) {
		if (token === SyntaxKind.TemplateHead || token === SyntaxKind.SlashToken) {
			return false
		}
		if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
			const atStatementStart =
				prevToken === undefined ||
				prevToken === SyntaxKind.SemicolonToken ||
				prevToken === SyntaxKind.CloseBraceToken ||
				(scanner.hasPrecedingLineBreak() &&
					prevToken !== SyntaxKind.DotToken &&
					prevToken !== SyntaxKind.QuestionDotToken &&
					prevToken !== SyntaxKind.ColonToken &&
					prevToken !== SyntaxKind.EqualsToken &&
					prevToken !== SyntaxKind.CommaToken)
			if (atStatementStart && token === SyntaxKind.ExportKeyword) {
				const next = scanner.lookAhead(() => scanner.scan())
				if (next === SyntaxKind.AsKeyword) return false
				switch (next) {
					case SyntaxKind.DefaultKeyword:
					case SyntaxKind.OpenBraceToken:
					case SyntaxKind.AsteriskToken:
					case SyntaxKind.TypeKeyword:
					case SyntaxKind.DeclareKeyword:
					case SyntaxKind.InterfaceKeyword:
					case SyntaxKind.ClassKeyword:
					case SyntaxKind.AbstractKeyword:
					case SyntaxKind.FunctionKeyword:
					case SyntaxKind.AsyncKeyword:
					case SyntaxKind.ConstKeyword:
					case SyntaxKind.LetKeyword:
					case SyntaxKind.VarKeyword:
					case SyntaxKind.EnumKeyword:
					case SyntaxKind.NamespaceKeyword:
					case SyntaxKind.ModuleKeyword:
					case SyntaxKind.EqualsToken:
					case SyntaxKind.ImportKeyword:
						return true
				}
			} else if (atStatementStart && token === SyntaxKind.ImportKeyword) {
				const isModuleImport = scanner.lookAhead(() => {
					const next = scanner.scan()
					switch (next) {
						case SyntaxKind.StringLiteral:
						case SyntaxKind.OpenBraceToken:
						case SyntaxKind.AsteriskToken:
						case SyntaxKind.DeferKeyword:
							return true
						case SyntaxKind.TypeKeyword: {
							const afterType = scanner.scan()
							if (
								afterType === SyntaxKind.OpenBraceToken ||
								afterType === SyntaxKind.AsteriskToken ||
								afterType === SyntaxKind.FromKeyword ||
								afterType === SyntaxKind.CommaToken
							) {
								return true
							}
							if (afterType === SyntaxKind.Identifier) {
								const afterIdent = scanner.scan()
								if (afterIdent === SyntaxKind.FromKeyword || afterIdent === SyntaxKind.CommaToken) {
									return true
								}
								if (afterIdent === SyntaxKind.EqualsToken) {
									return scanner.scan() === SyntaxKind.RequireKeyword
								}
							}
							return false
						}
						case SyntaxKind.Identifier: {
							const afterIdent = scanner.scan()
							if (afterIdent === SyntaxKind.FromKeyword || afterIdent === SyntaxKind.CommaToken) {
								return true
							}
							if (afterIdent === SyntaxKind.EqualsToken) {
								return scanner.scan() === SyntaxKind.RequireKeyword
							}
							return false
						}
						default:
							return false
					}
				})
				if (isModuleImport) return true
			}
		}
		if (token === SyntaxKind.OpenBraceToken) braceDepth++
		else if (token === SyntaxKind.CloseBraceToken) braceDepth = Math.max(0, braceDepth - 1)
		else if (token === SyntaxKind.OpenParenToken) parenDepth++
		else if (token === SyntaxKind.CloseParenToken) parenDepth = Math.max(0, parenDepth - 1)
		else if (token === SyntaxKind.OpenBracketToken) bracketDepth++
		else if (token === SyntaxKind.CloseBracketToken) bracketDepth = Math.max(0, bracketDepth - 1)
		prevToken = token
		token = scanner.scan()
	}
	return false
}

type CachedControlPayload = Readonly<{
	ambientFiles: readonly string[]
	missingPaths: readonly string[]
	generation: {
		format: PluginControlManifest['format']
		snapshot: string
		manifest: PluginControlManifest
		files: Record<string, string>
		inputs: Record<string, string>
		definitionInputs: Record<string, readonly string[]>
	}
}>

function listAmbientDeclarationFiles(projectDir: string): string[] | undefined {
	try {
		return globSync('**/*.d.{ts,mts,cts}', {
			cwd: projectDir,
			exclude: ['**/node_modules/**', '**/dist/**', '**/.pluxel/**', '**/.git/**'],
		})
			.map((entry) => resolve(projectDir, entry))
			.sort()
	} catch {
		return undefined
	}
}

function shouldTrackMissingPath(
	candidate: string,
	root: string,
	projectDir: string,
	temporary: string,
): boolean {
	if (candidate.startsWith(temporary + sep) || candidate.includes(NODE_MODULES_SEGMENT)) {
		return false
	}
	const inScope = isPathInside(root, candidate) || isPathInside(projectDir, candidate)
	if (!inScope) return false
	const segments = candidate.split(sep)
	return !segments.includes('.pluxel') && !segments.includes('dist')
}

async function readCachedControlGeneration(options: {
	cacheDir: string
	cacheKey: string
	ambientFiles: readonly string[]
	verifyPluginControlMaterial: CompilerContracts['verifyPluginControlMaterial']
	controlSha256: CompilerContracts['controlSha256']
}): Promise<PluginControlGeneration | undefined> {
	const store = createJsonArtifactStore<CachedControlPayload>({
		dir: options.cacheDir,
		version: CONTROL_CACHE_VERSION,
	})
	const parsed = await store.read(options.cacheKey)
	if (
		!parsed ||
		!Array.isArray(parsed.ambientFiles) ||
		!Array.isArray(parsed.missingPaths) ||
		parsed.ambientFiles.length !== options.ambientFiles.length ||
		parsed.ambientFiles.some((file, index) => file !== options.ambientFiles[index]) ||
		parsed.missingPaths.some((file) => existsSync(file)) ||
		!parsed.generation?.inputs ||
		!parsed.generation.manifest ||
		!parsed.generation.files
	) {
		return undefined
	}
	const inputEntries = Object.entries(parsed.generation.inputs)
	for (let index = 0; index < inputEntries.length; index += FILE_IO_BATCH_SIZE) {
		const results = await Promise.all(
			inputEntries
				.slice(index, index + FILE_IO_BATCH_SIZE)
				.map(async ([filePath, expectedDigest]) => {
					const content = await readFile(filePath, 'utf8').catch((): undefined => undefined)
					return content !== undefined && options.controlSha256(content) === expectedDigest
				}),
		)
		if (results.some((ok) => !ok)) {
			return undefined
		}
	}
	try {
		await options.verifyPluginControlMaterial(parsed.generation.manifest, parsed.generation.files)
	} catch {
		return undefined
	}
	return Object.freeze({
		format: parsed.generation.format,
		snapshot: parsed.generation.snapshot,
		manifest: Object.freeze(parsed.generation.manifest),
		files: Object.freeze(parsed.generation.files),
		inputs: Object.freeze(parsed.generation.inputs),
		definitionInputs: Object.freeze(
			Object.fromEntries(
				Object.entries(parsed.generation.definitionInputs).map(([k, v]) => [k, Object.freeze(v)]),
			),
		),
	})
}

async function writeCachedControlGeneration(options: {
	cacheDir: string
	cacheKey: string
	ambientFiles: readonly string[]
	missingPaths: readonly string[]
	generation: PluginControlGeneration
}): Promise<void> {
	const store = createJsonArtifactStore<CachedControlPayload>({
		dir: options.cacheDir,
		version: CONTROL_CACHE_VERSION,
	})
	await store.write(options.cacheKey, {
		ambientFiles: options.ambientFiles,
		missingPaths: options.missingPaths,
		generation: {
			format: options.generation.format,
			snapshot: options.generation.snapshot,
			manifest: options.generation.manifest,
			files: { ...options.generation.files },
			inputs: { ...options.generation.inputs },
			definitionInputs: { ...options.generation.definitionInputs },
		},
	})
}

type ConfigSource = {
	path: readonly string[]
	source: string
	className: string
	documentation?: string
	expression: string
	dependencies: readonly { source: string; name: string; declaration: string }[]
}
type ConfigShape = { input: string; output: string; sources: ConfigSource[] }

/**
 * Analyze without evaluation, then run the installed native declaration emitter over a frozen
 * physical copy of that exact TypeScript program. No project source or package entry is loaded.
 */
export async function generateControl(options: {
	contracts: CompilerContracts
	root: string
	definitions: readonly PluginControlSource[]
	services?: readonly ServiceControlSource[]
	/** Compiler project owned by the build root; false selects the explicit no-project defaults. */
	tsconfig?: string | false
	/** Exact preprocessed source seen by the semantic pass; keyed by physical module id. */
	sources?: ReadonlyMap<string, string>
	/** Standalone application materials carry declarations; package SDKs may anchor installed public types. */
	typeImports?: 'closure' | 'package'
	/** Optional persistent content-addressed cache directory for skipping unchanged TS7 control builds. */
	cacheDir?: string
	signal?: AbortSignal
	pluginAnalysis?: readonly [
		Pick<typeof import('../compiler/semantics.ts'), 'inspectPluginSource'>,
		Pick<typeof import('../compiler/config-schema.ts'), 'extractConfigDeclarationFacts'>,
	]
}): Promise<PluginControlGeneration> {
	const {
		pluginDefinitionIndexKey,
		formatPluginDefinitionReference,
		controlSha256,
		encodeControlData,
		isControlExportName,
		renderControlCatalog,
		renderPluginDescriptors,
		verifyPluginControlMaterial,
	} = options.contracts
	const root = realpathSync(resolve(options.root))
	const definitions = [
		...options.definitions.map(({ moduleId, className, definition, forkable, dependencies }) => ({
			moduleId,
			className,
			definition,
			forkable,
			dependencies,
			kind: 'plugin' as const,
		})),
		...(options.services ?? [])
			.filter(
				({ definition }) =>
					definition.entry.kind !== 'package-subpath' ||
					!definition.entry.subpath.split('/').includes('internal'),
			)
			.map(({ moduleId, className, definition, access }) => ({
				moduleId,
				className,
				definition,
				access,
				kind: 'service' as const,
			})),
	].sort((a, b) =>
		pluginDefinitionIndexKey(a.definition).localeCompare(pluginDefinitionIndexKey(b.definition)),
	)
	const overrides = new Map(
		[...(options.sources ?? [])].map(([path, code]) => [moduleFile(path), code]),
	)
	const projectConfig =
		options.tsconfig === false
			? undefined
			: options.tsconfig === undefined
				? findConfig(root)
				: resolve(root, options.tsconfig)
	const projectDir = projectConfig ? dirname(projectConfig) : root
	const nodeTypes = resolveNodeTypes(projectDir, root)
	const nodeTypesRealpath = (() => {
		try {
			return realpathSync(nodeTypes)
		} catch {
			return nodeTypes
		}
	})()
	const cacheDir =
		options.cacheDir && !isArtifactCacheDisabled() ? resolve(root, options.cacheDir) : undefined
	const ambientFiles = cacheDir ? listAmbientDeclarationFiles(projectDir) : undefined
	const cacheKey =
		cacheDir && ambientFiles !== undefined
			? controlSha256(
					encodeControlData({
						version: CONTROL_CACHE_VERSION,
						format: options.contracts.PLUGIN_CONTROL_MANIFEST_FORMAT,
						compiler: `typescript@${version}`,
						nodeTypes: nodeTypesRealpath,
						root,
						tsconfig: projectConfig ?? false,
						typeImports: options.typeImports ?? 'closure',
						definitions: definitions.map((entry) => ({
							kind: entry.kind,
							moduleId: moduleFile(entry.moduleId),
							className: entry.className,
							definition: entry.definition,
							...(entry.kind === 'plugin' && entry.forkable !== undefined
								? { forkable: entry.forkable }
								: {}),
							...(entry.kind === 'plugin' && entry.dependencies
								? { dependencies: entry.dependencies }
								: {}),
							...(entry.kind === 'service' ? { access: entry.access } : {}),
						})),
						overrides: [...overrides.entries()]
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([path, code]) => [path, controlSha256(code)]),
					}),
				)
			: undefined
	if (cacheDir && cacheKey && ambientFiles !== undefined) {
		options.signal?.throwIfAborted()
		const cached = await readCachedControlGeneration({
			cacheDir,
			cacheKey,
			ambientFiles,
			verifyPluginControlMaterial,
			controlSha256,
		})
		if (cached) return cached
	}
	const temporary = await mkdtemp(resolve(tmpdir(), 'pluxel-control-'))
	const captured = new Map<string, string>(),
		originals = new Map<string, string>(),
		realpaths = new Map<string, string>(),
		missingPaths = new Set<string>()
	let missingPathsOverflow = false
	const recordMissing = (key: string): void => {
		if (!missingPathsOverflow && shouldTrackMissingPath(key, root, projectDir, temporary)) {
			if (missingPaths.size >= MAX_TRACKED_MISSING_PATHS) missingPathsOverflow = true
			else missingPaths.add(key)
		}
	}
	const read = (path: string): string | null => {
		const key = resolve(path)
		if (captured.has(key)) return captured.get(key)!
		let content: string
		try {
			content = readFileSync(key, 'utf8')
		} catch (error) {
			if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') {
				if (error.code === 'ENOENT') recordMissing(key)
				return null
			}
			throw error
		}
		if (captured.size >= 16384) fail('TypeScript input file budget exceeded (16384 files)')
		originals.set(key, content)
		captured.set(key, overrides.get(key) ?? content)
		return captured.get(key)!
	}
	let activeReadFile: (path: string) => string | undefined = (path) => read(path) ?? undefined
	let activeFileExists: (path: string) => boolean | typeof serverFS.useOS = (path) => {
		const key = resolve(path)
		if (captured.has(key)) return true
		if (!shouldTrackMissingPath(key, root, projectDir, temporary)) return serverFS.useOS
		try {
			return statSync(key).isFile()
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			if (code === 'ENOENT' || code === 'ENOTDIR') recordMissing(key)
			return false
		}
	}
	let activeRealpath: (path: string) => string = (path) => {
		try {
			const actual = realpathSync(path)
			realpaths.set(resolve(path), actual)
			return actual
		} catch {
			return path
		}
	}
	const api = new API({
		cwd: root,
		fs: {
			readFile: (path) => activeReadFile(path),
			fileExists: (path) => activeFileExists(path),
			directoryExists: serverFS.useOS,
			getAccessibleEntries: serverFS.useOS,
			realpath: (path) => activeRealpath(path),
			stat: serverFS.useOS,
			writeFile: serverFS.useOS,
			removeFile: serverFS.useOS,
		},
	})
	let sourceSnapshot: ReturnType<API['createSnapshot']> | undefined
	let declarationSnapshot: ReturnType<API['createSnapshot']> | undefined
	try {
		// Type directives resolve from the project directory. Keep this virtual config
		// there while all physical emitter inputs stay outside the watched workspace.
		const config = resolve(projectDir, `.tsconfig-${basename(temporary)}.json`)
		const authorConfig = projectConfig ? api.parseConfigFile(projectConfig) : undefined
		const ambientRoots = authorConfig?.fileNames.filter((path) => /\.d\.[cm]?ts$/.test(path)) ?? []
		const owners = new Map<string, InspectedSemanticOwner>()
		const forkableByOwner = new Map<string, boolean>()
		const configs = new Map<string, ConfigDeclarationFact>()
		const helpers = new Map<string, string>()
		const pluginAnalysis = options.pluginAnalysis
		const pluginModuleIds = [
			...new Set(
				definitions
					.filter((source) => source.kind !== 'service')
					.map((source) => moduleFile(source.moduleId)),
			),
		]
		if (pluginModuleIds.length > 0) {
			const inspected = await pluginAnalysis![0].inspectPluginSource({
				moduleIds: pluginModuleIds,
				root,
				cacheAst: true,
				readSource: async (path) => read(path) ?? fail(`Source disappeared: ${path}`),
			})
			for (const def of inspected.definitions)
				forkableByOwner.set(`${def.moduleId}#${def.className}`, def.forkable === true)
			for (const owner of inspected.owners)
				owners.set(`${owner.moduleId}#${owner.className}`, owner)
			for (const item of inspected.files) {
				if (!/\.[cm]?[jt]sx?$/.test(item.id)) continue
				const ast =
					parseStandaloneWithLang(item.code, item.id) ??
					fail(`Cannot parse config source ${item.id}`)
				for (const fact of pluginAnalysis![1].extractConfigDeclarationFacts(
					ast,
					item.code,
					item.id,
					fail,
				).declarations) {
					const key = `${item.id}#${fact.className}`
					configs.set(key, fact)
					helpers.set(key, `__pluxelControlSchema_${fact.className}`)
				}
			}
		}
		for (const [key, fact] of configs) {
			const owner = owners.get(key)
			if (!owner) continue
			const code =
				captured.get(owner.moduleId) ??
				read(owner.moduleId) ??
				fail(`Missing config source ${owner.moduleId}`)
			captured.set(
				owner.moduleId,
				`${code}\nexport const ${helpers.get(key)!} = ${fact.schemaExpression};\ntype __pluxelControlRequireObject_${owner.className}<T extends object> = T;\nexport type __pluxelControlOutput_${owner.className} = __pluxelControlRequireObject_${owner.className}<NonNullable<(typeof ${helpers.get(key)!})['~standard']['types']>['output']>;\n`,
			)
		}
		const instanceExports = new Map<string, string>()
		for (const source of definitions) {
			const path = moduleFile(source.moduleId)
			const key = `${path}#${source.className}`
			if (instanceExports.has(key)) continue
			const code = captured.get(path) ?? read(path) ?? fail(`Missing Plugin source ${path}`)
			const ast =
				parseStandaloneWithLang(overrides.get(path) ?? originals.get(path) ?? code, path) ??
				fail(`Cannot parse control source ${path}`)
			const named = ast.body.some(
				(statement) =>
					statement.type === 'ExportNamedDeclaration' &&
					statement.declaration?.type === 'ClassDeclaration' &&
					statement.declaration.id?.name === source.className,
			)
			const name = named ? source.className : `__pluxelControlInstance_${source.className}`
			instanceExports.set(key, name)
			if (!named) captured.set(path, `${code}\nexport type ${name} = ${source.className};\n`)
		}
		const configuredTypes = authorConfig?.options.types as readonly string[] | undefined
		const configuredTypeRoots = authorConfig?.options.typeRoots as readonly string[] | undefined
		captured.set(
			config,
			JSON.stringify({
				...(projectConfig ? { extends: projectConfig } : {}),
				files: [...definitions.map((entry) => moduleFile(entry.moduleId)), ...ambientRoots],
				include: [],
				compilerOptions: {
					...(projectConfig ? {} : { target: 'ES2023', lib: [...DEFAULT_NO_PROJECT_LIB] }),
					types: configuredTypes ?? [nodeTypes],
					// Leave native package-export resolution intact for directives such as vite/client.
					typeRoots: configuredTypeRoots,
					module: 'ESNext',
					moduleResolution: 'bundler',
					noEmit: true,
					experimentalDecorators: true,
					customConditions: (authorConfig?.options.customConditions as string[]) ?? ['@pluxel/hmr'],
					skipLibCheck: true,
					incremental: false,
					composite: false,
				},
			}),
		)
		options.signal?.throwIfAborted()
		const identities = new Map<string, string>()
		const identify = (path: string): string => {
			const physical = resolve(path)
			let known = identities.get(physical)
			if (known) return known
			let directory = dirname(physical)
			while (true) {
				const manifestPath = resolve(directory, 'package.json')
				const json = read(manifestPath)
				if (json !== null) {
					let manifest: { name?: string; version?: string }
					try {
						manifest = JSON.parse(json)
					} catch {
						fail(`Invalid package metadata: ${manifestPath}`)
					}
					if (manifest!.name) {
						known = `${manifest!.name}@${manifest!.version ?? 'workspace'}/${posix(relative(directory, physical))}`
						break
					}
				}
				const parent = dirname(directory)
				if (parent === directory) break
				directory = parent
			}
			known ??= `source/${posix(relative(root, physical))}`
			identities.set(physical, known)
			return known
		}
		let names: readonly string[]
		const defaultLibraries = new Set<string>()
		const jsonFiles = new Set<string>()
		let strictNullChecks: boolean
		let projectTypeRoots: readonly string[] | undefined
		let projectCustomConditions: readonly string[] | undefined
		let emittedLocalTypeImports: ReadonlyMap<string, string>
		type SourceDefinitionFacts = Readonly<{
			fileName: string
			keys: readonly string[]
			shape: ConfigShape | undefined
			classDocumentation: string
		}>
		const sourceFacts = new Map<(typeof definitions)[number], SourceDefinitionFacts>()
		sourceSnapshot = api.createSnapshot({ openProjects: [config] })
		{
			const project =
				sourceSnapshot.getConfiguredProject(config) ??
				fail('Native TypeScript did not open the control program')
			const configurationErrors = project.program
				.getProgramDiagnostics()
				.filter((diagnostic) => diagnostic.category === DiagnosticCategory.Error)
			if (configurationErrors.length > 0)
				fail(
					`Native TypeScript configuration failed:\n${configurationErrors.map((diagnostic) => `TS${diagnostic.code}: ${diagnostic.text}`).join('\n')}`,
				)
			names = project.program.getSourceFileNames()
			for (const name of names) {
				if (/\.json$/i.test(name)) {
					if (project.program.getSourceFile(name)?.scriptKind === ScriptKind.JSON) {
						jsonFiles.add(name)
					}
				} else if (
					(!/\.[cm]?[jt]sx?$/i.test(name) || /\.d\.[cm]?ts$/i.test(name)) &&
					project.program.getSourceFileMetadata(name)?.isDefaultLibrary
				) {
					defaultLibraries.add(name)
				}
			}
			const compilerOptions = project.program.getCompilerOptions()
			strictNullChecks = compilerOptions.strictNullChecks ?? false
			projectTypeRoots = compilerOptions.typeRoots
			projectCustomConditions = compilerOptions.customConditions
			// Native standard-library and automatic type discovery may use its internal cache.
			// Ensure every program source is frozen in `captured` and `originals` without
			// eagerly fetching binary ASTs for unchanged `.d.ts` files.
			for (const name of names) {
				if (!originals.has(name)) {
					try {
						const disk = readFileSync(name, 'utf8')
						originals.set(name, disk)
						if (!captured.has(name)) captured.set(name, overrides.get(name) ?? disk)
					} catch {
						const file = project.program.getSourceFile(name)
						if (!file) fail(`Native program omitted source contents: ${name}`)
						captured.set(name, file.text)
						originals.set(name, file.text)
					}
				} else if (!captured.has(name)) {
					captured.set(name, overrides.get(name) ?? originals.get(name)!)
				}
			}
			emittedLocalTypeImports = localTypeImports(project, names)
			for (const source of definitions) {
				options.signal?.throwIfAborted()
				const file =
					project.program.getSourceFile(moduleFile(source.moduleId)) ??
					fail(`Missing TypeScript source for ${source.moduleId}`)
				const klass =
					findClass(file, source.className) ??
					fail(`Missing Plugin class ${source.className} in ${identify(file.fileName)}`)
				const classSymbol =
					project.checker.getSymbolAtLocation(klass.name!) ??
					fail(`Cannot resolve class ${source.className}`)
				const instance = project.checker.getDeclaredTypeOfSymbol(classSymbol)
				const keys = project.checker
					.getPropertiesOfType(instance)
					.map((symbol) => symbol.name)
					.sort()
				const shape =
					source.kind === 'service'
						? undefined
						: configTree(
								project,
								owners,
								configs,
								helpers,
								`${file.fileName}#${source.className}`,
								[],
								identify,
							)
				sourceFacts.set(source, {
					fileName: file.fileName,
					keys,
					shape,
					classDocumentation: originalDocumentation(klass),
				})
			}
		}
		const declarationFiles = await emitDeclarations({
			temporary,
			root,
			projectConfig,
			config,
			names,
			defaultLibraries,
			jsonFiles,
			captured,
			originals,
			localTypeImports: emittedLocalTypeImports,
			realpaths,
			typeRoots: projectTypeRoots,
			customConditions: projectCustomConditions,
			signal: options.signal,
		})
		// Native emitted references exclude implementation imports that must not couple
		// independent Plugins. Reuse the same native TS7 process and already-loaded
		// lib/node_modules declarations by switching the active project snapshot while
		// keeping Snapshot #1 alive until Snapshot #2 retains unchanged source files.
		const declarationConfig = resolve(
			dirname(config),
			`.tsconfig-types-${basename(temporary)}.json`,
		)
		const baseConfig = JSON.parse(captured.get(config)!)
		const nonDefaultNames = names.filter((name) => !defaultLibraries.has(name))
		captured.set(declarationConfig, JSON.stringify({ ...baseConfig, files: nonDefaultNames }))
		const changedDeclarationFiles = [...declarationFiles.keys()].filter(
			(path) => declarationFiles.get(path) !== captured.get(path),
		)
		activeReadFile = (path) => {
			const key = resolve(path)
			return declarationFiles.get(key) ?? captured.get(key)
		}
		activeFileExists = (path) => {
			const key = resolve(path)
			if (declarationFiles.has(key) || captured.has(key)) return true
			return shouldTrackMissingPath(key, root, projectDir, temporary) ? false : serverFS.useOS
		}
		activeRealpath = (path) => realpaths.get(resolve(path)) ?? path
		declarationSnapshot = sourceSnapshot.update({
			openProjects: [declarationConfig],
			closeProjects: [config],
			fileNotifications: {
				created: [declarationConfig],
				changed: changedDeclarationFiles,
			},
		})
		sourceSnapshot.dispose()
		sourceSnapshot = undefined
		let declarationProject =
			declarationSnapshot.getConfiguredProject(declarationConfig) ??
			fail('Native TypeScript did not open the emitted declaration program')
		let declarationProgramNames = declarationProject.program.getSourceFileNames()
		if (defaultLibraries.size > 0) {
			const declarationNameSet = new Set<string>(declarationProgramNames)
			const missingDefaultLibs = [...defaultLibraries].filter(
				(name) => !declarationNameSet.has(name),
			)
			if (missingDefaultLibs.length > 0) {
				captured.set(
					declarationConfig,
					JSON.stringify({ ...baseConfig, files: [...nonDefaultNames, ...missingDefaultLibs] }),
				)
				const previousDeclarationSnapshot = declarationSnapshot
				declarationSnapshot = previousDeclarationSnapshot.update({
					openProjects: [declarationConfig],
					fileNotifications: { changed: [declarationConfig] },
				})
				previousDeclarationSnapshot.dispose()
				declarationProject =
					declarationSnapshot.getConfiguredProject(declarationConfig) ??
					fail('Native TypeScript did not open the emitted declaration program')
				declarationProgramNames = declarationProject.program.getSourceFileNames()
			}
		}
		const declarationGraph = createDeclarationGraph(
			declarationProject,
			declarationFiles,
			ambientRoots,
			defaultLibraries,
			jsonFiles,
			declarationProgramNames,
		)
		const resolveDeclaration = (specifier: string, importer: string): string | undefined => {
			if (!specifier.startsWith('.') && !isAbsolute(specifier)) return undefined
			const candidate = resolve(dirname(importer), specifier)
			const stem = candidate.replace(/\.(?:js|mjs|cjs)$/, '')
			for (const file of [
				candidate,
				`${stem}.ts`,
				`${stem}.mts`,
				`${stem}.cts`,
				`${stem}.d.ts`,
				`${stem}.d.mts`,
				`${stem}.d.cts`,
				`${candidate}.ts`,
				`${candidate}.mts`,
				`${candidate}.d.ts`,
				resolve(candidate, 'index.ts'),
				resolve(candidate, 'index.d.ts'),
			])
				if (declarationFiles.has(file)) return file
			return fail(
				`Declaration dependency cannot be relocated: ${identify(importer)} -> ${specifier}`,
			)
		}
		const selectedDeclarations = new Set<string>()
		const visitDeclaration = (path: string) => {
			if (selectedDeclarations.has(path)) return
			selectedDeclarations.add(path)
			const text = declarationFiles.get(path) ?? fail(`Missing declaration for ${identify(path)}`)
			if (jsonFiles.has(path)) return
			for (const reference of declarationReferences(text, path)) {
				const target = resolveDeclaration(reference.specifier, path)
				if (target) visitDeclaration(target)
			}
		}
		for (const source of definitions) visitDeclaration(moduleFile(source.moduleId))
		for (const path of ambientRoots) visitDeclaration(path)
		const materials: Record<string, string> = {}
		const declarationPaths = new Map<string, string>()
		for (const original of selectedDeclarations)
			declarationPaths.set(
				original,
				`types/${controlSha256(identify(original)).slice(0, 16)}/${basenameDeclaration(original)}`,
			)
		const locate = (specifier: string, importer: string): string | undefined => {
			if (!specifier.startsWith('.') && !isAbsolute(specifier)) return undefined
			const target = resolveDeclaration(specifier, importer)
			if (target && !declarationPaths.has(target))
				fail(`Type reference lies outside the emitted declaration closure: ${identify(target)}`)
			return target
		}
		const rewriteImports = (
			text: string,
			importer: string,
			output: string,
			typeExpression = false,
		): string => {
			const prefix = typeExpression ? 'type __Control = ' : ''
			let rewritten = text
			for (const reference of declarationReferences(prefix + text, importer).sort(
				(a, b) => b.start - a.start,
			)) {
				const target = locate(reference.specifier, importer)
				if (!target) continue
				let path = posix(relative(dirname(output), declarationPaths.get(target)!))
				if (reference.kind === 'module')
					path = path.replace(/\.d\.(ts|mts|cts)$/, (_, extension: string) =>
						extension === 'mts' ? '.mjs' : extension === 'cts' ? '.cjs' : '.js',
					)
				if (!path.startsWith('.')) path = `./${path}`
				rewritten =
					rewritten.slice(0, reference.start - prefix.length) +
					JSON.stringify(path) +
					rewritten.slice(reference.end - prefix.length)
			}
			return rewritten
		}
		for (const original of selectedDeclarations) {
			const text = declarationFiles.get(original)!
			const destination = declarationPaths.get(original)!
			materials[destination] = jsonFiles.has(original)
				? text
				: rewriteImports(text, original, destination)
		}
		const declarationHashes = new Map<string, string>()
		const declarationContract = (paths: ReadonlySet<string>) =>
			[...paths]
				.map((path) => {
					let sha256 = declarationHashes.get(path)
					if (!sha256) {
						const materialPath = declarationPaths.get(path)
						sha256 = controlSha256(
							materialPath && !jsonFiles.has(path)
								? encodeControlData(normalizeDeclaration(materials[materialPath]!, materialPath))
								: (declarationFiles.get(path) ?? fail(`Missing declaration input ${path}`)),
						)
						declarationHashes.set(path, sha256)
					}
					return { source: identify(path), sha256 }
				})
				.sort((a, b) => a.source.localeCompare(b.source))
		const pathsByIdentity = new Map(
			[...declarationFiles.keys()].map((path) => [identify(path), path]),
		)
		const definitionInputs: Record<string, readonly string[]> = {}
		const sharedMetadata = [...originals.keys()].filter(
			(path) =>
				!jsonFiles.has(path) && !/\.[cm]?[jt]sx?$/.test(path) && !path.startsWith(temporary + sep),
		)
		const configurationSources: string[] = []
		const hasRestrictedService = definitions.some(
			(entry) => entry.kind === 'service' && entry.access !== 'all',
		)
		const declarations: string[] = [
			...ambientRoots.map(
				(path) => `/// <reference path=${JSON.stringify(`./${declarationPaths.get(path)!}`)} />\n`,
			),
			...(options.definitions.length > 0
				? ["import type { PluginDescriptor } from '@pluxel/core/internal/control-reference'\n"]
				: []),
			hasRestrictedService
				? "import type { SERVICE_ACCESS, ServiceDefinition } from '@pluxel/core'\n"
				: "import type { ServiceDefinition } from '@pluxel/core'\n",
			"type __ControlInput<S extends { readonly '~standard': { readonly types?: { readonly input: unknown; readonly output: unknown } } }> = NonNullable<S['~standard']['types']>['input']\ntype __ControlOutput<S extends { readonly '~standard': { readonly types?: { readonly input: unknown; readonly output: unknown } } }> = NonNullable<S['~standard']['types']>['output']\n",
		]
		const exported = new Set<string>([
			'PluginDescriptor',
			'ServiceDefinition',
			...(hasRestrictedService ? ['SERVICE_ACCESS'] : []),
			'__ControlInput',
			'__ControlOutput',
		])
		const manifestDefinitions: PluginControlManifest['definitions'][number][] = []
		const catalog: ControlCatalogEntry[] = []
		const manifestServices: PluginControlManifest['services'][number][] = []
		for (const source of definitions) {
			options.signal?.throwIfAborted()
			const { fileName, keys, shape, classDocumentation } = sourceFacts.get(source)!
			let exportName = isControlExportName(source.definition.exportName)
				? source.definition.exportName
				: `Plugin_${controlSha256(pluginDefinitionIndexKey(source.definition)).slice(0, 16)}`
			const exportedNames = (name: string): readonly string[] => [
				name,
				`${name}ConfigInput`,
				`${name}ConfigOutput`,
				`${name}ConfigDeclaration`,
				`${name}Instance`,
				`__${name}Class`,
			]
			if (exportedNames(exportName).some((name) => exported.has(name)))
				exportName = `Plugin_${controlSha256(pluginDefinitionIndexKey(source.definition)).slice(0, 32)}`
			if (exportedNames(exportName).some((name) => exported.has(name)))
				fail(`Generated export name collision for ${pluginDefinitionIndexKey(source.definition)}`)
			for (const name of exportedNames(exportName)) exported.add(name)
			const canonicalClass =
				options.typeImports !== 'package' || source.definition.entry.kind === 'source-entry'
					? undefined
					: `${source.definition.entry.packageName}${source.definition.entry.kind === 'package-subpath' ? source.definition.entry.subpath.slice(1) : ''}`
			const localDeclaration =
				declarationPaths.get(fileName) ??
				fail(`No native declaration emitted for ${identify(fileName)}`)
			const classImport =
				canonicalClass ??
				`./${localDeclaration.replace(/\.d\.(ts|mts|cts)$/, (_, extension: string) => (extension === 'mts' ? '.mjs' : extension === 'cts' ? '.cjs' : '.js'))}`
			const className = canonicalClass
				? source.definition.exportName
				: instanceExports.get(`${moduleFile(source.moduleId)}#${source.className}`)!
			let instanceType = `import(${JSON.stringify(classImport)}).${className}`
			if (!isControlExportName(className)) {
				instanceType = `__${exportName}Class`
				declarations.push(
					`import type { ${JSON.stringify(className)} as ${instanceType} } from ${JSON.stringify(classImport)}\n`,
				)
			}
			const input = shape ? rewriteImports(shape.input, fileName, 'index.d.mts', true) : 'never'
			const output = shape ? rewriteImports(shape.output, fileName, 'index.d.mts', true) : 'never'
			const emittedFile = declarationProject.program.getSourceFile(fileName)
			const emittedClass = emittedFile && findClass(emittedFile, source.className)
			const emittedSymbol =
				emittedClass?.name && declarationProject.checker.getSymbolAtLocation(emittedClass.name)
			if (!emittedClass || !emittedSymbol)
				throw new Error(
					`Missing emitted control class ${source.className} in ${identify(fileName)}`,
				)
			const emittedInstance = declarationProject.checker.getDeclaredTypeOfSymbol(emittedSymbol)
			const members = new Set<string>()
			for (const member of publicInstanceMembers(
				declarationProject,
				emittedInstance,
				undefined,
				source.kind,
			))
				members.add(member.name)
			const summary = readDocumentation([emittedClass], true)
			catalog.push({
				...(source.kind === 'service'
					? { kind: 'service' as const, access: source.access }
					: { kind: 'plugin' as const, hasConfig: shape !== undefined }),
				reference: formatPluginDefinitionReference(source.definition),
				exportName,
				...(summary && { documentation: summary }),
				members: [...members],
			})
			if (source.kind === 'service') {
				const serviceInstanceType =
					source.access === 'all'
						? instanceType
						: `${instanceType} & { readonly [SERVICE_ACCESS]?: ${JSON.stringify(source.access)} }`
				declarations.push(
					`${classDocumentation}export type ${exportName}Instance = ${serviceInstanceType}\n`,
					`${classDocumentation}export declare const ${exportName}: ServiceDefinition<${exportName}Instance, ${JSON.stringify(source.access)}>\n`,
				)
				const instanceInputs = declarationGraph.closure([fileName])
				definitionInputs[pluginDefinitionIndexKey(source.definition)] = Object.freeze(
					[...new Set([...instanceInputs, ...sharedMetadata])].sort(),
				)
				manifestServices.push(
					Object.freeze({
						definition: source.definition,
						module: 'index.mjs',
						exportName,
						access: source.access,
						contract: `sha256:${controlSha256(encodeControlData({ environment: { format: 1, compiler: `typescript@${version}`, strictNullChecks }, access: source.access, keys, declarations: declarationContract(instanceInputs) }))}`,
						source: identify(fileName),
					}),
				)
				continue
			}
			const configDocumentation =
				shape?.sources
					.filter((item) => item.documentation)
					.map(
						(item) =>
							` * Original declaration at ${item.source} ${JSON.stringify(item.path)}:\n * ${escapeComment(item.documentation!)}\n`,
					)
					.join('') ?? ''
			if (shape) {
				configurationSources.push(
					`/** Original configuration expressions. These are source descriptions, never executable exports.\n${configDocumentation}${shape.sources.map((item) => ` * ${item.source} ${JSON.stringify(item.path)}\n * ${escapeComment(item.expression)}\n${item.dependencies.map((dependency) => ` * ${dependency.source} #${dependency.name}\n * ${escapeComment(dependency.declaration)}\n`).join('')}`).join('')} */\n`,
					`export type ${exportName}ConfigDeclaration = ${readonlyLiteral(shape.sources)}\n`,
				)
				declarations.push(`export type { ${exportName}ConfigDeclaration } from "./config.mjs"\n`)
			} else
				declarations.push(
					`/** This Plugin declares no managed configuration source. */\nexport type ${exportName}ConfigDeclaration = never\n`,
				)
			const physicalFile = realpaths.get(moduleFile(source.moduleId)) ?? moduleFile(source.moduleId)
			const forkable =
				forkableByOwner.get(`${physicalFile}#${source.className}`) ??
				forkableByOwner.get(`${moduleFile(source.moduleId)}#${source.className}`) ??
				source.forkable ??
				source.dependencies?.forkable ??
				false
			declarations.push(
				`/** ${shape ? `Schema input before validation, defaults and transforms, including managed Part paths.\n * See {@link ${exportName}ConfigDeclaration} for the original expressions and dependencies.\n${configDocumentation}` : 'This Plugin declares no managed configuration input.\n'} */\nexport type ${exportName}ConfigInput = ${input}\n`,
				`/** ${shape ? `Validated Schema output after defaults and transforms, including managed Part paths.\n * See {@link ${exportName}ConfigDeclaration} for the original expressions and dependencies.\n${configDocumentation}` : 'This Plugin declares no managed configuration output.\n'} */\nexport type ${exportName}ConfigOutput = ${output}\n`,
				`${classDocumentation}export type ${exportName}Instance = ${instanceType}\n`,
				`${classDocumentation}export declare const ${exportName}: PluginDescriptor<${exportName}ConfigInput, ${exportName}ConfigOutput, ${exportName}Instance, ${forkable ? 'true' : 'false'}>\n`,
			)
			const environment = {
				format: 3,
				compiler: `typescript@${version}`,
				strictNullChecks,
			}
			const schemaDeclarations = shape
				? shape.sources.map((item) => {
						const owner = [...owners.values()].find(
							(candidate) =>
								identify(candidate.moduleId) === item.source &&
								candidate.className === item.className,
						)!
						const helper = helpers.get(`${owner.moduleId}#${owner.className}`)!
						return {
							source: item.source,
							type: normalizeSchemaDeclaration(declarationFiles.get(owner.moduleId)!, helper),
						}
					})
				: []
			const instanceInputs = declarationGraph.closure([fileName])
			const configTypes = shape
				? shape.sources.map((item) => {
						const owner =
							pathsByIdentity.get(item.source) ??
							fail(`Missing config declaration input ${item.source}`)
						return schemaTypeDependencies(
							declarationProject,
							owner,
							helpers.get(`${owner}#${item.className}`)!,
							defaultLibraries,
						)
					})
				: []
			const configInputs = declarationGraph.closure(
				configTypes.flatMap((types) => [...types.files]),
			)
			const configSources =
				shape?.sources
					.flatMap((item) => [
						item.source,
						...item.dependencies.map((dependency) => dependency.source),
					])
					.map(
						(identity) =>
							pathsByIdentity.get(identity) ?? fail(`Missing config source input ${identity}`),
					) ?? []
			definitionInputs[pluginDefinitionIndexKey(source.definition)] = Object.freeze(
				[
					...new Set([...instanceInputs, ...configInputs, ...configSources, ...sharedMetadata]),
				].sort(),
			)
			const contracts = Object.freeze({
				config: shape
					? `sha256:${controlSha256(encodeControlData({ environment, input: normalizeType(input), output: normalizeType(output), schemas: shape.sources.map((item) => ({ path: item.path, expression: normalizeExpression(item.expression), dependencies: item.dependencies.map((dependency) => ({ source: dependency.source, name: dependency.name, declaration: normalizeSource(dependency.declaration, dependency.source) })) })), schemaDeclarations, localTypes: configTypes.map((types) => types.local), dependencies: declarationContract(configInputs) }))}`
					: null,
				instance: `sha256:${controlSha256(encodeControlData({ environment, forkable, keys, declarations: declarationContract(instanceInputs) }))}`,
			})
			manifestDefinitions.push(
				Object.freeze({
					definition: source.definition,
					module: 'index.mjs',
					exportName,
					forkable,
					contracts,
					source: identify(fileName),
				}),
			)
		}
		materials['index.d.mts'] = declarations.join('\n')
		if (configurationSources.length > 0) materials['config.d.mts'] = configurationSources.join('')
		materials['catalog.json'] = renderControlCatalog(catalog)
		const dependencyDeclarations = definitions.flatMap((item) =>
			item.kind === 'plugin' && item.dependencies
				? [{ definition: item.definition, ...item.dependencies }]
				: [],
		)
		if (dependencyDeclarations.length > 0)
			materials['dependencies.json'] =
				encodeControlData({ format: 1, definitions: dependencyDeclarations }) + '\n'
		materials['index.mjs'] = renderPluginDescriptors(
			manifestDefinitions.map((entry) => ({
				exportName: entry.exportName,
				descriptor: {
					format: 3,
					definition: entry.definition,
					forkable: entry.forkable,
					contracts: entry.contracts,
				},
			})),
			manifestServices.map((entry) => ({
				exportName: entry.exportName,
				descriptor: {
					format: 1,
					definition: entry.definition,
					contract: entry.contract,
					access: entry.access,
				},
			})),
		)
		const unsigned = {
			format: options.contracts.PLUGIN_CONTROL_MANIFEST_FORMAT,
			compiler: `typescript@${version}`,
			definitions: manifestDefinitions,
			services: manifestServices,
			files: Object.entries(materials)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([path, text]) => ({
					path,
					size: Buffer.byteLength(text),
					sha256: controlSha256(text),
				})),
		}
		const manifest: PluginControlManifest = Object.freeze({
			...unsigned,
			snapshot: `sha256:${controlSha256(encodeControlData(unsigned))}`,
		})
		materials['manifest.json'] = `${encodeControlData(manifest)}\n`
		await verifyPluginControlMaterial(manifest, materials)
		const inputs: Record<string, string> = {}
		const originalEntries = [...originals.entries()].filter(
			([path]) => !path.startsWith(temporary + sep),
		)
		for (let index = 0; index < originalEntries.length; index += FILE_IO_BATCH_SIZE) {
			const verified = await Promise.all(
				originalEntries.slice(index, index + FILE_IO_BATCH_SIZE).map(async ([path, content]) => {
					const current = await readFile(path, 'utf8').catch((): undefined => undefined)
					return {
						path,
						changed: current !== content,
						digest: current === content ? controlSha256(content) : '',
					}
				}),
			)
			for (const item of verified) {
				if (item.changed) fail(`source_changed: ${identify(item.path)}`)
				inputs[item.path] = item.digest
			}
		}
		const result: PluginControlGeneration = Object.freeze({
			format: manifest.format,
			snapshot: manifest.snapshot,
			manifest,
			files: Object.freeze(materials),
			inputs: Object.freeze(inputs),
			definitionInputs: Object.freeze(definitionInputs),
		})
		if (cacheDir && cacheKey && ambientFiles !== undefined && !missingPathsOverflow) {
			await writeCachedControlGeneration({
				cacheDir,
				cacheKey,
				ambientFiles,
				missingPaths: [...missingPaths].sort(),
				generation: result,
			})
		}
		return result
	} finally {
		sourceSnapshot?.dispose()
		declarationSnapshot?.dispose()
		api.close()
		await rm(temporary, { recursive: true, force: true })
	}
}

function findClass(file: SourceFile, name: string): ClassDeclaration | undefined {
	return file.statements.find(
		(node): node is ClassDeclaration =>
			node.kind === SyntaxKind.ClassDeclaration && (node as ClassDeclaration).name?.text === name,
	)
}

/** Native JSDoc nodes attach through decorators and exclude comment-looking strings. */
function originalDocumentation(declaration: Node): string {
	const file = declaration.getSourceFile()
	return (declaration.jsDoc ?? []).map((comment) => `${comment.getText(file)}\n`).join('')
}

function createDeclarationGraph(
	project: Project,
	declarations: ReadonlyMap<string, string>,
	ambientRoots: readonly string[],
	defaultLibraries: ReadonlySet<string>,
	jsonFiles: ReadonlySet<string>,
	programNames: readonly string[],
) {
	const programNameSet = new Set(programNames)
	const loadedFiles = new Map<string, SourceFile>()
	const getFile = (path: string): SourceFile | undefined => {
		let file = loadedFiles.get(path)
		if (!file && programNameSet.has(path)) {
			file = project.program.getSourceFile(path)
			if (file) loadedFiles.set(path, file)
		}
		return file
	}
	const isDefaultLibFile = (file: SourceFile): boolean =>
		defaultLibraries.has(file.fileName) || project.program.isSourceFileDefaultLibrary(file)
	const shared = new Set(ambientRoots)
	for (const path of programNames) {
		if (shared.has(path) || jsonFiles.has(path)) continue
		if (defaultLibraries.has(path)) {
			shared.add(path)
			continue
		}
		const text = declarations.get(path)
		if (text !== undefined && isDefinitelyPureExternalModule(text)) continue
		const file = getFile(path)
		// JSON has no externalModuleIndicator, but contributes no ambient declarations.
		if (!file || file.scriptKind === ScriptKind.JSON) continue
		if (
			!file.externalModuleIndicator ||
			project.program.isSourceFileDefaultLibrary(file) ||
			file.typeReferenceDirectives.length > 0 ||
			file.libReferenceDirectives.length > 0 ||
			file.moduleAugmentations.some((node) => node.getText(file) === 'global')
		)
			shared.add(path)
	}
	type Dependencies = { targets: readonly Node[]; witnesses: ReadonlySet<string> }
	type ResolvedModule = { targets: readonly Node[]; witnesses: readonly string[] }
	const edges = new Map<string, Dependencies>()
	const directives = new Map<string, ReadonlySet<number>>()
	const aliasedSymbols = new Map<number, NativeSymbol>()
	const moduleResolveCache = new Map<string, ResolvedModule>()
	const key = (node: Node): string => `${node.getSourceFile().fileName}:${node.pos}:${node.end}`
	const topLevel = (node: Node): Node => {
		while (node.parent && node.parent.kind !== SyntaxKind.SourceFile) node = node.parent
		return node
	}
	const getAliasedSymbolCached = (symbol: NativeSymbol): NativeSymbol => {
		if (!(symbol.flags & SymbolFlags.Alias)) return symbol
		let cached = aliasedSymbols.get(symbol.id)
		if (!cached) {
			cached = project.checker.getAliasedSymbol(symbol)
			aliasedSymbols.set(symbol.id, cached)
		}
		return cached
	}
	const moduleCacheKey = (file: SourceFile, imported: Node): string | undefined => {
		if (imported.kind !== SyntaxKind.StringLiteral) return undefined
		const specifier = (imported as StringLiteral).text
		const parent = imported.parent
		let attrs = ''
		if (parent.kind === SyntaxKind.ImportDeclaration) {
			attrs = (parent as ImportDeclaration).attributes?.getText(file) ?? ''
		} else if (parent.kind === SyntaxKind.ExportDeclaration) {
			attrs = (parent as ExportDeclaration).attributes?.getText(file) ?? ''
		} else if (
			parent.kind === SyntaxKind.LiteralType &&
			parent.parent?.kind === SyntaxKind.ImportType
		) {
			attrs = (parent.parent as ImportTypeNode).attributes?.getText(file) ?? ''
		}
		return `${file.fileName}\0${specifier}\0${attrs}`
	}
	const resolveModule = (
		imported: Node,
		hasPrequeried = false,
		prequeriedSymbol?: NativeSymbol,
	): ResolvedModule => {
		const file = imported.getSourceFile()
		const cacheKey = moduleCacheKey(file, imported)
		if (cacheKey !== undefined) {
			const cached = moduleResolveCache.get(cacheKey)
			if (cached) return cached
		}
		let symbol = hasPrequeried ? prequeriedSymbol : project.checker.getSymbolAtLocation(imported)
		if (symbol && symbol.flags & SymbolFlags.Alias) symbol = getAliasedSymbolCached(symbol)
		const targets: Node[] = []
		const witnesses: string[] = []
		let resolved = false
		for (const handle of symbol?.declarations ?? []) {
			if (defaultLibraries.has(handle.path)) {
				resolved = true
				witnesses.push(handle.path)
				continue
			}
			if (shared.has(handle.path)) {
				resolved = true
				witnesses.push(handle.path)
				continue
			}
			const node = handle.resolve()
			if (!node) continue
			resolved = true
			const targetFile = node.getSourceFile()
			witnesses.push(targetFile.fileName)
			if (isDefaultLibFile(targetFile)) continue
			if (node.kind !== SyntaxKind.SourceFile && shared.has(targetFile.fileName)) continue
			targets.push(node)
		}
		if (resolved) {
			const result: ResolvedModule = { targets, witnesses }
			if (cacheKey !== undefined) moduleResolveCache.set(cacheKey, result)
			return result
		}
		if (imported.kind === SyntaxKind.StringLiteral) {
			const specifier = (imported as StringLiteral).text
			if (!specifier.startsWith('.') && !isAbsolute(specifier)) {
				let lines = directives.get(file.fileName)
				if (!lines) {
					lines = commentDirectiveLines(file)
					directives.set(file.fileName, lines)
				}
				if (isImportSuppressed(file, imported, lines)) return { targets: [], witnesses: [] }
			}
		}
		return fail(
			`Cannot resolve emitted declaration import ${imported.getText(file)} in ${file.fileName}`,
		)
	}
	const symbolEdges = new Map<number, Dependencies>()
	const fromSymbol = (initial: NativeSymbol): Dependencies => {
		const cached = symbolEdges.get(initial.id)
		if (cached) return cached
		let symbol: NativeSymbol | undefined = initial
		const witnesses = new Set<string>(),
			aliases = new Set<number>()
		const fallback: Node[] = []
		while (symbol && symbol.flags & SymbolFlags.Alias && !aliases.has(symbol.id)) {
			aliases.add(symbol.id)
			for (const handle of symbol.declarations ?? []) {
				const declaration = handle.resolve()
				if (!declaration) continue
				const owner = topLevel(declaration)
				const imported =
					owner.kind === SyntaxKind.ImportDeclaration
						? (owner as ImportDeclaration).moduleSpecifier
						: owner.kind === SyntaxKind.ExportDeclaration
							? (owner as ExportDeclaration).moduleSpecifier
							: undefined
				if (!imported) continue
				const resolvedModule = resolveModule(imported)
				for (const witness of resolvedModule.witnesses) witnesses.add(witness)
				fallback.push(...resolvedModule.targets)
			}
			symbol = project.checker.getImmediateAliasedSymbol(symbol)
		}
		const targets: Node[] = []
		let hasTarget = false
		for (const handle of symbol?.declarations ?? []) {
			if (defaultLibraries.has(handle.path)) {
				hasTarget = true
				continue
			}
			if (shared.has(handle.path)) {
				hasTarget = true
				witnesses.add(handle.path)
				continue
			}
			const node = handle.resolve()
			if (!node) continue
			hasTarget = true
			const target = topLevel(node)
			const targetFile = target.getSourceFile()
			if (isDefaultLibFile(targetFile)) continue
			if (target.kind !== SyntaxKind.SourceFile && shared.has(targetFile.fileName)) {
				witnesses.add(targetFile.fileName)
				continue
			}
			targets.push(target)
		}
		// Native stripInternal can leave a name unbound within a resolved module.
		// Its unchanged native declaration remains the contract, as before.
		const result = { targets: hasTarget ? targets : fallback, witnesses }
		symbolEdges.set(initial.id, result)
		return result
	}
	type PreparedImport = Readonly<{
		imported: Node
		cacheKey: string | undefined
		bindings: readonly Node[] | undefined
	}>
	type PreparedNode = Readonly<{
		node: Node
		identity: string
		file: SourceFile
		path: string
		imports: readonly PreparedImport[]
		identifiers: readonly Node[]
	}>
	return {
		closure(roots: readonly string[]): ReadonlySet<string> {
			const selected = new Set<string>(),
				expanded = new Set<string>()
			let frontier: Node[] = []
			const enqueueRoot = (path: string) => {
				if (defaultLibraries.has(path)) {
					selected.add(path)
					return
				}
				frontier.push(getFile(path) ?? fail(`Native declaration graph omitted ${path}`))
			}
			for (const path of shared) enqueueRoot(path)
			for (const path of roots) enqueueRoot(path)
			while (frontier.length > 0) {
				const nextFrontier: Node[] = []
				const prepared: PreparedNode[] = []
				const nodesToQuery: Node[] = []
				const queuedModuleNodes = new Map<string, Node>()
				for (const node of frontier) {
					const identity = key(node)
					if (expanded.has(identity)) continue
					expanded.add(identity)
					const file = node.getSourceFile(),
						path = file.fileName
					selected.add(path)
					const cached = edges.get(identity)
					if (cached) {
						for (const witness of cached.witnesses) selected.add(witness)
						nextFrontier.push(...cached.targets)
						continue
					}
					if (!declarations.has(path))
						fail(`Native declaration graph introduced an unfrozen input: ${path}`)
					const imports: PreparedImport[] = []
					for (const imported of file.imports) {
						if (
							node.kind !== SyntaxKind.SourceFile &&
							(imported.pos < node.pos || imported.end > node.end)
						)
							continue
						const parent = imported.parent
						let bindings: readonly Node[] | undefined
						if (parent.kind === SyntaxKind.ImportDeclaration) {
							const clause = (parent as ImportDeclaration).importClause
							if (clause && clause.namedBindings?.kind !== SyntaxKind.NamespaceImport)
								bindings = [
									...(clause.name ? [clause.name] : []),
									...(clause.namedBindings?.elements.map((binding) => binding.name) ?? []),
								]
						} else if (parent.kind === SyntaxKind.ExportDeclaration) {
							const clause = (parent as ExportDeclaration).exportClause
							if (clause?.kind === SyntaxKind.NamedExports)
								bindings = clause.elements.map((binding) => binding.name)
						}
						const cacheKey = moduleCacheKey(file, imported)
						if (cacheKey === undefined || !moduleResolveCache.has(cacheKey)) {
							if (cacheKey === undefined) {
								nodesToQuery.push(imported)
							} else if (!queuedModuleNodes.has(cacheKey)) {
								queuedModuleNodes.set(cacheKey, imported)
								nodesToQuery.push(imported)
							}
						}
						if (bindings?.length) {
							for (const binding of bindings) nodesToQuery.push(binding)
						}
						imports.push({ imported, cacheKey, bindings })
					}
					const identifiers: Node[] = []
					if (node.kind !== SyntaxKind.SourceFile) {
						// Traverse only this native named declaration. Other declarations sharing its
						// module cannot introduce optional drivers or unrelated public API into the hash.
						const visit = (child: Node): void => {
							if (child.kind === SyntaxKind.Identifier && !isPureDeclarationName(child)) {
								identifiers.push(child)
								nodesToQuery.push(child)
							}
							child.forEachChild(visit)
						}
						visit(node)
					}
					prepared.push({ node, identity, file, path, imports, identifiers })
				}
				if (prepared.length > 0) {
					const symbolByNode = batchGetSymbolsAtLocations(project.checker, nodesToQuery)
					for (const item of prepared) {
						const { node, identity, file, path, imports, identifiers } = item
						const targets: Node[] = [],
							witnesses = new Set<string>()
						const addSymbol = (symbol: NativeSymbol | undefined) => {
							if (!symbol) return
							const resolved = fromSymbol(symbol)
							for (const witness of resolved.witnesses) witnesses.add(witness)
							for (const target of resolved.targets) {
								const targetFile = target.getSourceFile()
								if (
									targetFile.fileName === path &&
									target.pos >= node.pos &&
									target.end <= node.end
								)
									continue
								if (isDefaultLibFile(targetFile)) continue
								if (target.kind !== SyntaxKind.SourceFile && shared.has(targetFile.fileName)) {
									witnesses.add(targetFile.fileName)
									continue
								}
								targets.push(target)
							}
						}
						for (const entry of imports) {
							const queryNode =
								entry.cacheKey !== undefined
									? (queuedModuleNodes.get(entry.cacheKey) ?? entry.imported)
									: entry.imported
							const resolvedModule = resolveModule(
								entry.imported,
								symbolByNode.has(queryNode),
								symbolByNode.get(queryNode),
							)
							for (const witness of resolvedModule.witnesses) witnesses.add(witness)
							if (entry.bindings?.length) {
								for (const binding of entry.bindings) addSymbol(symbolByNode.get(binding))
							} else {
								targets.push(...resolvedModule.targets)
							}
						}
						if (node.kind === SyntaxKind.SourceFile) {
							for (const reference of file.referencedFiles) {
								const targetPath = resolve(dirname(path), reference.fileName)
								if (defaultLibraries.has(targetPath)) {
									witnesses.add(targetPath)
									continue
								}
								const targetFile =
									getFile(targetPath) ?? fail(`Native declaration graph omitted ${targetPath}`)
								if (shared.has(targetPath)) {
									witnesses.add(targetPath)
									continue
								}
								targets.push(targetFile)
							}
						} else {
							for (const identifier of identifiers) addSymbol(symbolByNode.get(identifier))
						}
						const result = { targets, witnesses }
						edges.set(identity, result)
						for (const witness of witnesses) selected.add(witness)
						nextFrontier.push(...targets)
					}
				}
				frontier = nextFrontier
			}
			return selected
		},
	}
}

/** @internal Use this compiler's scanner on actual comments, never strings that resemble directives. */
export function commentDirectiveLines(file: SourceFile): ReadonlySet<number> {
	const lines = new Set<number>()
	for (const comment of parseSync(file.fileName, file.text, { sourceType: 'module' }).comments) {
		const scanner = createScanner(
			false,
			file.languageVariant,
			file.text,
			comment.start,
			comment.end - comment.start,
		)
		while (scanner.scan() !== SyntaxKind.EndOfFile) {}
		for (const directive of scanner.getCommentDirectives() ?? [])
			if (
				directive.type === CommentDirectiveType.Ignore ||
				directive.type === CommentDirectiveType.ExpectError
			)
				lines.add(file.getLineAndCharacterOfPosition(directive.range.end).line)
	}
	return lines
}

/** @internal Determine whether an emitted import node is suppressed by a preceding comment directive. */
export function isImportSuppressed(
	file: SourceFile,
	imported: Node,
	directives: ReadonlySet<number>,
): boolean {
	const starts = file.getLineStarts()
	for (
		let line = file.getLineAndCharacterOfPosition(imported.getStart(file)).line - 1;
		line >= 0;
		line--
	) {
		if (directives.has(line)) return true
		const text = file.text.slice(starts[line], starts[line + 1]).trim()
		if (text.length > 0 && !text.startsWith('//')) return false
	}
	return false
}

/** Schema types can reference local aliases without making unrelated class methods config inputs. */
function schemaTypeDependencies(
	project: Project,
	path: string,
	helper: string,
	defaultLibraries: ReadonlySet<string>,
): { files: ReadonlySet<string>; local: readonly unknown[] } {
	const file =
		project.program.getSourceFile(path) ?? fail(`Missing native schema declaration ${path}`)
	let schema: VariableDeclaration | undefined
	const find = (node: Node): void => {
		if (
			node.kind === SyntaxKind.VariableDeclaration &&
			(node as VariableDeclaration).name.getText(file) === helper
		)
			schema = node as VariableDeclaration
		else node.forEachChild(find)
	}
	find(file)
	const type = schema?.type ?? fail(`Native schema witness omitted its type: ${helper}`)
	const files = new Set<string>(),
		local = new Map<string, unknown>()
	const aliasedCache = new Map<number, NativeSymbol>()
	const pending = [type as Node]
	const seen = new Set<string>()
	while (pending.length > 0) {
		const identifiers: Node[] = []
		const collect = (node: Node): void => {
			if (node.kind === SyntaxKind.Identifier && !isPureDeclarationName(node)) {
				identifiers.push(node)
			}
			node.forEachChild(collect)
		}
		collect(pending.pop()!)
		const symbolByNode = batchGetSymbolsAtLocations(project.checker, identifiers)
		for (const identifier of identifiers) {
			let symbol = symbolByNode.get(identifier)
			if (symbol && symbol.flags & SymbolFlags.Alias) {
				let cached = aliasedCache.get(symbol.id)
				if (!cached) {
					cached = project.checker.getAliasedSymbol(symbol)
					aliasedCache.set(symbol.id, cached)
				}
				symbol = cached
			}
			for (const handle of symbol?.declarations ?? []) {
				if (defaultLibraries.has(handle.path)) {
					files.add(handle.path)
					continue
				}
				const declaration = handle.resolve()
				if (!declaration) continue
				const owner = declaration.getSourceFile()
				if (owner.fileName !== path || declaration.kind === SyntaxKind.SourceFile) {
					files.add(owner.fileName)
					continue
				}
				if (declaration.pos >= type.pos && declaration.end <= type.end) continue
				const key = `${declaration.pos}:${declaration.end}`
				if (seen.has(key)) continue
				seen.add(key)
				if (
					![
						SyntaxKind.TypeAliasDeclaration,
						SyntaxKind.InterfaceDeclaration,
						SyntaxKind.ClassDeclaration,
						SyntaxKind.EnumDeclaration,
						SyntaxKind.VariableDeclaration,
						SyntaxKind.ModuleDeclaration,
					].includes(declaration.kind)
				)
					continue
				const code =
					declaration.kind === SyntaxKind.VariableDeclaration
						? `declare const ${declaration.getText(owner)};`
						: declaration.getText(owner)
				local.set(key, normalizeDeclaration(code, path))
				pending.push(declaration)
			}
		}
	}
	return { files, local: [...local.values()] }
}

function configTree(
	project: Project,
	owners: ReadonlyMap<string, InspectedSemanticOwner>,
	configs: ReadonlyMap<string, ConfigDeclarationFact>,
	helpers: ReadonlyMap<string, string>,
	key: string,
	path: readonly string[],
	identify: (path: string) => string,
	parents = new Set<string>(),
): ConfigShape | undefined {
	if (parents.has(key)) fail(`Recursive Part ownership: ${key}`)
	const owner = owners.get(key) ?? fail(`Missing config owner facts: ${key}`)
	const fact = configs.get(key)
	const sources: ConfigSource[] = []
	let own: { input: string; output: string } | undefined
	if (fact) {
		const file =
			project.program.getSourceFile(owner.moduleId) ??
			fail(`Part/config source absent from TypeScript program: ${owner.moduleId}`)
		const node =
			findExpression(file, fact.schema.start, fact.schema.end) ??
			fail(`Cannot locate ${owner.className} schema expression`)
		const reference = `typeof import(${JSON.stringify(owner.moduleId)}).${helpers.get(key) ?? fail(`Missing schema declaration helper ${key}`)}`
		own = { input: `__ControlInput<${reference}>`, output: `__ControlOutput<${reference}>` }
		let declaration = node
		while (
			declaration.parent &&
			declaration.kind !== SyntaxKind.PropertyDeclaration &&
			declaration.kind !== SyntaxKind.SourceFile
		)
			declaration = declaration.parent
		const documentation = originalDocumentation(declaration)
		sources.push({
			path,
			source: identify(owner.moduleId),
			className: owner.className,
			...(documentation ? { documentation } : {}),
			expression: fact.schemaExpression,
			dependencies: schemaDependencies(project, node, identify),
		})
	}
	const children = owner.parts.flatMap((part) => {
		if (!part.target) fail(`Unresolved Part ${owner.className}.${part.fieldName}`)
		const child = configTree(
			project,
			owners,
			configs,
			helpers,
			`${part.target!.moduleId}#${part.target!.className}`,
			[...path, part.fieldName],
			identify,
			new Set([...parents, key]),
		)
		if (!child) return []
		sources.push(...child.sources)
		return [{ key: part.fieldName, shape: child }]
	})
	if (!own && children.length === 0) return undefined
	const nested = (side: 'input' | 'output') =>
		`{ ${children.map((child) => `${JSON.stringify(child.key)}${side === 'input' ? '?' : ''}: ${child.shape[side]}`).join('; ')} }`
	return {
		input: own
			? children.length > 0
				? `(${own.input}) & ${nested('input')}`
				: own.input
			: nested('input'),
		output: own
			? children.length > 0
				? `(${own.output}) & ${nested('output')}`
				: own.output
			: nested('output'),
		sources,
	}
}

function findExpression(file: SourceFile, start: number, end: number): Node | undefined {
	let found: Node | undefined
	const visit = (node: Node) => {
		if (node.getStart(file) === start && node.getEnd() === end) found = node
		else if (node.pos <= start && node.end >= end) node.forEachChild(visit)
	}
	visit(file)
	return found
}

function schemaDependencies(
	project: Project,
	expression: Node,
	identify: (path: string) => string,
): ConfigSource['dependencies'] {
	const found = new Map<string, { source: string; name: string; declaration: string }>()
	const pending = [expression]
	while (pending.length > 0) {
		const node = pending.shift()!
		const visit = (current: Node) => {
			if (current.kind === SyntaxKind.Identifier) {
				let symbol = project.checker.getSymbolAtLocation(current)
				if (symbol && symbol.flags & SymbolFlags.Alias)
					symbol = project.checker.getAliasedSymbol(symbol)
				for (const handle of symbol?.declarations ?? []) {
					let declaration: Node | undefined = handle.resolve()
					const file = declaration?.getSourceFile()
					const json = file?.scriptKind === ScriptKind.JSON
					if (
						!declaration ||
						file!.isDeclarationFile ||
						(!json &&
							![
								SyntaxKind.VariableDeclaration,
								SyntaxKind.FunctionDeclaration,
								SyntaxKind.ClassDeclaration,
							].includes(declaration.kind))
					)
						continue
					if (declaration.kind === SyntaxKind.VariableDeclaration)
						declaration = declaration.parent.parent
					const source = identify(file!.fileName)
					const name = json ? 'default' : symbol!.name
					const key = `${source}#${name}`
					if (found.has(key)) continue
					if (found.size >= 256)
						fail('Config declaration dependency budget exceeded (256 declarations)')
					found.set(key, {
						source,
						name,
						declaration: json ? file!.text : declaration.getFullText().trim(),
					})
					if (!json) pending.push(declaration)
				}
			}
			current.forEachChild(visit)
		}
		visit(node)
	}
	return [...found.values()]
}

function findConfig(file: string): string | undefined {
	let directory = existsSync(file) && !extname(file) ? resolve(file) : dirname(resolve(file))
	while (true) {
		const config = resolve(directory, 'tsconfig.json')
		if (existsSync(config)) return config
		const parent = dirname(directory)
		if (parent === directory) return undefined
		directory = parent
	}
}

/** Give native inference a local spelling for identities from existing author module edges.
 * Otherwise a larger program can emit an inferred producer result through a downstream
 * re-exporting package that the producer cannot resolve. Only the frozen emit mirror changes;
 * original stars remain intact so native export ambiguity and stripInternal still apply.
 */
function localTypeImports(project: Project, names: readonly string[]): ReadonlyMap<string, string> {
	const imports = new Map<string, string>()
	type CandidateFile = Readonly<{
		path: string
		file: SourceFile
		hasStars: boolean
		references: readonly (ExportDeclaration | ImportDeclaration)[]
	}>
	const candidates: CandidateFile[] = []
	const nodesToQuery: Node[] = []
	for (const path of names) {
		if (!/\.[cm]?tsx?$/.test(path) || /\.d\.[cm]?ts$/.test(path)) continue
		const file = project.program.getSourceFile(path)!
		const stars = file.statements.filter(
			(node): node is ExportDeclaration =>
				node.kind === SyntaxKind.ExportDeclaration &&
				(node as ExportDeclaration).isTypeOnly &&
				!(node as ExportDeclaration).exportClause &&
				(node as ExportDeclaration).moduleSpecifier?.kind === SyntaxKind.StringLiteral,
		)
		const imported = file.statements.filter(
			(node): node is ImportDeclaration =>
				node.kind === SyntaxKind.ImportDeclaration &&
				!!(node as ImportDeclaration).importClause &&
				(!(node as ImportDeclaration).attributes ||
					(node as ImportDeclaration).importClause!.phaseModifier === SyntaxKind.TypeKeyword) &&
				(node as ImportDeclaration).moduleSpecifier.kind === SyntaxKind.StringLiteral,
		)
		const references = [...stars, ...imported]
		if (references.length === 0) continue
		candidates.push({ path, file, hasStars: stars.length > 0, references })
		nodesToQuery.push(file)
		for (const source of references) nodesToQuery.push(source.moduleSpecifier!)
	}
	if (candidates.length === 0) return imports
	const symbolByNode = batchGetSymbolsAtLocations(project.checker, nodesToQuery)
	const aliasedCache = new Map<number, NativeSymbol>()
	const originalSymbol = (symbol: NativeSymbol): NativeSymbol => {
		if (!(symbol.flags & SymbolFlags.Alias)) return symbol
		let cached = aliasedCache.get(symbol.id)
		if (!cached) {
			cached = project.checker.getAliasedSymbol(symbol)
			aliasedCache.set(symbol.id, cached)
		}
		return cached
	}
	const rawExportsCache = new Map<number, readonly NativeSymbol[]>()
	const getExportsOfModuleCached = (moduleSymbol: NativeSymbol): readonly NativeSymbol[] => {
		let cached = rawExportsCache.get(moduleSymbol.id)
		if (!cached) {
			cached = project.checker.getExportsOfModule(moduleSymbol)
			rawExportsCache.set(moduleSymbol.id, cached)
		}
		return cached
	}
	type CandidateExport = Readonly<{ name: string; original: NativeSymbol }>
	const targetExportsCache = new Map<number, readonly CandidateExport[]>()
	const getTargetTypeExports = (target: NativeSymbol): readonly CandidateExport[] => {
		let cached = targetExportsCache.get(target.id)
		if (!cached) {
			const resolved: CandidateExport[] = []
			for (const symbol of [...getExportsOfModuleCached(target)].sort((a, b) =>
				a.name.localeCompare(b.name),
			)) {
				if (symbol.name === 'default' || symbol.name === 'export=') continue
				const original = originalSymbol(symbol)
				if (
					project.checker.isUnknownSymbol(original) ||
					!(original.flags & (SymbolFlags.Type | SymbolFlags.Namespace))
				)
					continue
				resolved.push({ name: symbol.name, original })
			}
			targetExportsCache.set(target.id, resolved)
			cached = resolved
		}
		return cached
	}
	for (const { path, file, hasStars, references } of candidates) {
		const module = symbolByNode.get(file)
		if (!module) continue // Native emit reports malformed author modules.
		let exported: Map<string, NativeSymbol> | undefined
		if (hasStars) {
			exported = new Map(
				getExportsOfModuleCached(module).map((symbol) => [symbol.name, originalSymbol(symbol)]),
			)
		}
		let identifiers: Set<string> | undefined
		if (file.text.includes('__pluxelControlType_')) {
			identifiers = new Set<string>()
			const visit = (node: Node) => {
				if (node.kind === SyntaxKind.Identifier) identifiers!.add((node as Identifier).text)
				node.forEachChild(visit)
			}
			visit(file)
		}
		let next = 0
		const seen = new Set<number>(),
			lines: string[] = []
		for (const source of references) {
			const target = symbolByNode.get(source.moduleSpecifier!)
			if (!target) continue
			const bindings: string[] = []
			for (const { name, original } of getTargetTypeExports(target)) {
				if (
					seen.has(original.id) ||
					(source.kind === SyntaxKind.ExportDeclaration && exported!.get(name)?.id !== original.id)
				)
					continue
				let alias: string
				do {
					alias = `__pluxelControlType_${next++}`
				} while (identifiers?.has(alias))
				identifiers?.add(alias)
				seen.add(original.id)
				bindings.push(`${JSON.stringify(name)} as ${alias}`)
			}
			if (bindings.length > 0)
				lines.push(
					`import type { ${bindings.join(', ')} } from ${source.moduleSpecifier!.getText(file)}${source.attributes ? ` ${source.attributes.getText(file)}` : ''};`,
				)
		}
		if (lines.length > 0) imports.set(path, `\n${lines.join('\n')}\n`)
	}
	return imports
}

async function emitDeclarations(options: {
	temporary: string
	root: string
	projectConfig?: string
	config: string
	names: readonly string[]
	defaultLibraries: ReadonlySet<string>
	jsonFiles: ReadonlySet<string>
	captured: ReadonlyMap<string, string>
	originals: ReadonlyMap<string, string>
	localTypeImports: ReadonlyMap<string, string>
	realpaths: ReadonlyMap<string, string>
	typeRoots?: readonly string[]
	customConditions?: readonly string[]
	signal?: AbortSignal
}): Promise<Map<string, string>> {
	const mirror = resolve(options.temporary, 'fs'),
		output = resolve(options.temporary, 'declarations')
	const mirrorPath = (path: string) => resolve(mirror, posix(resolve(path)).replace(/^\/+/, ''))
	const createdDirs = new Map<string, Promise<unknown>>()
	const ensureDir = (dir: string) => {
		let pending = createdDirs.get(dir)
		if (!pending) {
			pending = mkdir(dir, { recursive: true })
			createdDirs.set(dir, pending)
		}
		return pending
	}
	const skippedDefaultLibs = new Set<string>()
	const mirrorEntries: [string, string][] = []
	for (const [path, content] of options.captured.entries()) {
		if (
			options.defaultLibraries.has(path) &&
			options.originals.get(path) === content &&
			!options.localTypeImports.has(path) &&
			!path.includes(`${NODE_MODULES_SEGMENT}@typescript${sep}lib-`)
		) {
			skippedDefaultLibs.add(path)
			continue
		}
		mirrorEntries.push([path, content])
	}
	for (let index = 0; index < mirrorEntries.length; index += FILE_IO_BATCH_SIZE) {
		await Promise.all(
			mirrorEntries.slice(index, index + FILE_IO_BATCH_SIZE).map(async ([path, content]) => {
				const target = mirrorPath(path)
				await ensureDir(dirname(target))
				const actual = options.realpaths.get(path) ?? path
				const unchangedInstalledReadOnly =
					options.originals.get(path) === content &&
					!options.localTypeImports.has(path) &&
					path.includes(NODE_MODULES_SEGMENT) &&
					actual.includes(NODE_MODULES_SEGMENT) &&
					(/(?:\.d\.[cm]?ts|\.json)$/.test(path) || options.jsonFiles.has(path))
				if (unchangedInstalledReadOnly) {
					try {
						await link(actual, target)
						return
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
						// Never symlink outside `mirror`: escaping the mirror root creates duplicate
						// module identities for libraries with `private`/`protected` class brands.
					}
				}
				await writeFile(target, content + (options.localTypeImports.get(path) ?? ''))
			}),
		)
	}
	for (const [path, actual] of options.realpaths) {
		if (
			path === actual ||
			skippedDefaultLibs.has(path) ||
			skippedDefaultLibs.has(actual) ||
			existsSync(mirrorPath(path))
		)
			continue
		const target = mirrorPath(path)
		await ensureDir(dirname(target))
		await symlink(mirrorPath(actual), target).catch((error) => {
			if (error.code !== 'EEXIST') throw error
		})
	}
	// Default type-reference roots follow the config directory. Preserve the analyzed
	// project's location inside the frozen filesystem instead of resolving from tmpdir.
	const config = mirrorPath(options.config)
	await writeFile(
		config,
		JSON.stringify({
			...(options.projectConfig ? { extends: mirrorPath(options.projectConfig) } : {}),
			files: options.names.filter((name) => !options.defaultLibraries.has(name)).map(mirrorPath),
			include: [],
			compilerOptions: {
				...(options.projectConfig ? {} : { target: 'ES2023', lib: [...DEFAULT_NO_PROJECT_LIB] }),
				module: 'ESNext',
				moduleResolution: 'bundler',
				experimentalDecorators: true,
				customConditions: options.customConditions,
				types: [],
				typeRoots: options.typeRoots?.map(mirrorPath),
				noEmit: false,
				declaration: true,
				removeComments: false,
				emitDeclarationOnly: true,
				declarationMap: false,
				sourceMap: false,
				noEmitOnError: true,
				incremental: false,
				composite: false,
				rootDir: mirror,
				outDir: output,
				skipLibCheck: true,
				allowImportingTsExtensions: true,
			},
		}),
	)
	try {
		await emitNativeDeclarations(config, { cwd: options.root, signal: options.signal })
	} catch (error) {
		fail(
			`Native declaration emit failed (${options.names.length} files; ${options.names.filter((file) => file.includes('@types/node')).length} Node declarations; ${options.names.filter((file) => file.includes('esnext.disposable')).length} disposable libraries):\n${String(error.stdout || error.stderr || error.message).slice(0, 6000)}`,
		)
	}
	const files = new Map<string, string>()
	const emittedTargets: { source: string; target: string }[] = []
	for (const source of options.names) {
		if (options.jsonFiles.has(source) || /\.d\.(?:ts|mts|cts)$/.test(source)) {
			files.set(source, options.captured.get(source) ?? readFileSync(source, 'utf8'))
			continue
		}
		if (!/\.[cm]?tsx?$/.test(source)) continue
		const declaration = source.replace(/\.([cm]?)tsx?$/, '.d.$1ts')
		const target = resolve(output, posix(declaration).replace(/^\/+/, ''))
		if (!existsSync(target)) fail(`Native emitter omitted ${source}`)
		emittedTargets.push({ source, target })
	}
	for (let index = 0; index < emittedTargets.length; index += FILE_IO_BATCH_SIZE) {
		const batch = emittedTargets.slice(index, index + FILE_IO_BATCH_SIZE)
		const texts = await Promise.all(batch.map(({ target }) => readFile(target, 'utf8')))
		for (let i = 0; i < batch.length; i++) {
			files.set(batch[i]!.source, texts[i]!)
		}
	}
	return files
}

function basenameDeclaration(path: string): string {
	return path.slice(path.lastIndexOf(sep) + 1).replace(/(?:\.d)?\.([cm]?)tsx?$/, '.d.$1ts')
}

/** Read syntax nodes rather than matching examples, strings or comments that mention import. */
function declarationReferences(
	code: string,
	filename: string,
): { specifier: string; start: number; end: number; kind: 'module' | 'path' }[] {
	const parsed = parseSync(filename, code, { sourceType: 'module' })
	if (parsed.errors.length > 0)
		fail(`Cannot read declaration references in ${filename}: ${parsed.errors[0]!.message}`)
	const references: { specifier: string; start: number; end: number; kind: 'module' | 'path' }[] =
		[]
	function addModule(source: OxcNode | null) {
		if (source?.type === 'Literal' && typeof source.value === 'string') {
			references.push({
				specifier: source.value,
				start: source.start,
				end: source.end,
				kind: 'module',
			})
		}
	}
	new Visitor({
		ImportDeclaration: ({ source }) => addModule(source),
		ExportNamedDeclaration: ({ source }) => addModule(source),
		ExportAllDeclaration: ({ source }) => addModule(source),
		TSImportType: ({ source }) => addModule(source),
		TSExternalModuleReference: ({ expression }) => addModule(expression),
		TSModuleDeclaration: ({ id }) => addModule(id),
	}).visit(parsed.program)
	for (const match of code.matchAll(
		/^[\t ]*\/\/\/[\t ]*<reference\b[^>\r\n]*\bpath\s*=\s*(["'])([^"'\r\n]+)\1[^>]*>/dgm,
	)) {
		const [start, end] = match.indices![2]!
		const specifier = match[2]!
		references.push({
			specifier: specifier.startsWith('.') || isAbsolute(specifier) ? specifier : `./${specifier}`,
			start: start - 1,
			end: end + 1,
			kind: 'path',
		})
	}
	return references
}

const escapeComment = (text: string): string =>
	text.replaceAll('*/', '* /').replaceAll('\n', '\n * ')
function readonlyLiteral(value: unknown): string {
	if (Array.isArray(value)) return `readonly [${value.map(readonlyLiteral).join(', ')}]`
	if (value && typeof value === 'object')
		return `{ ${Object.entries(value)
			.map(([key, item]) => `readonly ${JSON.stringify(key)}: ${readonlyLiteral(item)}`)
			.join('; ')} }`
	return JSON.stringify(value)
}
function normalizeDeclaration(code: string, filename: string): unknown {
	const parsed = parseSync(filename, code, { sourceType: 'module' })
	if (parsed.errors.length > 0)
		fail(`Cannot normalize declaration ${filename}: ${parsed.errors[0]!.message}`)
	return normalizeAst(parsed.program)
}
function normalizeAst(value: unknown): unknown {
	if (typeof value === 'bigint') return { bigint: value.toString() }
	if (Array.isArray(value)) return value.map(normalizeAst)
	if (!value || typeof value !== 'object') return value
	const output: Record<string, unknown> = {}
	for (const key of Object.keys(value).sort())
		if (
			![
				'start',
				'end',
				'loc',
				'range',
				'comments',
				'leadingComments',
				'trailingComments',
				'innerComments',
				'raw',
				'tokens',
			].includes(key)
		)
			output[key] = normalizeAst((value as Record<string, unknown>)[key])
	return output
}
function normalizeType(code: string): unknown {
	return normalizeDeclaration(`type Contract = ${code}`, 'contract.d.ts')
}
function normalizeExpression(code: string): unknown {
	return normalizeDeclaration(`const schema = ${code}`, 'schema.ts')
}
function normalizeSource(code: string, source: string): unknown {
	if (source.endsWith('.json')) return { json: code }
	return normalizeDeclaration(code, 'source.ts')
}
function normalizeSchemaDeclaration(code: string, helper: string): unknown {
	const program = parseSync('schema.d.ts', code, { sourceType: 'module' }).program
	for (const statement of program.body) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
		if (declaration?.type !== 'VariableDeclaration') continue
		for (const item of declaration.declarations)
			if (item.id.type === 'Identifier' && item.id.name === helper)
				return normalizeAst(item.id.typeAnnotation)
	}
	return fail(`Native schema declaration missing: ${helper}`)
}
