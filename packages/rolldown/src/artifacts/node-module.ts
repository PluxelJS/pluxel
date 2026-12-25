import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'pathe'
import type { Plugin } from 'vite'
import PreprocessorDirectives from 'unplugin-preprocessor-directives/rollup'
import {
	ensureParaglideForImport,
	isParaglideGeneratedFile,
	type CompiledPluxelParaglideProject,
} from '../i18n/compiler.ts'
import { readModuleImports } from '../compiler/imports.ts'
import { createOxcFileResolver } from '../resolver/oxc.ts'
import {
	builtins,
	hasNativeMetadata,
	readPackageName,
	sourceExtensionAliases,
} from './node-module-imports.ts'

export type BuildNodeModuleOptions = Readonly<{
	root: string
	entryPath: string
	outFile: string
	/** Minifies the generated single-file ESM artifact. @defaultValue false */
	minify?: boolean
	/** @internal Standalone deployment root owning traced native dependencies. */
	nativeDependencyRoot?: string
	/** @internal Use the analysis already obtained for this build's cache and watch inputs. */
	analysis?: NodeModuleSourceAnalysis
}>

export type ValidateNodeModuleArtifactOptions = Readonly<{
	/** Fallback owner root when `entryPath` is outside a package. Defaults to the entry directory. */
	root?: string
	/** Re-analyzes source ownership so cached artifacts accept the same native residuals as builds. */
	entryPath?: string
}>

export type NodeModuleNativeResidual = Readonly<{
	name: string
	entryPath: string
}>

type NativeImportBridge = Readonly<{
	specifier: string
	packageChain: readonly string[]
	namedExports: readonly string[]
}>

export type NodeModuleSourceAnalysis = Readonly<{
	entryPath: string
	sourceFiles: readonly string[]
	sourceContents: ReadonlyMap<string, string>
	resolutions: ReadonlyMap<string, string>
	i18nProjects: readonly CompiledPluxelParaglideProject[]
	entryPackageName?: string
	entryPackageRoot: string
	residuals: readonly NodeModuleNativeResidual[]
	nativeImports: ReadonlyMap<string, NativeImportBridge>
}>

