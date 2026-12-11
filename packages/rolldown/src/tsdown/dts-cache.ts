import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fdir } from 'fdir'
import { parse as parseJsonc } from 'jsonc-parser'
import picomatch from 'picomatch'
import type { Plugin } from 'rolldown'
import type { ResolvedConfig, UserConfig } from 'vite-plus/pack'
import { createJsonArtifactStore, isArtifactCacheDisabled } from '../cache/artifact-store'

const DTS_CACHE_VERSION = 2
const CONTROL_DIR_PREFIX = 'control/'
const DTS_FILE_RE = /\.d\.[cm]?ts(?:\.map)?$/
const TS_SOURCE_EXT_RE = /\.(?:[cm]?tsx?|[cm]?jsx?|json)$/i
const NODE_MODULES_SEGMENT = `${sep}node_modules${sep}`

const requireFromHere = createRequire(import.meta.url)

interface CachedDtsPayload {
	extraInputs: Record<string, string>
	files: Record<string, string>
}

interface ParsedTsconfigLayer {
	path: string
	digest: string
	hasReferences: boolean
	compilerOptions?: Record<string, unknown>
	include?: string[]
	exclude?: string[]
	files?: string[]
}

interface EffectiveTsconfig {
	configPath: string
	configDir: string
	configFiles: Array<{ path: string; digest: string }>
	hasReferences: boolean
	compilerOptions: Record<string, unknown>
	include?: { baseDir: string; patterns: string[] }
	exclude?: { baseDir: string; patterns: string[] }
	files?: { baseDir: string; entries: string[] }
}

export interface DtsCacheController {
	readonly hit: boolean
	readonly key: string
	readonly plugin: Plugin
	commit(): Promise<void>
}

export interface RawDtsConfigSnapshot {
	dts?: UserConfig['dts']
	deps?: UserConfig['deps']
	alias?: UserConfig['alias']
}

export interface PrepareDtsCacheOptions {
	root: string
	packageJsonPath: string
	resolved: ResolvedConfig
	rawConfig?: RawDtsConfigSnapshot
	cacheDir?: string
	controlDirectory?: string
}

let cachedToolVersions: string | undefined

function findNearestPackageVersion(entryPath: string): string {
	let dir = dirname(entryPath)
	while (true) {
		const candidate = resolve(dir, 'package.json')
		if (existsSync(candidate)) {
			try {
				const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown }
				if (typeof parsed.version === 'string') return parsed.version
			} catch {
				return 'unknown'
			}
		}
		const parent = dirname(dir)
		if (parent === dir) return 'unknown'
		dir = parent
	}
}

function toolVersionsFingerprint(): string {
	if (cachedToolVersions !== undefined) return cachedToolVersions
	const readVersion = (specifier: string): string => {
		try {
			const pkgJsonPath = requireFromHere.resolve(`${specifier}/package.json`)
			const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { version?: unknown }
			return typeof parsed.version === 'string' ? parsed.version : 'unknown'
		} catch {
			try {
				return findNearestPackageVersion(requireFromHere.resolve(specifier))
			} catch {
				return 'unknown'
			}
		}
	}
	cachedToolVersions = JSON.stringify({
		typescript: readVersion('typescript'),
		vitePlus: readVersion('vite-plus'),
	})
	return cachedToolVersions
}

function sha256(content: string | Uint8Array): string {
	return createHash('sha256').update(content).digest('hex')
}

function toPosix(path: string): string {
	return path.split(sep).join('/')
}

function isPlainSerializable(value: unknown, seen = new WeakSet<object>()): boolean {
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		return true
	}
	if (value instanceof RegExp) return true
	if (typeof value !== 'object') return false
	if (seen.has(value)) return false
	seen.add(value)
	if (Array.isArray(value)) return value.every((item) => isPlainSerializable(item, seen))
	const proto = Object.getPrototypeOf(value)
	if (proto !== Object.prototype && proto !== null) return false
	return Object.values(value).every((item) => isPlainSerializable(item, seen))
}

