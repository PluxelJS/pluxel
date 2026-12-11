import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fdir } from 'fdir'
import { parse as parseJsonc } from 'jsonc-parser'
import { parseSync } from 'oxc-parser'
import picomatch from 'picomatch'
import type { Plugin } from 'rolldown'
import type { ResolvedConfig } from 'vite-plus/pack'
import { createJsonArtifactStore, isArtifactCacheDisabled } from '../cache/artifact-store'
import { readLiteralString, walkAst } from '../compiler/ast'
import { isParaglideGeneratedFile } from '../i18n/compiler'

const DTS_CACHE_VERSION = 3
const CONTROL_DIR_PREFIX = 'control/'
const DTS_FILE_RE = /\.d\.[cm]?ts(?:\.map)?$/
const TS_SOURCE_EXT_RE = /\.(?:[cm]?tsx?|[cm]?jsx?|json)$/i
const TS_CODE_TARGET_RE = /\.[cm]?tsx?$/i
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

export interface PrepareDtsCacheOptions {
	root: string
	packageJsonPath: string
	resolved: ResolvedConfig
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

function isWithinDir(parentDir: string, candidate: string): boolean {
	const rel = relative(parentDir, candidate)
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isStrictAncestor(ancestorDir: string, childDir: string): boolean {
	const rel = relative(ancestorDir, childDir)
	return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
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

function isRegularFile(target: string): boolean {
	try {
		return statSync(target).isFile()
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
	visiting: Set<string>,
	layerCache: Map<string, ParsedTsconfigLayer[]>,
): Promise<ParsedTsconfigLayer[] | undefined> {
	const abs = resolve(filePath)
	const cached = layerCache.get(abs)
	if (cached) return cached
	if (visiting.has(abs)) return undefined
	visiting.add(abs)
	try {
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
			const parentLayers = await parseTsconfigLayer(parentPath, visiting, layerCache)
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
		layerCache.set(abs, layers)
		return layers
	} finally {
		visiting.delete(abs)
	}
}

function expandConfigDir(value: string, configDirPosix: string): string {
	return toPosix(value).replaceAll('${configDir}', configDirPosix)
}

async function loadEffectiveTsconfig(tsconfigPath: string): Promise<EffectiveTsconfig | undefined> {
	const layers = await parseTsconfigLayer(tsconfigPath, new Set(), new Map())
	if (!layers || layers.length === 0) return undefined
	const resolvedPath = resolve(tsconfigPath)
	const configDir = dirname(resolvedPath)
	const configDirPosix = toPosix(configDir)
	const compilerOptions: Record<string, unknown> = {}
	let include: { baseDir: string; patterns: string[] } | undefined
	let exclude: { baseDir: string; patterns: string[] } | undefined
	let files: { baseDir: string; entries: string[] } | undefined
	const seenConfigFiles = new Set<string>()
	const configFiles: Array<{ path: string; digest: string }> = []
	for (const layer of layers) {
		if (!seenConfigFiles.has(layer.path)) {
			seenConfigFiles.add(layer.path)
			configFiles.push({ path: layer.path, digest: layer.digest })
		}
		if (layer.compilerOptions) Object.assign(compilerOptions, layer.compilerOptions)
		if (layer.include !== undefined) {
			include = {
				baseDir: dirname(layer.path),
				patterns: layer.include.map((pattern) => expandConfigDir(pattern, configDirPosix)),
			}
		}
		if (layer.exclude !== undefined) {
			exclude = {
				baseDir: dirname(layer.path),
				patterns: layer.exclude.map((pattern) => expandConfigDir(pattern, configDirPosix)),
			}
		}
		if (layer.files !== undefined) {
			files = {
				baseDir: dirname(layer.path),
				entries: layer.files.map((entry) => expandConfigDir(entry, configDirPosix)),
			}
		}
	}
	return {
		configPath: resolvedPath,
		configDir,
		configFiles,
		hasReferences: layers.at(-1)!.hasReferences,
		compilerOptions,
		include,
		exclude,
		files,
	}
}

type CompiledPattern =
	| { kind: 'file'; targetPath: string }
	| { kind: 'prefix'; targetPath: string }
	| { kind: 'glob'; anchorDir: string; tail: string }

function compileTsPattern(
	rawPattern: string,
	baseDir: string,
	isExclude: boolean,
): CompiledPattern | undefined {
	const trimmed = rawPattern.length > 1 ? rawPattern.replace(/\/+$/, '') : rawPattern
	if (!trimmed || trimmed === '.') {
		return { kind: 'glob', anchorDir: resolve(baseDir), tail: '**/*' }
	}
	const isAbs = trimmed.startsWith('/')
	const segments = trimmed.split('/').filter((segment, index) => segment.length > 0 || index === 0)
	const wildcardIndex = segments.findIndex((segment) => /[*?[]/.test(segment))
	if (wildcardIndex === -1) {
		const targetPath = resolve(baseDir, trimmed)
		if (isExclude) return { kind: 'prefix', targetPath }
		if (isDirectoryPath(targetPath)) {
			return { kind: 'glob', anchorDir: targetPath, tail: '**/*' }
		}
		const lastSegment = segments.at(-1) ?? trimmed
		if (/\.[a-z0-9]+$/i.test(lastSegment)) {
			return { kind: 'file', targetPath }
		}
		return { kind: 'glob', anchorDir: targetPath, tail: '**/*' }
	}
	const prefixSegments = segments.slice(0, wildcardIndex)
	const tailSegments = segments.slice(wildcardIndex)
	if (tailSegments.includes('..')) return undefined
	const prefix =
		prefixSegments.length === 0
			? isAbs
				? '/'
				: '.'
			: prefixSegments.join('/') || (isAbs ? '/' : '.')
	return {
		kind: 'glob',
		anchorDir: resolve(baseDir, prefix),
		tail: tailSegments.join('/'),
	}
}

async function collectInitialSourceFiles(
	tsconfig: EffectiveTsconfig,
	root: string,
	outDir: string,
	entryFiles: readonly string[],
): Promise<string[] | undefined> {
	const resolvedRoot = resolve(root)
	if (
		tsconfig.include === undefined &&
		tsconfig.files === undefined &&
		tsconfig.configDir !== resolvedRoot
	) {
		return undefined
	}

	const excludeBaseDir = tsconfig.exclude?.baseDir ?? tsconfig.configDir
	const excludeMatchers: Array<(absPath: string) => boolean> = []
	for (const raw of tsconfig.exclude?.patterns ?? []) {
		const compiled = compileTsPattern(raw, excludeBaseDir, true)
		if (!compiled) return undefined
		if (compiled.kind === 'prefix') {
			const { targetPath } = compiled
			excludeMatchers.push((absPath) => isWithinDir(targetPath, absPath))
		} else if (compiled.kind === 'glob') {
			const { anchorDir, tail } = compiled
			const matcher = picomatch([tail, `${tail}/**`], { dot: true })
			excludeMatchers.push((absPath) => {
				const rel = toPosix(relative(anchorDir, absPath))
				return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && matcher(rel)
			})
		}
	}
	const isExcluded = (absPath: string): boolean => excludeMatchers.some((match) => match(absPath))

	const matched = new Set<string>()
	const crawlGroups = new Map<string, Array<(relPosix: string) => boolean>>()
	const includeBaseDir = tsconfig.include?.baseDir ?? tsconfig.configDir
	const includeRawPatterns =
		tsconfig.include !== undefined
			? tsconfig.include.patterns
			: tsconfig.files !== undefined
				? []
				: ['**/*']

	for (const raw of includeRawPatterns) {
		const compiled = compileTsPattern(raw, includeBaseDir, false)
		if (!compiled) return undefined
		if (compiled.kind === 'file') {
			if (isRegularFile(compiled.targetPath) && !isExcluded(compiled.targetPath)) {
				matched.add(compiled.targetPath)
			}
			continue
		}
		if (compiled.kind === 'glob') {
			const { anchorDir, tail } = compiled
			if (anchorDir === dirname(anchorDir)) return undefined
			if (
				isStrictAncestor(anchorDir, resolvedRoot) &&
				(tail === '**' || tail.startsWith('**/') || tail.includes('/**'))
			) {
				return undefined
			}
			let matchers = crawlGroups.get(anchorDir)
			if (!matchers) {
				matchers = []
				crawlGroups.set(anchorDir, matchers)
			}
			matchers.push(picomatch(tail, { dot: true }))
		}
	}

	const resolvedOutDir = resolve(outDir)
	for (const [anchorDir, matchers] of crawlGroups) {
		if (!isDirectoryPath(anchorDir)) continue
		const rawFiles = await new fdir()
			.withFullPaths()
			.exclude((dirName, dirPath) => {
				if (dirName === 'node_modules' || dirName === '.git' || dirName === '.pluxel') return true
				const absDir = resolve(dirPath)
				if (isWithinDir(resolvedOutDir, absDir)) return true
				return isExcluded(absDir)
			})
			.crawl(anchorDir)
			.withPromise()
		for (const filePath of rawFiles) {
			const abs = resolve(filePath)
			if (!TS_SOURCE_EXT_RE.test(abs)) continue
			if (isWithinDir(resolvedOutDir, abs) || isExcluded(abs)) continue
			const rel = toPosix(relative(anchorDir, abs))
			if (rel.startsWith('..') || isAbsolute(rel)) continue
			if (matchers.some((match) => match(rel))) matched.add(abs)
		}
	}

	if (tsconfig.files) {
		for (const entry of tsconfig.files.entries) {
			const abs = resolve(tsconfig.files.baseDir, entry)
			if (existsSync(abs)) matched.add(abs)
		}
	}

	for (const entry of entryFiles) {
		const abs = resolve(resolvedRoot, entry)
		if (existsSync(abs)) matched.add(abs)
	}

	const generatedI18nDir = resolve(resolvedRoot, '.pluxel/i18n')
	if (isDirectoryPath(generatedI18nDir)) {
		const i18nFiles = await new fdir().withFullPaths().crawl(generatedI18nDir).withPromise()
		for (const filePath of i18nFiles) {
			const abs = resolve(filePath)
			if (DTS_FILE_RE.test(abs) && !abs.endsWith('.map')) matched.add(abs)
		}
	}

	return [...matched].sort()
}

function extractRelativeImportSpecifiers(filePath: string, code: string): string[] {
	const parsed = parseSync(filePath, code)
	const specifiers = new Set<string>()
	for (const item of parsed.module.staticImports) {
		const value = item.moduleRequest.value
		if (value.startsWith('.')) specifiers.add(value)
	}
	for (const item of parsed.module.staticExports) {
		for (const entry of item.entries) {
			const value = entry.moduleRequest?.value
			if (value?.startsWith('.')) specifiers.add(value)
		}
	}
	if (code.includes('import(')) {
		walkAst(parsed.program, (node) => {
			if (node.type !== 'TSImportType' && node.type !== 'ImportExpression') return
			const value = readLiteralString(node.source)
			if (value?.startsWith('.')) specifiers.add(value)
		})
	}
	return [...specifiers]
}

function resolveLocalModulePath(fromDir: string, specifier: string): string | undefined {
	const clean = specifier.split(/[?#]/, 1)[0]!
	const base = resolve(fromDir, clean)
	const candidates: string[] = []
	if (/\.[jt]sx?$/i.test(base) && !/\.ts$/i.test(base) && !/\.tsx$/i.test(base)) {
		const stem = base.replace(/\.[jt]sx?$/i, '')
		candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`, base)
	} else if (/\.mjs$/i.test(base)) {
		const stem = base.slice(0, -4)
		candidates.push(`${stem}.mts`, `${stem}.d.mts`, base)
	} else if (/\.cjs$/i.test(base)) {
		const stem = base.slice(0, -4)
		candidates.push(`${stem}.cts`, `${stem}.d.cts`, base)
	} else {
		candidates.push(
			base,
			`${base}.ts`,
			`${base}.tsx`,
			`${base}.mts`,
			`${base}.cts`,
			`${base}.d.ts`,
			`${base}.d.mts`,
			`${base}.d.cts`,
			`${base}.js`,
			`${base}.jsx`,
			`${base}.mjs`,
			`${base}.cjs`,
			resolve(base, 'index.ts'),
			resolve(base, 'index.tsx'),
			resolve(base, 'index.mts'),
			resolve(base, 'index.cts'),
			resolve(base, 'index.d.ts'),
			resolve(base, 'index.d.mts'),
			resolve(base, 'index.d.cts'),
			resolve(base, 'index.js'),
			resolve(base, 'index.mjs'),
			resolve(base, 'index.cjs'),
		)
	}
	for (const candidate of candidates) {
		if (isRegularFile(candidate)) return candidate
	}
	return undefined
}

async function hashSourceClosure(
	initialFiles: readonly string[],
	root: string,
	outDir: string,
): Promise<{ sourceSet: Set<string>; sourceDigests: Array<[string, string]> } | undefined> {
	const resolvedRoot = resolve(root)
	const resolvedOutDir = resolve(outDir)
	const visited = new Set<string>(initialFiles)
	const digests = new Map<string, string>()
	let frontier = [...initialFiles]

	while (frontier.length > 0) {
		const nextFrontier: string[] = []
		const readResults = await Promise.all(
			frontier.map(async (filePath) => ({
				filePath,
				content: await readFile(filePath).catch((): undefined => undefined),
			})),
		)
		for (const { filePath, content } of readResults) {
			if (content === undefined) return undefined
			digests.set(filePath, sha256(content))
			if (filePath.endsWith('.json') || !TS_SOURCE_EXT_RE.test(filePath)) continue
			const specifiers = extractRelativeImportSpecifiers(filePath, content.toString('utf8'))
			const fromDir = dirname(filePath)
			for (const specifier of specifiers) {
				const target = resolveLocalModulePath(fromDir, specifier)
				if (!target || visited.has(target)) continue
				if (!isWithinDir(resolvedRoot, target)) continue
				if (target.includes(NODE_MODULES_SEGMENT) || isWithinDir(resolvedOutDir, target)) continue
				visited.add(target)
				nextFrontier.push(target)
			}
		}
		frontier = nextFrontier
	}

	const sourceDigests = [...digests.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([filePath, digest]): [string, string] => [
			toPosix(relative(resolvedRoot, filePath)),
			digest,
		])
	return { sourceSet: visited, sourceDigests }
}

function collectAllStringTargets(value: unknown, out: Set<string>): void {
	if (typeof value === 'string') {
		out.add(value)
		return
	}
	if (!value || typeof value !== 'object') return
	if (Array.isArray(value)) {
		for (const item of value) collectAllStringTargets(item, out)
		return
	}
	for (const entry of Object.values(value as Record<string, unknown>)) {
		collectAllStringTargets(entry, out)
	}
}

async function hashWorkspacePackageTypes(
	depDir: string,
	depPkg: Record<string, unknown>,
): Promise<Array<[string, string]> | undefined> {
	const targets = new Set<string>()
	collectAllStringTargets(depPkg.exports, targets)
	collectAllStringTargets(depPkg.typesVersions, targets)
	for (const field of ['types', 'typings', 'main', 'module'] as const) {
		if (typeof depPkg[field] === 'string') targets.add(depPkg[field])
	}

	const dirModes = new Map<string, 'dts' | 'source'>()
	const exactFiles = new Set<string>()
	for (const rawTarget of targets) {
		const cleaned = toPosix(rawTarget).replace(/^\.\//, '')
		if (!cleaned || cleaned.startsWith('..') || cleaned === 'package.json') continue
		const segments = cleaned.split('/').filter(Boolean)
		if (segments.length === 0) continue
		if (segments.length === 1) {
			if (!/[*?[]/.test(segments[0]!)) {
				const candidate = resolve(depDir, segments[0]!)
				if (TS_SOURCE_EXT_RE.test(candidate) || DTS_FILE_RE.test(candidate)) {
					exactFiles.add(candidate)
				}
			}
			continue
		}
		const topDir = segments[0]!
		if (
			/[*?[]/.test(topDir) ||
			topDir === 'node_modules' ||
			topDir === '.git' ||
			topDir === '.pluxel'
		) {
			continue
		}
		const isTsSource = TS_CODE_TARGET_RE.test(cleaned) && !DTS_FILE_RE.test(cleaned)
		const existing = dirModes.get(topDir)
		dirModes.set(topDir, existing === 'source' || isTsSource ? 'source' : 'dts')
	}

	if (!dirModes.has('dist') && isDirectoryPath(resolve(depDir, 'dist'))) {
		dirModes.set('dist', 'dts')
	}

	const hashedFiles = new Map<string, string>()
	const scanDir = async (subDir: string, mode: 'dts' | 'source'): Promise<boolean> => {
		const targetDir = resolve(depDir, subDir)
		if (!isDirectoryPath(targetDir)) return true
		const files = await new fdir()
			.withFullPaths()
			.exclude(
				(dirName) => dirName === 'node_modules' || dirName === '.git' || dirName === '.pluxel',
			)
			.crawl(targetDir)
			.withPromise()
		const filter =
			mode === 'source'
				? (file: string) => TS_SOURCE_EXT_RE.test(file)
				: (file: string) => DTS_FILE_RE.test(file) && !file.endsWith('.map')
		const filtered = files
			.map((file) => resolve(file))
			.filter(filter)
			.sort()
		const results = await Promise.all(
			filtered.map(async (file) => ({
				rel: toPosix(relative(depDir, file)),
				content: await readFile(file).catch((): undefined => undefined),
			})),
		)
		for (const { rel, content } of results) {
			if (content === undefined) return false
			hashedFiles.set(rel, sha256(content))
		}
		return true
	}

	for (const [subDir, mode] of [...dirModes.entries()].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		if (!(await scanDir(subDir, mode))) return undefined
	}

	for (const file of [...exactFiles].sort()) {
		if (!isRegularFile(file)) continue
		const content = await readFile(file).catch((): undefined => undefined)
		if (content === undefined) return undefined
		hashedFiles.set(toPosix(relative(depDir, file)), sha256(content))
	}

	if (hashedFiles.size === 0 && !dirModes.has('src') && isDirectoryPath(resolve(depDir, 'src'))) {
		if (!(await scanDir('src', 'source'))) return undefined
	}

	return [...hashedFiles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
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

function collectDeclaredDependencyNames(
	pkg: Record<string, unknown>,
	includeDev: boolean,
): string[] {
	const fields = includeDev
		? (['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'] as const)
		: (['dependencies', 'peerDependencies', 'optionalDependencies'] as const)
	const names = new Set<string>()
	for (const field of fields) {
		const record = pkg[field]
		if (!record || typeof record !== 'object') continue
		for (const name of Object.keys(record as Record<string, unknown>)) names.add(name)
	}
	return [...names].sort()
}

async function collectDependencyFingerprint(
	rootPackageJsonPath: string,
	rootPkg: Record<string, unknown>,
): Promise<Array<unknown> | undefined> {
	const visitedRealPkgPaths = new Set<string>()
	try {
		visitedRealPkgPaths.add(realpathSync(rootPackageJsonPath))
	} catch {
		// Root package.json was already read; continue without realpath dedup for root.
	}

	const entries: Array<unknown> = []
	const queue: Array<{
		ownerPkgJsonPath: string
		pkg: Record<string, unknown>
		includeDev: boolean
	}> = [{ ownerPkgJsonPath: rootPackageJsonPath, pkg: rootPkg, includeDev: true }]

	while (queue.length > 0) {
		const current = queue.shift()!
		const depNames = collectDeclaredDependencyNames(current.pkg, current.includeDev)
		const toInspect: Array<{ depName: string; realPkgPath: string }> = []

		for (const depName of depNames) {
			const resolvedPkgPath = resolveDependencyPackageJson(current.ownerPkgJsonPath, depName)
			if (!resolvedPkgPath) {
				entries.push([current.ownerPkgJsonPath, depName, 'unresolved'])
				continue
			}
			let realPkgPath: string
			try {
				realPkgPath = realpathSync(resolvedPkgPath)
			} catch {
				entries.push([current.ownerPkgJsonPath, depName, 'missing'])
				continue
			}
			if (visitedRealPkgPaths.has(realPkgPath)) {
				entries.push([current.ownerPkgJsonPath, depName, realPkgPath, 'visited'])
				continue
			}
			visitedRealPkgPaths.add(realPkgPath)
			toInspect.push({ depName, realPkgPath })
		}

		const inspected = await Promise.all(
			toInspect.map(async ({ depName, realPkgPath }) => {
				const raw = await readFile(realPkgPath, 'utf8').catch((): undefined => undefined)
				if (raw === undefined) return undefined
				const pkgDigest = sha256(raw)
				if (realPkgPath.includes(NODE_MODULES_SEGMENT)) {
					return { entry: [depName, realPkgPath, pkgDigest] as unknown }
				}
				let depPkg: Record<string, unknown> = {}
				try {
					depPkg = JSON.parse(raw) as Record<string, unknown>
				} catch {
					// Keep pkgDigest as change signal.
				}
				const workspaceTypes = await hashWorkspacePackageTypes(dirname(realPkgPath), depPkg)
				if (workspaceTypes === undefined) return undefined
				return {
					entry: [depName, realPkgPath, pkgDigest, workspaceTypes] as unknown,
					next: { ownerPkgJsonPath: realPkgPath, pkg: depPkg, includeDev: false },
				}
			}),
		)

		for (const item of inspected) {
			if (item === undefined) return undefined
			entries.push(item.entry)
			if (item.next) queue.push(item.next)
		}
	}

	return entries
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
): { ok: true; value: unknown } | { ok: false } {
	if (!resolvedDts) return { ok: false }
	if (typeof resolvedDts === 'boolean') return { ok: true, value: resolvedDts }
	if (typeof resolvedDts !== 'object') return { ok: false }
	if (resolvedDts.generator === 'oxc') return { ok: false }
	if (resolvedDts.compilerOptions?.isolatedDeclarations === true) return { ok: false }
	if (resolvedDts.customLanguages || resolvedDts.vue) return { ok: false }
	if (
		resolvedDts.emitDtsOnly ||
		resolvedDts.dtsInput ||
		resolvedDts.entry ||
		resolvedDts.tsconfigRaw ||
		resolvedDts.build
	) {
		return { ok: false }
	}
	const filtered: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(resolvedDts as Record<string, unknown>)) {
		if (key === 'logger') continue
		filtered[key] = value
	}
	if (!isPlainSerializable(filtered)) return { ok: false }
	return { ok: true, value: stableSerialize(filtered) }
}

function isCacheableBuild(
	root: string,
	resolved: ResolvedConfig,
): { ok: true; options: unknown } | { ok: false } {
	if (isArtifactCacheDisabled()) return { ok: false }
	if (resolved.watch) return { ok: false }
	if (resolved.format !== 'es') return { ok: false }
	if (typeof resolved.outExtensions === 'function') return { ok: false }
	const dtsOption = extractSerializableDtsOptions(resolved.dts)
	if (!dtsOption.ok) return { ok: false }

	const legacy = resolved as Record<string, unknown>
	const optionsPayload = {
		dts: dtsOption.value,
		deps: resolved.deps,
		noExternal: legacy.noExternal,
		external: legacy.external,
		alias: resolved.alias,
		unbundle: resolved.unbundle,
		fixedExtension: resolved.fixedExtension,
		outExtensions: resolved.outExtensions,
		hash: resolved.hash,
		banner: resolved.banner,
		footer: resolved.footer,
		cjsDefault: resolved.cjsDefault,
		sourcemap: resolved.sourcemap,
		platform: resolved.platform,
		root: typeof resolved.root === 'string' ? toPosix(relative(root, resolved.root)) : undefined,
		inputOptions: resolved.inputOptions,
		outputOptions: resolved.outputOptions,
	}
	if (!isPlainSerializable(optionsPayload)) return { ok: false }
	return { ok: true, options: stableSerialize(optionsPayload) }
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
 * Content-addressed DTS cache for non-`isolatedDeclarations` ESM plugin builds.
 *
 * Under TS7, `rolldown-plugin-dts` spawns a fresh uncached `tsgo` subprocess on every build.
 * When `tsconfig` (or `dts.compilerOptions`) enables `isolatedDeclarations`, Oxc runs in-process
 * in milliseconds so this cache stays out of the way. Otherwise, cache hits disable `resolved.dts`
 * before tsdown instantiates `rolldown-plugin-dts` and replay the verified declaration assets.
 */
export async function preparePluginDtsCache(
	options: PrepareDtsCacheOptions,
): Promise<DtsCacheController | undefined> {
	const { root, packageJsonPath, resolved } = options
	const cacheable = isCacheableBuild(root, resolved)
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

	const entryFiles = extractEntryFiles(resolved.entry)
	const initialSourceFiles = await collectInitialSourceFiles(
		tsconfig,
		root,
		resolved.outDir,
		entryFiles,
	)
	if (!initialSourceFiles) return undefined

	const [sourceClosure, dependencyFingerprint] = await Promise.all([
		hashSourceClosure(initialSourceFiles, root, resolved.outDir),
		collectDependencyFingerprint(packageJsonPath, pkg),
	])
	if (!sourceClosure || !dependencyFingerprint) return undefined
	const { sourceSet, sourceDigests } = sourceClosure

	const cacheKey = sha256(
		JSON.stringify({
			version: DTS_CACHE_VERSION,
			tools: toolVersionsFingerprint(),
			packageJson: sha256(pkgRaw),
			outDir: toPosix(relative(root, resolved.outDir)),
			format: resolved.format,
			entry: normalizeEntry(root, resolved.entry),
			options: cacheable.options,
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
					if (
						!filePath ||
						sourceSet.has(filePath) ||
						filePath.includes(NODE_MODULES_SEGMENT) ||
						isParaglideGeneratedFile(filePath)
					) {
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