const forbiddenRuntimeImport = /^@pluxel\/(?:core|runtime|services|host)(?:\/|$)/
const forbiddenDeclaration =
	/\b(?:defineNodeModule|defineWorkerTask|workbench\s*\.\s*(?:attachment|define|entry|route|stateView|tab|view)|Plugin)\s*\(/
const sourceExtensions = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.cts', '.cjs']
const nodeJsx = { development: false }
const nodeArtifactMainFields = ['module', 'jsnext:main', 'jsnext', 'main']
const nodeArtifactConditions = [
	'@pluxel/hmr',
	'development',
	'@pluxel/source',
	'node',
	'module',
	'default',
]

// Match Vite's request kind and keep filesystem lookups local to this source graph.
function nodeSourceResolver(kind: 'import' | 'require') {
	return createOxcFileResolver({
		conditionNames: [...nodeArtifactConditions, kind],
		extensions: sourceExtensions,
		extensionAlias: sourceExtensionAliases,
		mainFields: nodeArtifactMainFields,
	})
}

/** Build a self-contained, single-file Node ESM artifact. */
export async function buildNodeModule(options: BuildNodeModuleOptions): Promise<void> {
	const root = resolve(options.root)
	const outFile = resolve(options.outFile)
	const analysis = options.analysis ?? (await analyzeNodeModuleSourceGraph(options.entryPath, root))
	if (options.analysis && analysis.entryPath !== resolve(await realpath(options.entryPath))) {
		throw new Error(
			`[node-module] source analysis belongs to ${analysis.entryPath}, expected ${options.entryPath}`,
		)
	}
	await mkdir(dirname(outFile), { recursive: true })
	const vite = await loadVite()
	const fileName = basename(outFile)
	const stagingDir = `${outFile}.staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
	const stagedFile = join(stagingDir, fileName)
	try {
		await vite.build({
			configFile: false,
			root,
			publicDir: false,
			envDir: false,
			clearScreen: false,
			logLevel: 'silent',
			oxc: { jsx: nodeJsx },
			plugins: [
				nodeSourcePlugin(analysis, outFile, options.nativeDependencyRoot),
				PreprocessorDirectives(),
			],
			resolve: {
				conditions: nodeArtifactConditions,
				extensions: sourceExtensions,
				mainFields: nodeArtifactMainFields,
			},
			ssr: {
				noExternal: true,
				resolve: { conditions: nodeArtifactConditions },
			},
			build: {
				ssr: true,
				target: 'node26',
				outDir: stagingDir,
				emptyOutDir: true,
				minify: options.minify ?? false,
				sourcemap: false,
				rolldownOptions: {
					input: analysis.entryPath,
					// Portable artifacts must not retain source-machine paths in module debug comments.
					experimental: { attachDebugInfo: 'none' },
					external: (id: string) => builtins.has(id),
					output: {
						format: 'es',
						codeSplitting: false,
						entryFileNames: fileName,
						chunkFileNames: fileName,
						assetFileNames: '[name][extname]',
					},
				},
			},
		})
		const outputs = await collectOutputFiles(stagingDir)
		if (outputs.length !== 1 || outputs[0] !== fileName) {
			throw new Error(
				`[node-module] build must emit exactly one ESM file; received: ${outputs.join(', ') || '(none)'}`,
			)
		}
		await validateNodeModuleOutput(stagedFile)
		await rename(stagedFile, outFile)
	} finally {
		await rm(stagingDir, { recursive: true, force: true })
	}
}

export async function validateNodeModuleArtifact(
	file: string,
	options: ValidateNodeModuleArtifactOptions = {},
): Promise<void> {
	if (options.entryPath) {
		await analyzeNodeModuleSourceGraph(
			resolve(options.entryPath),
			resolve(options.root ?? dirname(options.entryPath)),
		)
	}
	await validateNodeModuleOutput(resolve(file))
}

/** Resolve the package whose direct dependency contract owns a Node artifact entry. */
export function resolveNodeModuleDependencyRoot(entryPath: string, fallbackRoot: string): string {
	let current = dirname(resolve(entryPath))
	while (true) {
		if (existsSync(resolve(current, 'package.json'))) return current
		const parent = dirname(current)
		if (parent === current) return resolve(fallbackRoot)
		current = parent
	}
}

/** Resolve controlled native imports for static deployment tracing. */
export async function resolveNodeModuleNativeResiduals(
	entryPath: string,
	fallbackRoot: string,
): Promise<NodeModuleNativeResidual[]> {
	const analysis = await analyzeNodeModuleSourceGraph(resolve(entryPath), resolve(fallbackRoot))
	return [...analysis.residuals]
}

async function collectOutputFiles(root: string): Promise<string[]> {
	const files: string[] = []
	const queue = [root]
	while (queue.length > 0) {
		const dir = queue.shift()!
		for (const entry of await readdir(dir, { withFileTypes: true }).catch((): never[] => [])) {
			const path = join(dir, entry.name)
			if (entry.isDirectory()) queue.push(path)
			else if (entry.isFile()) files.push(relative(root, path))
		}
	}
	return files.sort()
}

/** Resolve the runtime imports once for native ownership, cache inputs and development watches. */
export async function analyzeNodeModuleSourceGraph(
	entryPath: string,
	fallbackRoot: string,
): Promise<NodeModuleSourceAnalysis> {
	type GraphEntry = Readonly<{ file: string; packageChain: readonly string[] }>
	// Match Vite and OXC, which both follow symlinks for dependencies.
	entryPath = resolve(await realpath(entryPath))
	const entryPackageRoot = resolveNodeModuleDependencyRoot(entryPath, fallbackRoot)
	const queue: GraphEntry[] = [{ file: entryPath, packageChain: Object.freeze([]) }]
	const resolveImport = nodeSourceResolver('import')
	const resolveRequire = nodeSourceResolver('require')
	const sourceContents = new Map<string, string>()
	const resolutions = new Map<string, string>()
	const nativeResiduals = new Map<string, string>()
	const nativeImports = new Map<string, NativeImportBridge>()
	const manifestCache = new Map<string, PackageDependencyContract>()
	const nativeMetadata = new Map<string, Promise<boolean>>()
	const cache = new Map<string, Promise<CompiledPluxelParaglideProject | undefined>>()
	const i18nProjects = new Map<string, CompiledPluxelParaglideProject>()
	while (queue.length > 0) {
		const current = queue.shift()!
		const file = resolve(current.file)
		if (sourceContents.has(file) || isParaglideGeneratedFile(file)) continue
		const ownerRoot = resolveNodeModuleDependencyRoot(file, fallbackRoot)
		if (isStyle(file)) {
			throw new Error(`[node-module] CSS and browser style assets are not supported: ${file}`)
		}
		const source = await readFile(file, 'utf8')
		sourceContents.set(file, source)
		if (extname(file) === '.json') continue
		const module = readModuleImports(source, file, { commonjs: true })
		if (!module) throw new Error(`[node-module] failed to parse ${file}`)
		if (forbiddenDeclaration.test(source)) {
			throw new Error(`[node-module] nested Pluxel declarations are not allowed: ${file}`)
		}
		// JSX lowering can import both the configured runtime and its createElement fallback.
		// Keep the authored source for hashing, validation and preprocessing.
		if (/\.[jt]sx$/.test(file)) {
			const { transformWithOxc } = await loadVite()
			const { code } = await transformWithOxc(source, file, { jsx: nodeJsx, sourcemap: false })
			const lowered = readModuleImports(code, file)
			if (!lowered) throw new Error(`[node-module] failed to parse lowered JSX in ${file}`)
			const explicit = new Set(
				module.imports
					.filter((item) => !item.typeOnly && !item.require)
					.map((item) => item.specifier),
			)
			for (const item of lowered.imports) {
				if (item.kind === 'static' && !explicit.has(item.specifier)) module.imports.push(item)
			}
		}
		for (const item of module.imports) {
			if (item.typeOnly) continue
			if (forbiddenRuntimeImport.test(item.specifier)) {
				throw new Error(`[node-module] value import of ${item.specifier} is forbidden in ${file}`)
			}
			if (isStyle(item.specifier)) {
				throw new Error(
					`[node-module] CSS and browser style assets are not supported: ${item.specifier}`,
				)
			}
			if (/^(?:node:|data:|https?:)/.test(item.specifier) || builtins.has(item.specifier)) continue
			const packageName = readPackageName(item.specifier)
			const project = await ensureParaglideForImport(item.specifier, file, { cache })
			if (project) i18nProjects.set(project.packageRoot, project)
			const resolveSource = item.require ? resolveRequire : resolveImport
			const hit = resolveSource(file, item.specifier)
			if (hit && isParaglideGeneratedFile(hit.path)) continue
			const key = nodeImportKey(file, item.specifier, item.require)
			const manifest = hit?.packageJsonPath
			let nativePackage = manifest ? nativeMetadata.get(manifest) : undefined
			if (manifest && !nativePackage) {
				nativePackage = readFile(manifest, 'utf8')
					.then((contents) => hasNativeMetadata(JSON.parse(contents)))
					.catch(() => false)
				nativeMetadata.set(manifest, nativePackage)
			}
			const native = Boolean(hit && (extname(hit.path) === '.node' || (await nativePackage)))
			if (native) {
				if (item.require) {
					throw new Error(
						`[node-module] native dependency ${item.specifier} requires a static ESM import in ${file}`,
					)
				}
				if (!packageName || !hit?.path) {
					throw new Error(
						`[node-module] native file imports must cross a declared package boundary: ${item.specifier}`,
					)
				}
				const owner = await readPackageDependencyContract(ownerRoot, manifestCache)
				if (!owner.dependencies.has(packageName)) {
					throw new Error(
						`[node-module] native dependency ${packageName} must be declared directly in ${owner.name ?? ownerRoot} dependencies`,
					)
				}
				// The owner declares a package, but the bridge must require the exact subpath.
				// Trace that exact entry; an import condition may select a different file.
				let requiredEntry: string
				try {
					requiredEntry = createRequire(resolve(ownerRoot, 'package.json')).resolve(item.specifier)
				} catch (cause) {
					throw new Error(
						`[node-module] native dependency ${item.specifier} cannot be required from ${ownerRoot}`,
						{ cause },
					)
				}
				const existing = nativeResiduals.get(packageName)
				if (existing && existing !== requiredEntry) {
					throw new Error(
						`[node-module] native dependency ${packageName} resolves to multiple package entries`,
					)
				}
				nativeResiduals.set(packageName, requiredEntry)
				if (item.kind === 'dynamic') {
					throw new Error(
						`[node-module] dynamic imports of native dependency ${packageName} are not supported; use a static import`,
					)
				}
				// All importers with the same native owner share a single module namespace.
				if (!resolutions.has(key)) {
					const bridgeId = `\0pluxel-native-bridge:${JSON.stringify([item.specifier, current.packageChain])}`
					const namedExports = readNativeNamedExports(
						module.parsed.program.body,
						item.specifier,
						file,
						nativeImports.get(bridgeId)?.namedExports,
					)
					nativeImports.set(
						bridgeId,
						Object.freeze({
							specifier: item.specifier,
							packageChain: current.packageChain,
							namedExports,
						}),
					)
					resolutions.set(key, bridgeId)
				}
				continue
			}
			if (hit?.path) {
				resolutions.set(key, hit.path)
				if (sourceContents.has(hit.path)) continue
				const dependencyRoot = hit.packageJsonPath
					? dirname(hit.packageJsonPath)
					: resolveNodeModuleDependencyRoot(hit.path, fallbackRoot)
				if (dependencyRoot !== ownerRoot && !packageName) {
					throw new Error(
						`[node-module] package boundaries must be crossed through a declared package import: ${item.specifier}`,
					)
				}
				queue.push({
					file: hit.path,
					packageChain:
						dependencyRoot === ownerRoot || !packageName
							? current.packageChain
							: Object.freeze([...current.packageChain, packageName]),
				})
			}
		}
	}
	const entryPackage = await readPackageDependencyContract(entryPackageRoot, manifestCache)
	const residuals = [...nativeResiduals]
		.map(([name, resolvedEntry]) => Object.freeze({ name, entryPath: resolvedEntry }))
		.toSorted((left, right) => left.name.localeCompare(right.name))
	return Object.freeze({
		entryPath,
		sourceFiles: Object.freeze([...sourceContents.keys()].sort()),
		sourceContents,
		resolutions,
		i18nProjects: Object.freeze(
			[...i18nProjects.keys()].sort().map((root) => i18nProjects.get(root)!),
		),
		...(entryPackage.name ? { entryPackageName: entryPackage.name } : {}),
		entryPackageRoot,
		residuals: Object.freeze(residuals),
		nativeImports,
	})
}

/** Append graph inputs to the caller's artifact identity and build signature. */
export function hashNodeModuleSources(
	hash: ReturnType<typeof createHash>,
	analysis: NodeModuleSourceAnalysis,
): void {
	for (const file of analysis.sourceFiles) {
		const digest = createHash('sha256').update(analysis.sourceContents.get(file)!).digest('hex')
		hash.update(JSON.stringify([file, digest]))
	}
	// The same files can be wired differently by package exports or TS path mappings.
	for (const resolution of analysis.resolutions) hash.update(JSON.stringify(resolution))
	for (const { packageRoot, fingerprint } of analysis.i18nProjects) {
		hash.update(JSON.stringify([packageRoot, fingerprint]))
	}
	if (analysis.residuals.length > 0) {
		hash.update(
			JSON.stringify([
				analysis.entryPackageName,
				analysis.entryPackageRoot,
				analysis.residuals,
				[...analysis.nativeImports.values()],
			]),
		)
	}
}

function nodeSourcePlugin(
	analysis: NodeModuleSourceAnalysis,
	outFile: string,
	nativeDependencyRoot?: string,
): Plugin {
	const entryManifest = resolve(nativeDependencyRoot ?? analysis.entryPackageRoot, 'package.json')
	const fallbackUrl = relativeModuleUrl(outFile, entryManifest)
	return {
		name: 'pluxel:node-module-source',
		enforce: 'pre',
		resolveId(source, importer, { kind }) {
			if (!importer) return null
			const key = nodeImportKey(normalizeModuleId(importer), source, kind === 'require-call')
			return analysis.resolutions.get(key) ?? null
		},
		load(id) {
			const bridge = analysis.nativeImports.get(id)
			// Compile the authored bytes inspected and hashed for this immutable artifact.
			if (!bridge) {
				const source = analysis.sourceContents.get(id)
				if (source !== undefined) return source
				if (isAbsolute(id) && !isParaglideGeneratedFile(id)) {
					throw new Error(`[node-module] file outside source analysis: ${id}`)
				}
				return null
			}
			// findPackageJSON can return a symlink in the consumer. Each dependency must
			// resolve from its declaring package, including intermediate pnpm store entries.
			const entryLookup =
				!nativeDependencyRoot && analysis.entryPackageName
					? `__existsSync(__fallback) ? __realpathSync(__fallback) : (() => { try { return __findPackage(${JSON.stringify(analysis.entryPackageName)}, import.meta.url) } catch { return __fallback } })()`
					: '__fallback'
			const chain = (nativeDependencyRoot ? [] : bridge.packageChain)
				.map((name) => `__owner = __findPackage(${JSON.stringify(name)}, __owner);`)
				.join('\n')
			const names = bridge.namedExports
			const namedExports = names
				.map((name, index) => `const __nativeExport${index} = __native[${JSON.stringify(name)}];`)
				.join('\n')
			const exportList = names.map((name, index) => `__nativeExport${index} as ${name}`).join(', ')
			return {
				code: [
					`import { existsSync as __existsSync, realpathSync as __realpathSync } from 'node:fs';`,
					`import { createRequire as __createRequire, findPackageJSON as __findPackageJSON } from 'node:module';`,
					`const __fallback = new URL(${JSON.stringify(fallbackUrl)}, import.meta.url);`,
					`const __findPackage = (name, base) => { const manifest = __findPackageJSON(name, base); if (!manifest) throw new Error(\`Cannot resolve native owner package \${name}\`); return __realpathSync(manifest); };`,
					`let __owner = ${entryLookup};`,
					chain,
					`const __native = __createRequire(__owner)(${JSON.stringify(bridge.specifier)});`,
					namedExports,
					`export default __native;`,
					exportList ? `export { ${exportList} };` : '',
				]
					.filter(Boolean)
					.join('\n'),
			}
		},
	}
}

