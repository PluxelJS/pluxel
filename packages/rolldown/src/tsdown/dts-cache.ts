import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fdir } from 'fdir'
import { parseSync } from 'oxc-parser'
import picomatch from 'picomatch'
import type { Plugin } from 'rolldown'
import type { ResolvedConfig, UserConfig } from 'vite-plus/pack'
import { createJsonArtifactStore, isArtifactCacheDisabled } from '../cache/artifact-store'
import { readLiteralString, walkAst } from '../compiler/ast'
import { isParaglideGeneratedFile } from '../i18n/compiler'
import {
	loadEffectiveTsconfig,
	resolveTsconfigPath,
	type EffectiveTsconfig,
} from '../typescript/tsconfig'
import { flattenPlugins } from './plugins'

const DTS_CACHE_VERSION = 6
const CONTROL_DIR_PREFIX = 'control/'
const COMMAND_SDK_DTS_FILE = 'commands.d.mts'
const TRUSTED_TOOL_PLUGIN_NAMES = new Set(['vite-plus:external-dts-type-only'])
const DTS_FILE_RE = /\.d\.[cm]?ts(?:\.map)?$/
const TS_SOURCE_EXT_RE = /\.(?:[cm]?tsx?|[cm]?jsx?|json)$/i
const TS_CODE_TARGET_RE = /\.[cm]?tsx?$/i
const REFERENCE_PATH_RE = /\/\/\/\s*<reference\s+path\s*=\s*["']([^"']+)["']\s*\/>/g
const LOCKFILE_NAMES = [
	'pnpm-lock.yaml',
	'package-lock.json',
	'yarn.lock',
	'bun.lock',
	'bun.lockb',
] as const

interface CachedDtsPayload {
	extraInputs: Record<string, string>
	files: Record<string, string>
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
	/** Exact Pluxel-owned plugin objects installed by `pluginPackage()`. Any other plugin bypasses DTS caching. */
	ownedPlugins?: ReadonlySet<unknown>
	/** Declaration asset filenames owned by sibling plugins (for example `commands.d.mts`). */
	excludedDtsFiles?: readonly string[]
	/** Pre-resolution `config.deps` snapshot so static `alwaysBundle` patterns stay serializable after tsdown normalizes them to closures. */
	rawDeps?: UserConfig['deps']
}

const cachedLockfileHashes = new Map<
	string,
	{ mtimeMs: number; ctimeMs: number; size: number; ino: number; digest: string }
>()
const cachedToolVersionByRoot = new Map<string, string>()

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

function readPackageVersionFrom(basePath: string, specifier: string): string | undefined {
	try {
		const req = createRequire(basePath)
		try {
			const pkgJsonPath = req.resolve(`${specifier}/package.json`)
			const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { version?: unknown }
			return typeof parsed.version === 'string' ? parsed.version : 'unknown'
		} catch {
			return findNearestPackageVersion(req.resolve(specifier))
		}
	} catch {
		return undefined
	}
}