function stableSerialize(value: unknown): unknown {
	if (value instanceof RegExp) return { __regexp: value.toString() }
	if (Array.isArray(value)) return value.map((item) => stableSerialize(item))
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {}
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const entry = (value as Record<string, unknown>)[key]
			if (entry !== undefined) out[key] = stableSerialize(entry)
		}
		return out
	}
	return value
}

function isDirectoryPath(target: string): boolean {
	try {
		return statSync(target).isDirectory()
	} catch {
		return false
	}
}

function resolveExtendsPath(fromFile: string, specifier: string): string | undefined {
	const fromDir = dirname(fromFile)
	if (specifier.startsWith('.') || isAbsolute(specifier)) {
		const direct = resolve(fromDir, specifier)
		if (existsSync(direct) && !isDirectoryPath(direct)) return direct
		if (
			!direct.endsWith('.json') &&
			existsSync(`${direct}.json`) &&
			!isDirectoryPath(`${direct}.json`)
		) {
			return `${direct}.json`
		}
		const nested = resolve(direct, 'tsconfig.json')
		if (existsSync(nested) && !isDirectoryPath(nested)) return nested
		return undefined
	}
	try {
		const req = createRequire(fromFile)
		try {
			return req.resolve(specifier)
		} catch {
			return req.resolve(`${specifier}.json`)
		}
	} catch {
		return undefined
	}
}

async function parseTsconfigLayer(
	filePath: string,
	visited: Set<string>,
): Promise<ParsedTsconfigLayer[] | undefined> {
	const abs = resolve(filePath)
	if (visited.has(abs)) return undefined
	visited.add(abs)
	let raw: string
	try {
		raw = await readFile(abs, 'utf8')
	} catch {
		return undefined
	}
	const errors: Array<{ error: number; offset: number; length: number }> = []
	const parsed = parseJsonc(raw, errors, { allowTrailingComma: true }) as
		| Record<string, unknown>
		| undefined
	if (!parsed || typeof parsed !== 'object' || errors.length > 0) return undefined

	const layers: ParsedTsconfigLayer[] = []
	const extendsField = parsed.extends
	const extendsList =
		typeof extendsField === 'string'
			? [extendsField]
			: Array.isArray(extendsField)
				? extendsField.filter((item): item is string => typeof item === 'string')
				: []
	for (const parentSpec of extendsList) {
		const parentPath = resolveExtendsPath(abs, parentSpec)
		if (!parentPath) return undefined
		const parentLayers = await parseTsconfigLayer(parentPath, visited)
		if (!parentLayers) return undefined
		layers.push(...parentLayers)
	}

	layers.push({
		path: abs,
		digest: sha256(raw),
		hasReferences: Array.isArray(parsed.references) && parsed.references.length > 0,
		compilerOptions:
			parsed.compilerOptions && typeof parsed.compilerOptions === 'object'
				? (parsed.compilerOptions as Record<string, unknown>)
				: undefined,
		include: Array.isArray(parsed.include)
			? parsed.include.filter((item): item is string => typeof item === 'string')
			: undefined,
		exclude: Array.isArray(parsed.exclude)
			? parsed.exclude.filter((item): item is string => typeof item === 'string')
			: undefined,
		files: Array.isArray(parsed.files)
			? parsed.files.filter((item): item is string => typeof item === 'string')
			: undefined,
	})
	return layers
}