function nodeImportKey(importer: string, specifier: string, require = false): string {
	return `${importer}\0${require ? 'require' : 'import'}\0${specifier}`
}

function readNativeNamedExports(
	body: readonly unknown[],
	specifier: string,
	file: string,
	previous?: readonly string[],
): readonly string[] {
	const names = new Set(previous)
	for (const value of body) {
		if (!value || typeof value !== 'object') continue
		const statement = value as {
			type?: unknown
			source?: { value?: unknown }
			importKind?: unknown
			exportKind?: unknown
			specifiers?: Array<{
				type?: unknown
				importKind?: unknown
				exportKind?: unknown
				imported?: unknown
				local?: unknown
			}>
		}
		if (statement.source?.value !== specifier) continue
		if (statement.type === 'ExportAllDeclaration') {
			throw new Error(
				`[node-module] export * from native dependency ${specifier} is not supported in ${file}`,
			)
		}
		if (statement.type !== 'ImportDeclaration' && statement.type !== 'ExportNamedDeclaration') {
			continue
		}
		if (statement.importKind === 'type' || statement.exportKind === 'type') continue
		for (const item of statement.specifiers ?? []) {
			if (item.importKind === 'type' || item.exportKind === 'type') continue
			if (item.type === 'ImportNamespaceSpecifier') {
				throw new Error(
					`[node-module] namespace imports of native dependency ${specifier} are not supported in ${file}; use named imports`,
				)
			}
			if (item.type === 'ImportDefaultSpecifier') continue
			const name = readModuleExportName(
				item.type === 'ImportSpecifier' ? item.imported : item.local,
			)
			if (!name || name === 'default') continue
			if (!/^[A-Za-z_$][\w$]*$/u.test(name)) {
				throw new Error(
					`[node-module] native dependency export ${JSON.stringify(name)} is not a supported identifier`,
				)
			}
			names.add(name)
		}
	}
	return Object.freeze([...names].sort())
}