function toolVersionsFingerprint(packageJsonPath: string): string {
	const cached = cachedToolVersionByRoot.get(packageJsonPath)
	if (cached !== undefined) return cached
	const readVersion = (specifier: string): string =>
		readPackageVersionFrom(packageJsonPath, specifier) ??
		readPackageVersionFrom(import.meta.url, specifier) ??
		'absent'
	const fingerprint = JSON.stringify({
		typescript: readVersion('typescript'),
		vitePlus: readVersion('vite-plus'),
	})
	cachedToolVersionByRoot.set(packageJsonPath, fingerprint)
	return fingerprint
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

function isInsideNodeModules(targetPath: string, referenceRoot: string): boolean {
	const targetParts = toPosix(resolve(targetPath)).split('/')
	const refParts = toPosix(resolve(referenceRoot)).split('/')
	let common = 0
	while (
		common < targetParts.length &&
		common < refParts.length &&
		targetParts[common] === refParts[common]
	) {
		common++
	}
	return targetParts.slice(common).includes('node_modules')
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

function mergeDtsCompilerOptions(
	tsconfig: EffectiveTsconfig,
	resolvedDts: ResolvedConfig['dts'],
): EffectiveTsconfig {
	if (!resolvedDts || typeof resolvedDts !== 'object' || !resolvedDts.compilerOptions) {
		return tsconfig
	}
	const override = resolvedDts.compilerOptions as Record<string, unknown>
	const compilerOptions = { ...tsconfig.compilerOptions, ...override }
	const baseUrl =
		typeof override.baseUrl === 'string'
			? resolve(tsconfig.configDir, override.baseUrl)
			: tsconfig.baseUrl
	let paths = tsconfig.paths
	if (override.paths && typeof override.paths === 'object' && !Array.isArray(override.paths)) {
		const entries: Record<string, string[]> = {}
		for (const [pattern, targets] of Object.entries(override.paths as Record<string, unknown>)) {
			if (!Array.isArray(targets)) continue
			entries[pattern] = targets.filter((item): item is string => typeof item === 'string')
		}
		paths = { baseDir: tsconfig.configDir, entries }
	}
	const typeRoots = Array.isArray(override.typeRoots)
		? override.typeRoots
				.filter((item): item is string => typeof item === 'string')
				.map((entry) => resolve(tsconfig.configDir, entry))
		: tsconfig.typeRoots
	return {
		...tsconfig,
		compilerOptions,
		baseUrl,
		paths,
		typeRoots,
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
	const isAbs = isAbsolute(trimmed) || /^[a-zA-Z]:\//.test(trimmed)
	const segments = trimmed.split('/').filter((segment, index) => segment.length > 0 || index === 0)
	const wildcardIndex = segments.findIndex((segment) => /[*?]/.test(segment))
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
			matchers.push(picomatch([tail, `${tail}/**`], { dot: true }))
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

function extractSourceImportSpecifiers(filePath: string, code: string): string[] {
	const parsed = parseSync(filePath, code)
	const specifiers = new Set<string>()
	for (const item of parsed.module.staticImports) {
		specifiers.add(item.moduleRequest.value)
	}
	for (const item of parsed.module.staticExports) {
		for (const entry of item.entries) {
			const value = entry.moduleRequest?.value
			if (value) specifiers.add(value)
		}
	}
	if (code.includes('import(') || code.includes('require(')) {
		walkAst(parsed.program, (node) => {
			if (node.type === 'TSImportType' || node.type === 'ImportExpression') {
				const value = readLiteralString(node.source)
				if (value) specifiers.add(value)
				return
			}
			if (node.type === 'TSImportEqualsDeclaration') {
				const ref = node.moduleReference as { type?: unknown; expression?: unknown } | undefined
				if (ref?.type === 'TSExternalModuleReference') {
					const value = readLiteralString(ref.expression)
					if (value) specifiers.add(value)
				}
			}
		})
	}
	if (code.includes('<reference')) {
		for (const match of code.matchAll(REFERENCE_PATH_RE)) {
			const target = match[1]
			if (target) specifiers.add(target.startsWith('.') ? target : `./${target}`)
		}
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

function resolveTsconfigPathTargets(specifier: string, tsconfig: EffectiveTsconfig): string[] {
	const clean = specifier.split(/[?#]/, 1)[0]!
	const resolvedTargets: string[] = []
	if (tsconfig.paths) {
		const baseDir = tsconfig.baseUrl ?? tsconfig.paths.baseDir
		for (const [pattern, targets] of Object.entries(tsconfig.paths.entries)) {
			const starIndex = pattern.indexOf('*')
			if (starIndex === -1) {
				if (clean !== pattern) continue
				for (const target of targets) {
					const found = resolveLocalModulePath(baseDir, target)
					if (found) resolvedTargets.push(found)
				}
			} else {
				const prefix = pattern.slice(0, starIndex)
				const suffix = pattern.slice(starIndex + 1)
				if (
					clean.length < prefix.length + suffix.length ||
					!clean.startsWith(prefix) ||
					!clean.endsWith(suffix)
				) {
					continue
				}
				const wildcard = clean.slice(prefix.length, clean.length - suffix.length)
				for (const target of targets) {
					const substituted = target.replace('*', () => wildcard)
					const found = resolveLocalModulePath(baseDir, substituted)
					if (found) resolvedTargets.push(found)
				}
			}
		}
	}
	if (tsconfig.baseUrl && !clean.startsWith('.')) {
		const found = resolveLocalModulePath(tsconfig.baseUrl, clean)
		if (found) resolvedTargets.push(found)
	}
	return resolvedTargets
}

function resolvePackageImportsTargets(
	specifier: string,
	root: string,
	importsField: unknown,
): string[] {
	if (!specifier.startsWith('#') || !importsField || typeof importsField !== 'object') return []
	const clean = specifier.split(/[?#]/, 1)[0]!
	const found: string[] = []
	for (const [pattern, entry] of Object.entries(importsField as Record<string, unknown>)) {
		const rawTargets = new Set<string>()
		collectAllStringTargets(entry, rawTargets)
		const starIndex = pattern.indexOf('*')
		if (starIndex === -1) {
			if (clean !== pattern) continue
			for (const target of rawTargets) {
				if (!target.startsWith('.')) continue
				const resolved = resolveLocalModulePath(root, target)
				if (resolved) found.push(resolved)
			}
		} else {
			const prefix = pattern.slice(0, starIndex)
			const suffix = pattern.slice(starIndex + 1)
			if (
				clean.length < prefix.length + suffix.length ||
				!clean.startsWith(prefix) ||
				!clean.endsWith(suffix)
			) {
				continue
			}
			const wildcard = clean.slice(prefix.length, clean.length - suffix.length)
			for (const target of rawTargets) {
				if (!target.startsWith('.')) continue
				const resolved = resolveLocalModulePath(
					root,
					target.replaceAll('*', () => wildcard),
				)
				if (resolved) found.push(resolved)
			}
		}
	}
	return found
}

function parseBarePackageSpecifier(
	specifier: string,
): { pkgName: string; subpath: string } | undefined {
	const clean = specifier.split(/[?#]/, 1)[0]!
	if (!clean || clean.startsWith('.') || clean.startsWith('#') || clean.startsWith('/')) {
		return undefined
	}
	if (clean.startsWith('node:') || clean.startsWith('virtual:')) return undefined
	const parts = clean.split('/')
	if (clean.startsWith('@')) {
		if (parts.length < 2) return undefined
		const pkgName = `${parts[0]}/${parts[1]}`
		const rest = parts.slice(2).join('/')
		return { pkgName, subpath: rest ? `./${rest}` : '.' }
	}
	const pkgName = parts[0]!
	const rest = parts.slice(1).join('/')
	return { pkgName, subpath: rest ? `./${rest}` : '.' }
}

function recordBareSpecifier(
	target: Map<string, Set<string>>,
	specifier: string,
): { pkgName: string; subpath: string } | undefined {
	const parsed = parseBarePackageSpecifier(specifier)
	if (!parsed) return undefined
	let subpaths = target.get(parsed.pkgName)
	if (!subpaths) {
		subpaths = new Set<string>()
		target.set(parsed.pkgName, subpaths)
	}
	subpaths.add(parsed.subpath)
	return parsed
}

async function hashSourceClosure(
	initialFiles: readonly string[],
	root: string,
	outDir: string,
	tsconfig?: EffectiveTsconfig,
	pkgImports?: unknown,
): Promise<
	| {
			sourceSet: Set<string>
			sourceDigests: Array<[string, string]>
			bareSpecifiers: Map<string, Set<string>>
	  }
	| undefined
> {
	const resolvedRoot = resolve(root)
	const resolvedOutDir = resolve(outDir)
	const visited = new Set<string>(initialFiles)
	const digests = new Map<string, string>()
	const bareSpecifiers = new Map<string, Set<string>>()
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
			const specifiers = extractSourceImportSpecifiers(filePath, content.toString('utf8'))
			const fromDir = dirname(filePath)
			for (const specifier of specifiers) {
				const targets: string[] = []
				if (specifier.startsWith('.')) {
					const local = resolveLocalModulePath(fromDir, specifier)
					if (local) targets.push(local)
				} else if (specifier.startsWith('#')) {
					const pkgTargets = resolvePackageImportsTargets(specifier, resolvedRoot, pkgImports)
					if (pkgTargets.length > 0) targets.push(...pkgTargets)
					else if (tsconfig) targets.push(...resolveTsconfigPathTargets(specifier, tsconfig))
				} else {
					recordBareSpecifier(bareSpecifiers, specifier)
					if (tsconfig) targets.push(...resolveTsconfigPathTargets(specifier, tsconfig))
				}
				for (const target of targets) {
					if (visited.has(target)) continue
					if (isInsideNodeModules(target, resolvedRoot) || isWithinDir(resolvedOutDir, target)) {
						continue
					}
					visited.add(target)
					nextFrontier.push(target)
				}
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
	return { sourceSet: visited, sourceDigests, bareSpecifiers }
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

function collectConditionalExportTargets(
	value: unknown,
	activeConditions: ReadonlySet<string>,
	out: Set<string>,
): void {
	if (typeof value === 'string') {
		out.add(value)
		return
	}
	if (!value || typeof value !== 'object') return
	if (Array.isArray(value)) {
		for (const item of value) collectConditionalExportTargets(item, activeConditions, out)
		return
	}
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		// Subpath keys start with '.'; condition keys are filtered to the active tsconfig condition set.
		if (!key.startsWith('.') && !activeConditions.has(key)) continue
		collectConditionalExportTargets(entry, activeConditions, out)
	}
}

function activeTsconfigExportConditions(tsconfig: EffectiveTsconfig): ReadonlySet<string> {
	const custom = Array.isArray(tsconfig.compilerOptions.customConditions)
		? tsconfig.compilerOptions.customConditions.filter(
				(item): item is string => typeof item === 'string',
			)
		: []
	return new Set([
		'types',
		'typings',
		'import',
		'require',
		'node',
		'module',
		'browser',
		'worker',
		'default',
		...custom,
	])
}

function resolveConcreteWorkspaceTarget(depDir: string, cleaned: string): string | undefined {
	const candidate = resolve(depDir, cleaned)
	if (TS_CODE_TARGET_RE.test(cleaned) || DTS_FILE_RE.test(cleaned)) {
		return isRegularFile(candidate) ? candidate : undefined
	}
	if (/\.mjs$/i.test(cleaned)) {
		const stem = candidate.slice(0, -4)
		for (const ext of ['.d.mts', '.d.ts']) {
			if (isRegularFile(`${stem}${ext}`)) return `${stem}${ext}`
		}
		return undefined
	}
	if (/\.cjs$/i.test(cleaned)) {
		const stem = candidate.slice(0, -4)
		for (const ext of ['.d.cts', '.d.ts']) {
			if (isRegularFile(`${stem}${ext}`)) return `${stem}${ext}`
		}
		return undefined
	}
	if (/\.jsx?$/i.test(cleaned)) {
		const stem = candidate.replace(/\.jsx?$/i, '')
		if (isRegularFile(`${stem}.d.ts`)) return `${stem}.d.ts`
		return undefined
	}
	return undefined
}

function collectSubpathExportTargets(
	exportsField: unknown,
	subpaths: readonly string[],
	activeConditions: ReadonlySet<string>,
	out: Set<string>,
): void {
	if (!exportsField) return
	if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
		if (subpaths.includes('.')) {
			collectConditionalExportTargets(exportsField, activeConditions, out)
		}
		return
	}
	if (typeof exportsField !== 'object') return
	const record = exportsField as Record<string, unknown>
	const keys = Object.keys(record)
	const hasSubpathKeys = keys.some((key) => key.startsWith('.'))
	if (!hasSubpathKeys) {
		if (subpaths.includes('.')) {
			collectConditionalExportTargets(record, activeConditions, out)
		}
		return
	}
	const wildcardKeys = keys.filter((key) => key.startsWith('.') && key.includes('*'))
	for (const subpath of subpaths) {
		if (Object.hasOwn(record, subpath)) {
			collectConditionalExportTargets(record[subpath], activeConditions, out)
			continue
		}
		for (const pattern of wildcardKeys) {
			const starIndex = pattern.indexOf('*')
			const prefix = pattern.slice(0, starIndex)
			const suffix = pattern.slice(starIndex + 1)
			if (
				subpath.length < prefix.length + suffix.length ||
				!subpath.startsWith(prefix) ||
				!subpath.endsWith(suffix)
			) {
				continue
			}
			const wildcard = subpath.slice(prefix.length, subpath.length - suffix.length)
			const rawTargets = new Set<string>()
			collectConditionalExportTargets(record[pattern], activeConditions, rawTargets)
			for (const target of rawTargets) {
				out.add(target.replaceAll('*', () => wildcard))
			}
		}
	}
}

async function hashWorkspacePackageTypes(
	depDir: string,
	depPkg: Record<string, unknown>,
	activeConditions: ReadonlySet<string>,
	subpaths: readonly string[],
): Promise<
	| {
			files: Array<[string, string]>
			bareSpecifiers: Map<string, Set<string>>
	  }
	| undefined
> {
	const selectedSubpaths = subpaths.length > 0 ? subpaths : ['.']
	const targets = new Set<string>()
	collectSubpathExportTargets(depPkg.exports, selectedSubpaths, activeConditions, targets)
	if (selectedSubpaths.includes('.')) {
		if (targets.size === 0 || !depPkg.exports) {
			collectAllStringTargets(depPkg.typesVersions, targets)
			for (const field of ['types', 'typings', 'main', 'module'] as const) {
				if (typeof depPkg[field] === 'string') targets.add(depPkg[field])
			}
		}
	}

	const dirModes = new Map<string, 'dts' | 'source'>()
	const exactFiles = new Set<string>()
	for (const rawTarget of targets) {
		const cleaned = toPosix(rawTarget).replace(/^\.\//, '')
		if (!cleaned || cleaned.startsWith('..') || cleaned === 'package.json') continue
		const segments = cleaned.split('/').filter(Boolean)
		if (segments.length === 0) continue
		// Resolve concrete file exports directly without crawling sibling dist/ subdirs.
		if (!/[*?[]/.test(cleaned)) {
			const exact = resolveConcreteWorkspaceTarget(depDir, cleaned)
			if (exact) exactFiles.add(exact)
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

	if (
		exactFiles.size === 0 &&
		dirModes.size === 0 &&
		!depPkg.exports &&
		isDirectoryPath(resolve(depDir, 'dist'))
	) {
		dirModes.set('dist', 'dts')
	}

	const hashedFiles = new Map<string, string>()
	const discoveredBareSpecifiers = new Map<string, Set<string>>()
	const scanDir = async (subDir: string, mode: 'dts' | 'source'): Promise<boolean> => {
		const targetDir = resolve(depDir, subDir)
		if (!isDirectoryPath(targetDir)) return true
		const files = await new fdir()
			.withFullPaths()
			.exclude(
				(dirName) =>
					dirName === 'node_modules' ||
					dirName === '.git' ||
					dirName === '.pluxel' ||
					dirName === 'public' ||
					dirName === 'workbench' ||
					dirName === '@mf-types' ||
					dirName === 'assets',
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
				file,
				rel: toPosix(relative(depDir, file)),
				content: await readFile(file).catch((): undefined => undefined),
			})),
		)
		for (const { file, rel, content } of results) {
			if (content === undefined) return false
			hashedFiles.set(rel, sha256(content))
			if (!file.endsWith('.json') && TS_SOURCE_EXT_RE.test(file)) {
				for (const specifier of extractSourceImportSpecifiers(file, content.toString('utf8'))) {
					recordBareSpecifier(discoveredBareSpecifiers, specifier)
				}
			}
		}
		return true
	}

	for (const [subDir, mode] of [...dirModes.entries()].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		if (!(await scanDir(subDir, mode))) return undefined
	}

	const existingExactFiles = [...exactFiles].sort()
	if (existingExactFiles.length > 0) {
		const closure = await hashSourceClosure(
			existingExactFiles,
			depDir,
			resolve(depDir, '.pluxel'),
			undefined,
			depPkg.imports,
		)
		if (!closure) return undefined
		for (const [rel, digest] of closure.sourceDigests) {
			hashedFiles.set(rel, digest)
		}
		for (const [pkgName, pkgSubpaths] of closure.bareSpecifiers) {
			let set = discoveredBareSpecifiers.get(pkgName)
			if (!set) {
				set = new Set<string>()
				discoveredBareSpecifiers.set(pkgName, set)
			}
			for (const subpath of pkgSubpaths) set.add(subpath)
		}
	}

	if (
		hashedFiles.size === 0 &&
		!depPkg.exports &&
		!dirModes.has('src') &&
		isDirectoryPath(resolve(depDir, 'src'))
	) {
		if (!(await scanDir('src', 'source'))) return undefined
	}

	return {
		files: [...hashedFiles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		bareSpecifiers: discoveredBareSpecifiers,
	}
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
	referencedDevPackages?: ReadonlySet<string>,
): string[] {
	const runtimeFields = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const
	const names = new Set<string>()
	for (const field of runtimeFields) {
		const record = pkg[field]
		if (!record || typeof record !== 'object') continue
		for (const name of Object.keys(record as Record<string, unknown>)) names.add(name)
	}
	if (includeDev) {
		const devRecord = pkg.devDependencies
		if (devRecord && typeof devRecord === 'object') {
			for (const name of Object.keys(devRecord as Record<string, unknown>)) {
				if (
					!referencedDevPackages ||
					referencedDevPackages.has(name) ||
					name.startsWith('@types/')
				) {
					names.add(name)
				}
			}
		}
	}
	return [...names].sort()
}

async function collectLockfileFingerprint(root: string): Promise<Array<[string, string]>> {
	let current = resolve(root)
	for (let depth = 0; depth < 12; depth++) {
		const found: Array<{ file: string; info: Stats }> = []
		for (const name of LOCKFILE_NAMES) {
			const file = resolve(current, name)
			try {
				const info = statSync(file)
				if (info.isFile()) found.push({ file, info })
			} catch {
				// Not present at this ancestor level.
			}
		}
		if (found.length > 0) {
			const out: Array<[string, string]> = []
			for (const { file, info } of found) {
				const cached = cachedLockfileHashes.get(file)
				let digest: string
				if (
					cached &&
					cached.mtimeMs === info.mtimeMs &&
					cached.ctimeMs === info.ctimeMs &&
					cached.size === info.size &&
					cached.ino === info.ino
				) {
					digest = cached.digest
				} else {
					const content = await readFile(file)
					digest = sha256(content)
					cachedLockfileHashes.set(file, {
						mtimeMs: info.mtimeMs,
						ctimeMs: info.ctimeMs,
						size: info.size,
						ino: info.ino,
						digest,
					})
				}
				out.push([toPosix(relative(root, file)), digest])
			}
			return out
		}
		const parent = dirname(current)
		if (parent === current) break
		current = parent
	}
	return []
}

async function collectAmbientTypesFingerprint(
	root: string,
	tsconfig: EffectiveTsconfig,
): Promise<Array<unknown>> {
	const explicitTypes = Array.isArray(tsconfig.compilerOptions.types)
		? new Set(
				tsconfig.compilerOptions.types.filter((item): item is string => typeof item === 'string'),
			)
		: undefined
	if (explicitTypes && explicitTypes.size === 0) return []

	const roots: string[] = []
	if (tsconfig.typeRoots) {
		for (const dir of tsconfig.typeRoots) {
			if (isDirectoryPath(dir)) roots.push(dir)
		}
	} else {
		let current = tsconfig.configDir
		for (let depth = 0; depth < 12; depth++) {
			const candidate = resolve(current, 'node_modules', '@types')
			if (isDirectoryPath(candidate)) roots.push(candidate)
			const parent = dirname(current)
			if (parent === current) break
			current = parent
		}
	}

	const entries: Array<unknown> = []
	for (const typeRoot of roots) {
		const dirents = await readdir(typeRoot, { withFileTypes: true }).catch((): never[] => [])
		const names = dirents
			.filter(
				(entry) =>
					!entry.name.startsWith('.') &&
					(entry.isDirectory() || entry.isSymbolicLink()) &&
					(!explicitTypes || explicitTypes.has(entry.name)),
			)
			.map((entry) => entry.name)
			.sort()
		const inspected = await Promise.all(
			names.map(async (name) => {
				const entryDir = resolve(typeRoot, name)
				let realDir = entryDir
				try {
					realDir = realpathSync(entryDir)
				} catch {
					return [name, 'missing'] as const
				}
				const pkgPath = resolve(realDir, 'package.json')
				const pkgRaw = await readFile(pkgPath).catch((): undefined => undefined)
				if (pkgRaw !== undefined && isInsideNodeModules(realDir, root)) {
					return [name, realDir, sha256(pkgRaw)] as const
				}
				if (!isDirectoryPath(realDir)) return [name, realDir, 'non-dir'] as const
				const crawledFiles = await new fdir()
					.withFullPaths()
					.exclude((dirName) => dirName === 'node_modules' || dirName === '.git')
					.crawl(realDir)
					.withPromise()
				const dtsFiles = crawledFiles
					.map((file) => resolve(file))
					.filter((file) => DTS_FILE_RE.test(file) && !file.endsWith('.map'))
					.sort()
				const digests = await Promise.all(
					dtsFiles.map(async (file) => {
						const content = await readFile(file).catch((): undefined => undefined)
						return [
							toPosix(relative(realDir, file)),
							content ? sha256(content) : 'missing',
						] as const
					}),
				)
				return [name, realDir, pkgRaw ? sha256(pkgRaw) : null, digests] as const
			}),
		)
		entries.push([toPosix(relative(root, typeRoot)), inspected])
	}
	return entries
}

async function collectDependencyFingerprint(
	root: string,
	rootPackageJsonPath: string,
	rootPkg: Record<string, unknown>,
	activeConditions: ReadonlySet<string>,
	referencedDevPackages: ReadonlySet<string>,
	initialBareSpecifiers: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Array<unknown> | undefined> {
	const visitedRealPkgPaths = new Set<string>()
	try {
		visitedRealPkgPaths.add(realpathSync(rootPackageJsonPath))
	} catch {
		// Root package.json was already read; continue without realpath dedup for root.
	}

	const importedSubpaths = new Map<string, Set<string>>()
	const mergeSpecifiers = (source: ReadonlyMap<string, ReadonlySet<string>>): void => {
		for (const [pkgName, subpaths] of source) {
			let set = importedSubpaths.get(pkgName)
			if (!set) {
				set = new Set<string>()
				importedSubpaths.set(pkgName, set)
			}
			for (const subpath of subpaths) set.add(subpath)
		}
	}
	mergeSpecifiers(initialBareSpecifiers)

	const entries: Array<unknown> = []
	const workspaceStateByRealPkgPath = new Map<
		string,
		{
			depName: string
			realPkgPath: string
			depPkg: Record<string, unknown>
			hashedSubpaths: Set<string>
			files: Map<string, string>
			entryIndex: number
			pkgDigest: string
		}
	>()
	const workspaceByDepName = new Map<string, Set<string>>()
	const pendingSubpathWork: Array<{ realPkgPath: string; subpaths: string[] }> = []

	const queue: Array<{
		ownerPkgJsonPath: string
		pkg: Record<string, unknown>
		includeDev: boolean
	}> = [{ ownerPkgJsonPath: rootPackageJsonPath, pkg: rootPkg, includeDev: true }]

	const scheduleNewSubpaths = (discovered: ReadonlyMap<string, ReadonlySet<string>>): void => {
		mergeSpecifiers(discovered)
		for (const [pkgName, subpaths] of discovered) {
			const realPaths = workspaceByDepName.get(pkgName)
			if (!realPaths) continue
			for (const realPkgPath of realPaths) {
				const state = workspaceStateByRealPkgPath.get(realPkgPath)
				if (!state) continue
				const missing = [...subpaths].filter((subpath) => !state.hashedSubpaths.has(subpath)).sort()
				if (missing.length > 0) {
					for (const subpath of missing) state.hashedSubpaths.add(subpath)
					pendingSubpathWork.push({ realPkgPath, subpaths: missing })
				}
			}
		}
	}

	while (queue.length > 0 || pendingSubpathWork.length > 0) {
		while (pendingSubpathWork.length > 0) {
			const work = pendingSubpathWork.shift()!
			const state = workspaceStateByRealPkgPath.get(work.realPkgPath)
			if (!state) continue
			const extra = await hashWorkspacePackageTypes(
				dirname(state.realPkgPath),
				state.depPkg,
				activeConditions,
				work.subpaths,
			)
			if (!extra) return undefined
			for (const [rel, digest] of extra.files) state.files.set(rel, digest)
			entries[state.entryIndex] = [
				state.depName,
				state.realPkgPath,
				state.pkgDigest,
				[...state.files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
			]
			scheduleNewSubpaths(extra.bareSpecifiers)
		}
		if (queue.length === 0) break
		const current = queue.shift()!
		const depNames = collectDeclaredDependencyNames(
			current.pkg,
			current.includeDev,
			current.includeDev ? referencedDevPackages : undefined,
		)
		const toInspect: Array<{ depName: string; realPkgPath: string }> = []

		for (const depName of depNames) {
			const resolvedPkgPath =
				resolveDependencyPackageJson(current.ownerPkgJsonPath, depName) ??
				(current.ownerPkgJsonPath !== rootPackageJsonPath
					? resolveDependencyPackageJson(rootPackageJsonPath, depName)
					: undefined)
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
				if (isInsideNodeModules(realPkgPath, root)) {
					return { entry: [depName, realPkgPath, pkgDigest] as unknown }
				}
				let depPkg: Record<string, unknown> = {}
				try {
					depPkg = JSON.parse(raw) as Record<string, unknown>
				} catch {
					// Keep pkgDigest as change signal.
				}
				const initialSubpaths = [...(importedSubpaths.get(depName) ?? ['.'])].sort()
				const workspaceTypes = await hashWorkspacePackageTypes(
					dirname(realPkgPath),
					depPkg,
					activeConditions,
					initialSubpaths,
				)
				if (workspaceTypes === undefined) return undefined
				return {
					depName,
					realPkgPath,
					pkgDigest,
					depPkg,
					initialSubpaths,
					workspaceTypes,
					entry: [depName, realPkgPath, pkgDigest, workspaceTypes.files] as unknown,
					next: { ownerPkgJsonPath: realPkgPath, pkg: depPkg, includeDev: false },
				}
			}),
		)

		for (const item of inspected) {
			if (item === undefined) return undefined
			const entryIndex = entries.length
			entries.push(item.entry)
			if (item.next) {
				const files = new Map<string, string>(item.workspaceTypes.files)
				workspaceStateByRealPkgPath.set(item.realPkgPath, {
					depName: item.depName,
					realPkgPath: item.realPkgPath,
					depPkg: item.depPkg,
					hashedSubpaths: new Set(item.initialSubpaths),
					files,
					entryIndex,
					pkgDigest: item.pkgDigest,
				})
				let known = workspaceByDepName.get(item.depName)
				if (!known) {
					known = new Set<string>()
					workspaceByDepName.set(item.depName, known)
				}
				known.add(item.realPkgPath)
				scheduleNewSubpaths(item.workspaceTypes.bareSpecifiers)
				queue.push(item.next)
			}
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

async function hasCustomUserPlugins(
	resolved: ResolvedConfig,
	ownedPlugins?: ReadonlySet<unknown>,
): Promise<boolean> {
	if ((resolved as { fromVite?: unknown }).fromVite) return true
	if (!resolved.plugins) return false
	const plugins = await flattenPlugins(resolved.plugins)
	if (plugins.length === 0) return false
	if (!ownedPlugins) {
		return plugins.some((plugin) => {
			if (!plugin || typeof plugin !== 'object' || !('name' in plugin)) return true
			const name = (plugin as { name?: unknown }).name
			return (
				typeof name !== 'string' ||
				(!name.startsWith('pluxel:') && !TRUSTED_TOOL_PLUGIN_NAMES.has(name))
			)
		})
	}
	return plugins.some((plugin) => {
		if (ownedPlugins.has(plugin)) return false
		if (
			plugin &&
			typeof plugin === 'object' &&
			'name' in plugin &&
			typeof (plugin as { name?: unknown }).name === 'string' &&
			TRUSTED_TOOL_PLUGIN_NAMES.has((plugin as { name: string }).name)
		) {
			return false
		}
		return true
	})
}

async function isCacheableBuild(
	root: string,
	resolved: ResolvedConfig,
	ownedPlugins?: ReadonlySet<unknown>,
	rawDeps?: UserConfig['deps'],
): Promise<{ ok: true; options: unknown } | { ok: false }> {
	if (isArtifactCacheDisabled()) return { ok: false }
	if (resolved.watch) return { ok: false }
	if (resolved.format !== 'es') return { ok: false }
	if (typeof resolved.outExtensions === 'function') return { ok: false }
	if (await hasCustomUserPlugins(resolved, ownedPlugins)) return { ok: false }
	const dtsOption = extractSerializableDtsOptions(resolved.dts)
	if (!dtsOption.ok) return { ok: false }

	const serializableDeps =
		rawDeps !== undefined && isPlainSerializable(rawDeps) ? rawDeps : resolved.deps
	const optionsPayload = {
		dts: dtsOption.value,
		deps: serializableDeps,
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
		target: resolved.target,
		define: resolved.define,
		env: resolved.env,
		nodeProtocol: resolved.nodeProtocol,
		shims: resolved.shims,
		globalName: resolved.globalName,
		css: resolved.css,
		cwd: typeof resolved.cwd === 'string' ? toPosix(relative(root, resolved.cwd)) : undefined,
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
	return resolveTsconfigPath(resolved.cwd ?? root, selected)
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
	const { packageJsonPath, resolved, ownedPlugins, rawDeps } = options
	const root = (() => {
		const abs = resolve(options.root)
		try {
			return realpathSync(abs)
		} catch {
			return abs
		}
	})()
	const cacheable = await isCacheableBuild(root, resolved, ownedPlugins, rawDeps)
	if (!cacheable.ok) return undefined

	const tsconfigPath = resolveDtsTsconfigPath(root, resolved)
	if (!tsconfigPath) return undefined
	const baseTsconfig = await loadEffectiveTsconfig(tsconfigPath)
	if (!baseTsconfig) return undefined
	if (baseTsconfig.hasReferences) return undefined
	const tsconfig = mergeDtsCompilerOptions(baseTsconfig, resolved.dts)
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

	const activeConditions = activeTsconfigExportConditions(tsconfig)
	const [sourceClosure, lockfileFingerprint, ambientTypesFingerprint] = await Promise.all([
		hashSourceClosure(initialSourceFiles, root, resolved.outDir, tsconfig, pkg.imports),
		collectLockfileFingerprint(root),
		collectAmbientTypesFingerprint(root, tsconfig),
	])
	if (!sourceClosure) return undefined
	const referencedDevPackages = new Set(sourceClosure.bareSpecifiers.keys())
	if (Array.isArray(tsconfig.compilerOptions.types)) {
		for (const item of tsconfig.compilerOptions.types) {
			if (typeof item === 'string') {
				referencedDevPackages.add(item)
				referencedDevPackages.add(`@types/${item}`)
			}
		}
	}
	const dependencyFingerprint = await collectDependencyFingerprint(
		root,
		packageJsonPath,
		pkg,
		activeConditions,
		referencedDevPackages,
		sourceClosure.bareSpecifiers,
	)
	if (!dependencyFingerprint) return undefined
	const { sourceSet, sourceDigests } = sourceClosure
	const canonicalSourceSet = new Set<string>(sourceSet)
	for (const filePath of sourceSet) {
		try {
			canonicalSourceSet.add(realpathSync(filePath))
		} catch {
			// Keep lexical path.
		}
	}

	const cacheKey = sha256(
		JSON.stringify({
			version: DTS_CACHE_VERSION,
			tools: toolVersionsFingerprint(packageJsonPath),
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
			lockfileFingerprint,
			ambientTypesFingerprint,
		}),
	)

	const cacheDir = options.cacheDir ?? resolve(root, '.pluxel/plugin-artifacts/dts')
	const controlPrefix = options.controlDirectory
		? `${options.controlDirectory.replaceAll(/^\/+|\/+$/g, '')}/`
		: CONTROL_DIR_PREFIX
	const excludedFiles = new Set<string>([
		COMMAND_SDK_DTS_FILE,
		...(options.excludedDtsFiles ?? []).map((name) => toPosix(name).replace(/^\/+/, '')),
	])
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
					if (excludedFiles.has(fileName) || fileName.startsWith(controlPrefix)) continue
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
						canonicalSourceSet.has(filePath) ||
						isInsideNodeModules(filePath, root) ||
						isParaglideGeneratedFile(filePath) ||
						!isRegularFile(filePath)
					) {
						continue
					}
					extraInputPaths.add(filePath)
				}
				for (const item of Object.values(bundle)) {
					const normalizedName = toPosix(item.fileName)
					if (!DTS_FILE_RE.test(normalizedName)) continue
					if (normalizedName.startsWith(controlPrefix) || excludedFiles.has(normalizedName)) {
						continue
					}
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
				if (content === undefined) return
				extraInputs[filePath] = sha256(content)
			}
			await writeCachedDtsPayload(cacheDir, cacheKey, {
				extraInputs,
				files: capturedFiles,
			})
		},
	}
}