async function loadEffectiveTsconfig(tsconfigPath: string): Promise<EffectiveTsconfig | undefined> {
	const layers = await parseTsconfigLayer(tsconfigPath, new Set())
	if (!layers || layers.length === 0) return undefined
	const compilerOptions: Record<string, unknown> = {}
	let hasReferences = false
	let include: { baseDir: string; patterns: string[] } | undefined
	let exclude: { baseDir: string; patterns: string[] } | undefined
	let files: { baseDir: string; entries: string[] } | undefined
	for (const layer of layers) {
		if (layer.hasReferences) hasReferences = true
		if (layer.compilerOptions) Object.assign(compilerOptions, layer.compilerOptions)
		if (layer.include !== undefined) {
			include = { baseDir: dirname(layer.path), patterns: layer.include }
		}
		if (layer.exclude !== undefined) {
			exclude = { baseDir: dirname(layer.path), patterns: layer.exclude }
		}
		if (layer.files !== undefined) {
			files = { baseDir: dirname(layer.path), entries: layer.files }
		}
	}
	const resolvedPath = resolve(tsconfigPath)
	return {
		configPath: resolvedPath,
		configDir: dirname(resolvedPath),
		configFiles: layers.map((layer) => ({ path: layer.path, digest: layer.digest })),
		hasReferences,
		compilerOptions,
		include,
		exclude,
		files,
	}
}