function readModuleExportName(value: unknown): string | undefined {
	if (!value || typeof value !== 'object') return undefined
	const node = value as { name?: unknown; value?: unknown }
	return typeof node.name === 'string'
		? node.name
		: typeof node.value === 'string'
			? node.value
			: undefined
}

function normalizeModuleId(id: string): string {
	const query = id.indexOf('?')
	return query < 0 ? id : id.slice(0, query)
}

function relativeModuleUrl(fromFile: string, toFile: string): string {
	const path = relative(dirname(fromFile), toFile)
	const encoded = path
		.split('/')
		.map((segment) => (segment === '.' || segment === '..' ? segment : encodeURIComponent(segment)))
		.join('/')
	return encoded.startsWith('.') ? encoded : `./${encoded}`
}

type PackageDependencyContract = Readonly<{
	name?: string
	dependencies: ReadonlySet<string>
}>

async function readPackageDependencyContract(
	root: string,
	cache: Map<string, PackageDependencyContract>,
): Promise<PackageDependencyContract> {
	const existing = cache.get(root)
	if (existing) return existing
	let manifest: {
		name?: unknown
		dependencies?: Record<string, unknown>
		optionalDependencies?: Record<string, unknown>
	} = {}
	try {
		manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as typeof manifest
	} catch {
		// The missing/invalid owner manifest is reported as an undeclared native dependency below.
	}
	const contract = Object.freeze({
		...(typeof manifest.name === 'string' ? { name: manifest.name } : {}),
		dependencies: new Set([
			...Object.keys(manifest.dependencies ?? {}),
			...Object.keys(manifest.optionalDependencies ?? {}),
		]),
	})
	cache.set(root, contract)
	return contract
}

async function validateNodeModuleOutput(outFile: string): Promise<void> {
	const output = await readFile(outFile, 'utf8')
	const module = readModuleImports(output, outFile)
	if (!module) throw new Error(`[node-module] generated artifact is not valid ESM: ${outFile}`)
	for (const { specifier } of module.imports) {
		if (builtins.has(specifier)) continue
		throw new Error(
			`[node-module] generated artifact is not self-contained; unresolved import: ${specifier}`,
		)
	}
}

function isStyle(path: string): boolean {
	return ['.css', '.scss', '.sass', '.less', '.styl', '.stylus'].includes(extname(path))
}

async function loadVite(): Promise<typeof import('vite')> {
	try {
		return await import('vite')
	} catch (error) {
		throw new Error(
			'[node-module] building a declared Node module requires Vite. Install it as a development dependency.',
			{ cause: error },
		)
	}
}