function normalizeTsGlob(pattern: string, isExclude: boolean): string[] {
	const cleaned = toPosix(pattern).replace(/^\.\//, '').replace(/\/+$/, '')
	if (!cleaned) return ['**/*']
	const hasWildcard = /[*?[]/.test(cleaned)
	if (hasWildcard) {
		return isExclude ? [cleaned, `${cleaned}/**`] : [cleaned]
	}
	const lastSegment = cleaned.split('/').at(-1) ?? cleaned
	const hasExt = /\.[a-z0-9]+$/i.test(lastSegment)
	if (hasExt) return [cleaned]
	return isExclude ? [cleaned, `${cleaned}/**`] : [`${cleaned}/**/*`]
}

async function collectTsconfigSourceFiles(
	tsconfig: EffectiveTsconfig,
	root: string,
	outDir: string,
	entryFiles: readonly string[],
): Promise<string[]> {
	const baseDir = tsconfig.include?.baseDir ?? tsconfig.configDir
	const excludeBaseDir = tsconfig.exclude?.baseDir ?? tsconfig.configDir
	const outDirRel = toPosix(relative(baseDir, outDir))
	const excludeMatchers: Array<(path: string) => boolean> = []
	if (tsconfig.exclude) {
		for (const raw of tsconfig.exclude.patterns) {
			for (const glob of normalizeTsGlob(raw, true)) {
				const matcher = picomatch(glob, { dot: true })
				excludeMatchers.push((absPath) => {
					const rel = toPosix(relative(excludeBaseDir, absPath))
					return !rel.startsWith('..') && matcher(rel)
				})
			}
		}
	}

	const includePatterns =
		tsconfig.include !== undefined
			? tsconfig.include.patterns.flatMap((pattern) => normalizeTsGlob(pattern, false))
			: tsconfig.files !== undefined
				? []
				: ['**/*']
	const includeMatchers = includePatterns.map((glob) => picomatch(glob, { dot: true }))

	const matched = new Set<string>()
	if (includeMatchers.length > 0 && existsSync(baseDir)) {
		const rawFiles = await new fdir()
			.withFullPaths()
			.exclude((dirName, dirPath) => {
				if (dirName === 'node_modules' || dirName === '.git' || dirName === '.pluxel') return true
				const rel = toPosix(relative(baseDir, dirPath))
				if (
					outDirRel &&
					!outDirRel.startsWith('..') &&
					(rel === outDirRel || rel.startsWith(`${outDirRel}/`))
				) {
					return true
				}
				return excludeMatchers.some((match) => match(dirPath))
			})
			.crawl(baseDir)
			.withPromise()
		for (const filePath of rawFiles) {
			const abs = resolve(filePath)
			if (!TS_SOURCE_EXT_RE.test(abs)) continue
			if (excludeMatchers.some((match) => match(abs))) continue
			const rel = toPosix(relative(baseDir, abs))
			if (rel.startsWith('..')) continue
			if (includeMatchers.some((match) => match(rel))) matched.add(abs)
		}
	}

	if (tsconfig.files) {
		for (const entry of tsconfig.files.entries) {
			const abs = resolve(tsconfig.files.baseDir, entry)
			if (existsSync(abs)) matched.add(abs)
		}
	}

	for (const entry of entryFiles) {
		const abs = resolve(root, entry)
		if (existsSync(abs)) matched.add(abs)
	}

	const generatedI18nDir = resolve(root, '.pluxel/i18n')
	if (existsSync(generatedI18nDir)) {
		const i18nFiles = await new fdir().withFullPaths().crawl(generatedI18nDir).withPromise()
		for (const filePath of i18nFiles) {
			const abs = resolve(filePath)
			if (DTS_FILE_RE.test(abs) && !abs.endsWith('.map')) matched.add(abs)
		}
	}

	return [...matched].sort()
}

function collectExportTargets(
	exportsField: unknown,
	customConditions: ReadonlySet<string>,
	out: Set<string>,
): void {
	if (typeof exportsField === 'string') {
		out.add(exportsField)
		return
	}
	if (!exportsField || typeof exportsField !== 'object') return
	if (Array.isArray(exportsField)) {
		for (const item of exportsField) collectExportTargets(item, customConditions, out)
		return
	}
	for (const [key, value] of Object.entries(exportsField as Record<string, unknown>)) {
		if (key.startsWith('.')) {
			collectExportTargets(value, customConditions, out)
		} else if (
			key === 'types' ||
			key === 'import' ||
			key === 'default' ||
			key === 'node' ||
			customConditions.has(key)
		) {
			collectExportTargets(value, customConditions, out)
		}
	}
}

async function hashWorkspacePackageTypes(
	depDir: string,
	depPkg: Record<string, unknown>,
	customConditions: ReadonlySet<string>,
): Promise<Array<[string, string]>> {
	const targets = new Set<string>()
	collectExportTargets(depPkg.exports, customConditions, targets)
	if (typeof depPkg.types === 'string') targets.add(depPkg.types)
	if (typeof depPkg.typings === 'string') targets.add(depPkg.typings)

	const pointsToSrc = [...targets].some(
		(target) => target.startsWith('./src/') || target === './src',
	)
	const results: Array<[string, string]> = []
	const scanDir = async (subDir: string, filter: (path: string) => boolean): Promise<void> => {
		const targetDir = resolve(depDir, subDir)
		if (!existsSync(targetDir)) return
		const files = await new fdir()
			.withFullPaths()
			.exclude(
				(dirName) => dirName === 'node_modules' || dirName === '.git' || dirName === '.pluxel',
			)
			.crawl(targetDir)
			.withPromise()
		const filtered = files
			.map((file) => resolve(file))
			.filter(filter)
			.sort()
		const digests = await Promise.all(
			filtered.map(async (file): Promise<[string, string]> => [
				toPosix(relative(depDir, file)),
				sha256(await readFile(file)),
			]),
		)
		results.push(...digests)
	}

	await scanDir('dist', (file) => DTS_FILE_RE.test(file) && !file.endsWith('.map'))
	if (pointsToSrc || results.length === 0) {
		await scanDir('src', (file) => TS_SOURCE_EXT_RE.test(file))
	}
	return results
}

function resolveDependencyPackageJson(
	packageJsonPath: string,
	depName: string,
): string | undefined {
	try {
		const req = createRequire(packageJsonPath)
		return req.resolve(`${depName}/package.json`)
	} catch {
		let dir = dirname(packageJsonPath)
		while (true) {
			const candidate = resolve(dir, 'node_modules', depName, 'package.json')
			if (existsSync(candidate)) return candidate
			const parent = dirname(dir)
			if (parent === dir) return undefined
			dir = parent
		}
	}
}

async function collectDependencyFingerprint(
	packageJsonPath: string,
	pkg: Record<string, unknown>,
	customConditions: ReadonlySet<string>,
): Promise<Array<unknown>> {
	const depNames = new Set<string>()
	for (const field of [
		'dependencies',
		'peerDependencies',
		'devDependencies',
		'optionalDependencies',
	] as const) {
		const record = pkg[field]
		if (!record || typeof record !== 'object') continue
		for (const name of Object.keys(record as Record<string, unknown>)) depNames.add(name)
	}

	return Promise.all(
		[...depNames].sort().map(async (depName): Promise<unknown> => {
			const resolvedPkgPath = resolveDependencyPackageJson(packageJsonPath, depName)
			if (!resolvedPkgPath) return [depName, 'unresolved']
			let realPkgPath: string
			try {
				realPkgPath = realpathSync(resolvedPkgPath)
			} catch {
				return [depName, 'missing']
			}
			const raw = await readFile(realPkgPath, 'utf8').catch((): undefined => undefined)
			if (raw === undefined) return [depName, 'unreadable']
			const pkgDigest = sha256(raw)
			if (realPkgPath.includes(NODE_MODULES_SEGMENT)) {
				return [depName, realPkgPath, pkgDigest]
			}
			let depPkg: Record<string, unknown> = {}
			try {
				depPkg = JSON.parse(raw) as Record<string, unknown>
			} catch {
				// Keep pkgDigest as change signal.
			}
			const workspaceTypes = await hashWorkspacePackageTypes(
				dirname(realPkgPath),
				depPkg,
				customConditions,
			)
			return [depName, realPkgPath, pkgDigest, workspaceTypes]
		}),
	)
}

function normalizeEntry(root: string, entry: ResolvedConfig['entry']): Record<string, string> {
	const out: Record<string, string> = {}
	if (!entry) return out
	if (Array.isArray(entry)) {
		for (const item of entry) {
			if (typeof item === 'string') out[item] = toPosix(relative(root, resolve(root, item)))
		}
		return out
	}
	if (typeof entry === 'object') {
		for (const key of Object.keys(entry).sort()) {
			const item = entry[key]
			if (typeof item === 'string') out[key] = toPosix(relative(root, resolve(root, item)))
		}
	}
	return out
}

function extractEntryFiles(entry: ResolvedConfig['entry']): string[] {
	if (!entry) return []
	if (Array.isArray(entry)) return entry.filter((item): item is string => typeof item === 'string')
	if (typeof entry === 'object') {
		return Object.values(entry).filter((item): item is string => typeof item === 'string')
	}
	return []
}

function extractSerializableDtsOptions(
	resolvedDts: ResolvedConfig['dts'],
	rawDts: UserConfig['dts'],
): { ok: true; value: unknown } | { ok: false } {
	if (!resolvedDts) return { ok: false }
	const source = rawDts !== undefined ? rawDts : resolvedDts
	if (typeof source === 'boolean') return { ok: true, value: source }
	if (!source || typeof source !== 'object') return { ok: false }
	if (source.generator === 'oxc') return { ok: false }
	if ('customLanguages' in source && source.customLanguages) return { ok: false }
	if ('vue' in source && source.vue) return { ok: false }
	// Strip non-serializable logger/context properties if resolvedDts was passed directly.
	const filtered: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
		if (key === 'logger') continue
		filtered[key] = value
	}
	if (!isPlainSerializable(filtered)) return { ok: false }
	return { ok: true, value: stableSerialize(filtered) }
}

function isCacheableBuild(
	resolved: ResolvedConfig,
	rawConfig: RawDtsConfigSnapshot | undefined,
): { ok: true; dtsOption: unknown; depsOption: unknown; aliasOption: unknown } | { ok: false } {
	if (isArtifactCacheDisabled()) return { ok: false }
	if (resolved.watch) return { ok: false }
	const dtsOption = extractSerializableDtsOptions(resolved.dts, rawConfig?.dts)
	if (!dtsOption.ok) return { ok: false }
	const depsSource = rawConfig?.deps
	if (depsSource !== undefined && !isPlainSerializable(depsSource)) return { ok: false }
	const aliasSource = rawConfig?.alias ?? resolved.alias
	if (aliasSource !== undefined && !isPlainSerializable(aliasSource)) return { ok: false }
	return {
		ok: true,
		dtsOption: dtsOption.value,
		depsOption: depsSource !== undefined ? stableSerialize(depsSource) : undefined,
		aliasOption: aliasSource !== undefined ? stableSerialize(aliasSource) : undefined,
	}
}

function resolveDtsTsconfigPath(root: string, resolved: ResolvedConfig): string | undefined {
	const dtsTsconfig = typeof resolved.dts === 'object' ? resolved.dts.tsconfig : undefined
	const selected = dtsTsconfig ?? resolved.tsconfig
	if (typeof selected !== 'string' || !selected) return undefined
	return resolve(root, selected)
}

async function readCachedDtsPayload(
	cacheDir: string,
	key: string,
): Promise<CachedDtsPayload | undefined> {
	const store = createJsonArtifactStore<CachedDtsPayload>({
		dir: cacheDir,
		version: DTS_CACHE_VERSION,
	})
	const parsed = await store.read(key)
	if (
		!parsed ||
		!parsed.files ||
		typeof parsed.files !== 'object' ||
		Object.keys(parsed.files).length === 0 ||
		!parsed.extraInputs ||
		typeof parsed.extraInputs !== 'object'
	) {
		return undefined
	}
	for (const [filePath, expectedDigest] of Object.entries(parsed.extraInputs)) {
		const content = await readFile(filePath).catch((): undefined => undefined)
		if (content === undefined || sha256(content) !== expectedDigest) return undefined
	}
	return parsed
}

async function writeCachedDtsPayload(
	cacheDir: string,
	key: string,
	payload: CachedDtsPayload,
): Promise<void> {
	const store = createJsonArtifactStore<CachedDtsPayload>({
		dir: cacheDir,
		version: DTS_CACHE_VERSION,
	})
	await store.write(key, payload)
}

function moduleFilePath(id: string): string | undefined {
	const clean = id.split(/[?#]/, 1)[0]
	if (!clean || clean.startsWith('\0') || !isAbsolute(clean)) return undefined
	return resolve(clean)
}

/**
 * Content-addressed DTS cache for non-`isolatedDeclarations` plugin builds.
 *
 * Under TS7, `rolldown-plugin-dts` spawns a fresh uncached `tsgo` subprocess on every build.
 * When `tsconfig` enables `isolatedDeclarations`, Oxc runs in-process in milliseconds so this
 * cache stays out of the way. Otherwise, cache hits disable `resolved.dts` before tsdown
 * instantiates `rolldown-plugin-dts` and replay the verified declaration assets into the bundle.
 */
export async function preparePluginDtsCache(
	options: PrepareDtsCacheOptions,
): Promise<DtsCacheController | undefined> {
	const { root, packageJsonPath, resolved, rawConfig } = options
	const cacheable = isCacheableBuild(resolved, rawConfig)
	if (!cacheable.ok) return undefined

	const tsconfigPath = resolveDtsTsconfigPath(root, resolved)
	if (!tsconfigPath) return undefined
	const tsconfig = await loadEffectiveTsconfig(tsconfigPath)
	if (!tsconfig) return undefined
	if (tsconfig.hasReferences) return undefined
	if (tsconfig.compilerOptions.isolatedDeclarations === true) return undefined

	const pkgRaw = await readFile(packageJsonPath, 'utf8').catch((): undefined => undefined)
	if (pkgRaw === undefined) return undefined
	let pkg: Record<string, unknown>
	try {
		pkg = JSON.parse(pkgRaw) as Record<string, unknown>
	} catch {
		return undefined
	}

	const customConditions = new Set<string>(
		Array.isArray(tsconfig.compilerOptions.customConditions)
			? tsconfig.compilerOptions.customConditions.filter(
					(item): item is string => typeof item === 'string',
				)
			: [],
	)
	const entryFiles = extractEntryFiles(resolved.entry)
	const sourceFiles = await collectTsconfigSourceFiles(tsconfig, root, resolved.outDir, entryFiles)
	const sourceSet = new Set(sourceFiles)

	const [sourceDigests, dependencyFingerprint] = await Promise.all([
		Promise.all(
			sourceFiles.map(async (filePath): Promise<[string, string]> => [
				toPosix(relative(root, filePath)),
				sha256(await readFile(filePath)),
			]),
		),
		collectDependencyFingerprint(packageJsonPath, pkg, customConditions),
	])

	const cacheKey = sha256(
		JSON.stringify({
			version: DTS_CACHE_VERSION,
			tools: toolVersionsFingerprint(),
			packageJson: sha256(pkgRaw),
			outDir: toPosix(relative(root, resolved.outDir)),
			format: resolved.format,
			entry: normalizeEntry(root, resolved.entry),
			dts: cacheable.dtsOption,
			deps: cacheable.depsOption,
			alias: cacheable.aliasOption,
			tsconfigFiles: tsconfig.configFiles.map(({ path, digest }) => [
				toPosix(relative(root, path)),
				digest,
			]),
			sourceDigests,
			dependencyFingerprint,
		}),
	)

	const cacheDir = options.cacheDir ?? resolve(root, '.pluxel/plugin-artifacts/dts')
	const controlPrefix = options.controlDirectory
		? `${options.controlDirectory.replaceAll(/^\/+|\/+$/g, '')}/`
		: CONTROL_DIR_PREFIX
	const cached = await readCachedDtsPayload(cacheDir, cacheKey)

	if (cached) {
		;(resolved as { dts: ResolvedConfig['dts'] }).dts = false
		let emitted = false
		const plugin: Plugin = {
			name: 'pluxel:dts-cache',
			generateBundle() {
				if (emitted) return
				emitted = true
				for (const [fileName, source] of Object.entries(cached.files)) {
					this.emitFile({ type: 'asset', fileName, source })
				}
			},
		}
		return {
			hit: true,
			key: cacheKey,
			plugin,
			async commit() {},
		}
	}

	const capturedFiles: Record<string, string> = {}
	const extraInputPaths = new Set<string>()
	const plugin: Plugin = {
		name: 'pluxel:dts-cache',
		generateBundle: {
			order: 'post',
			handler(_outputOptions, bundle) {
				for (const moduleId of this.getModuleIds()) {
					const filePath = moduleFilePath(moduleId)
					if (!filePath || sourceSet.has(filePath) || filePath.includes(NODE_MODULES_SEGMENT)) {
						continue
					}
					extraInputPaths.add(filePath)
				}
				for (const item of Object.values(bundle)) {
					const normalizedName = toPosix(item.fileName)
					if (!DTS_FILE_RE.test(normalizedName)) continue
					if (normalizedName.startsWith(controlPrefix)) continue
					if (item.type === 'chunk') {
						capturedFiles[normalizedName] = item.code
					} else if (typeof item.source === 'string') {
						capturedFiles[normalizedName] = item.source
					} else {
						capturedFiles[normalizedName] = Buffer.from(item.source).toString('utf8')
					}
				}
			},
		},
	}

	return {
		hit: false,
		key: cacheKey,
		plugin,
		async commit() {
			if (Object.keys(capturedFiles).length === 0) return
			const extraInputs: Record<string, string> = {}
			for (const filePath of [...extraInputPaths].sort()) {
				const content = await readFile(filePath).catch((): undefined => undefined)
				if (content !== undefined) extraInputs[filePath] = sha256(content)
			}
			await writeCachedDtsPayload(cacheDir, cacheKey, {
				extraInputs,
				files: capturedFiles,
			})
		},
	}
}
