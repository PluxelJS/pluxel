import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, extname, parse, resolve } from 'node:path'
import { importPackageName } from '@pluxel/host/internal'
import { normalizePath, parseSync } from 'vite'

export type HostModuleDecision = Readonly<{
	resolvedPath: string
	format: 'module' | 'commonjs'
	reason: 'native' | 'commonjs' | 'third-party'
}>

export type HostModuleClassifierOptions = Readonly<{
	protectedPackages?: ReadonlySet<string>
}>

type PackageManifest = {
	name?: unknown
	type?: unknown
	main?: unknown
	module?: unknown
	exports?: unknown
	napi?: unknown
	binary?: unknown
	gypfile?: unknown
	pluxel?: unknown
	dependencies?: unknown
	optionalDependencies?: unknown
	peerDependencies?: unknown
}

type ManifestRecord = Readonly<{
	root: string
	path: string
	name: string | null
	manifest: PackageManifest
}>

type PackageInfo = Readonly<{
	nearest: ManifestRecord
	owner: ManifestRecord
}>

const CACHE_LIMIT = 2_000
const MAX_TRANSITIVE_PACKAGES = 128

/** Classify only physical files already selected by Vite; this owns no resolver. */
export function createHostModuleClassifier(options: HostModuleClassifierOptions = {}) {
	const protectedPackages = options.protectedPackages
	const fileCache = new Map<string, Promise<HostModuleDecision | null>>()
	const packageCache = new Map<string, Promise<PackageInfo | null>>()
	const manifestCache = new Map<string, Promise<ManifestRecord | null>>()
	const eligibilityCache = new Map<string, Promise<boolean>>()

	function isProtectedName(name: string): boolean {
		return (
			name.startsWith('@pluxel/') || name === 'capnweb' || Boolean(protectedPackages?.has(name))
		)
	}

	function readManifestCached(manifestPath: string): Promise<ManifestRecord | null> {
		return cached(manifestCache, manifestPath, () => readPackageManifest(manifestPath))
	}

	async function checkThirdPartyEligibility(owner: ManifestRecord): Promise<boolean> {
		const canonicalOwnerRoot = normalizePath(await realpath(owner.root).catch(() => owner.root))
		if (!canonicalOwnerRoot.includes('/node_modules/')) return false
		if (!isDirectThirdPartyManifestEligible(owner.manifest, isProtectedName, true)) return false

		const visited = new Set<string>([canonicalOwnerRoot])
		// Traverse from canonical roots so pnpm symlinked packages resolve their own dependencies
		// inside their real .pnpm/<pkg>/node_modules directory rather than the caller's.
		const queue: ManifestRecord[] = [{ ...owner, root: canonicalOwnerRoot }]
		for (let index = 0; index < queue.length; index++) {
			const current = queue[index]!
			const depNames = [
				...manifestDependencyNames(current.manifest.dependencies),
				...manifestDependencyNames(current.manifest.optionalDependencies),
				...manifestDependencyNames(current.manifest.peerDependencies),
			]
			for (const depName of depNames) {
				if (isProtectedName(depName)) return false
				const depManifest = await resolveDependencyManifest(
					current.root,
					depName,
					readManifestCached,
				)
				if (!depManifest) continue
				const canonicalDepRoot = normalizePath(
					await realpath(depManifest.root).catch(() => depManifest.root),
				)
				// A dependency resolved outside node_modules points at workspace source and must stay in Vite.
				if (!canonicalDepRoot.includes('/node_modules/')) return false
				if (visited.has(canonicalDepRoot)) continue
				visited.add(canonicalDepRoot)
				if (visited.size > MAX_TRANSITIVE_PACKAGES) return false
				if (!isDirectThirdPartyManifestEligible(depManifest.manifest, isProtectedName, false))
					return false
				queue.push({ ...depManifest, root: canonicalDepRoot })
			}
		}
		return true
	}

	return {
		classifyFile(filePath: string): Promise<HostModuleDecision | null> {
			return cached(fileCache, filePath, async () => {
				const extension = extname(filePath).toLowerCase()
				const pkg = await cached(packageCache, dirname(filePath), () => findPackageInfo(filePath))
				const native =
					extension === '.node' ||
					isNativeManifest(pkg?.nearest.manifest) ||
					isNativeManifest(pkg?.owner.manifest)
				// Legacy bundler ESM sometimes lives in a package without type: module.
				const commonjs =
					extension === '.cjs' ||
					extension === '.cts' ||
					(extension === '.js' &&
						pkg?.nearest.manifest.type !== 'module' &&
						!parseSync(filePath, await readFile(filePath, 'utf8')).module.hasModuleSyntax)
				if (native || commonjs) {
					return {
						resolvedPath: filePath,
						format: inferFormat(filePath, pkg?.nearest.manifest),
						reason: native ? 'native' : 'commonjs',
					}
				}
				const nodeNativeEsm =
					extension === '.mjs' || (extension === '.js' && pkg?.nearest.manifest.type === 'module')
				if (!nodeNativeEsm || !pkg) return null
				const canonical = normalizePath(await realpath(filePath).catch(() => filePath))
				if (!canonical.includes('/node_modules/')) return null
				const eligible = await cached(eligibilityCache, pkg.owner.root, () =>
					checkThirdPartyEligibility(pkg.owner),
				)
				if (!eligible) return null
				// Guard against compiled Pluxel ABI or undeclared protected-package imports in entry files.
				if (await fileTouchesProtectedRuntime(filePath, isProtectedName)) return null
				return {
					resolvedPath: filePath,
					format: 'module',
					reason: 'third-party',
				}
			})
		},
		invalidateFile(filePath: string): void {
			fileCache.delete(filePath)
		},
		clear(): void {
			fileCache.clear()
			packageCache.clear()
			manifestCache.clear()
			eligibilityCache.clear()
		},
	}
}

async function fileTouchesProtectedRuntime(
	filePath: string,
	isProtectedName: (name: string) => boolean,
): Promise<boolean> {
	const source = await readFile(filePath, 'utf8')
	if (source.includes('__setPluginDefinition')) return true
	const { staticImports, staticExports, dynamicImports } = parseSync(filePath, source).module
	const isProtectedSpecifier = (specifier: string) =>
		!specifier.startsWith('.') &&
		!specifier.startsWith('/') &&
		!specifier.startsWith('node:') &&
		isProtectedName(importPackageName(specifier))
	for (const item of staticImports) {
		if (isProtectedSpecifier(item.moduleRequest.value)) return true
	}
	for (const item of staticExports) {
		for (const entry of item.entries) {
			if (entry.moduleRequest && isProtectedSpecifier(entry.moduleRequest.value)) return true
		}
	}
	for (const item of dynamicImports) {
		const raw = source.slice(item.moduleRequest.start, item.moduleRequest.end).trim()
		if (raw.length < 2) continue
		const quote = raw[0]
		if ((quote === "'" || quote === '"' || quote === '`') && raw.at(-1) === quote) {
			if (isProtectedSpecifier(raw.slice(1, -1))) return true
		}
	}
	return false
}

function isNativeManifest(manifest: PackageManifest | undefined): boolean {
	return Boolean(manifest?.napi) || Boolean(manifest?.binary) || manifest?.gypfile === true
}

function isDirectThirdPartyManifestEligible(
	manifest: PackageManifest,
	isProtectedName: (name: string) => boolean,
	checkEntryConditions: boolean,
): boolean {
	if (typeof manifest.name === 'string' && isProtectedName(manifest.name)) return false
	if (manifest.pluxel !== undefined) return false
	if (checkEntryConditions) {
		if (hasProtectedOrBundlerExportCondition(manifest.exports)) return false
		// Without exports, Vite prefers `module` over `main`; avoid externalizing a bundler-only entry.
		if (
			manifest.exports === undefined &&
			typeof manifest.module === 'string' &&
			typeof manifest.main === 'string' &&
			normalizeRelativeEntry(manifest.module) !== normalizeRelativeEntry(manifest.main)
		) {
			return false
		}
	} else if (hasPluxelExportCondition(manifest.exports)) {
		return false
	}
	for (const group of [
		manifest.dependencies,
		manifest.optionalDependencies,
		manifest.peerDependencies,
	]) {
		for (const dep of manifestDependencyNames(group)) {
			if (isProtectedName(dep)) return false
		}
	}
	return true
}

function normalizeRelativeEntry(value: string): string {
	return value.replace(/^\.\//, '')
}

function manifestDependencyNames(value: unknown): string[] {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return []
	return Object.keys(value)
}

function hasPluxelExportCondition(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false
	if (Array.isArray(value)) return value.some(hasPluxelExportCondition)
	for (const [key, nested] of Object.entries(value)) {
		if (key === '@pluxel/hmr' || key === '@pluxel/source') return true
		if (hasPluxelExportCondition(nested)) return true
	}
	return false
}

function hasProtectedOrBundlerExportCondition(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false
	if (Array.isArray(value)) return value.some(hasProtectedOrBundlerExportCondition)
	for (const [key, nested] of Object.entries(value)) {
		if (key === '@pluxel/hmr' || key === '@pluxel/source' || key === 'module') return true
		if (hasProtectedOrBundlerExportCondition(nested)) return true
	}
	return false
}

async function resolveDependencyManifest(
	fromRoot: string,
	packageName: string,
	readManifest: (path: string) => Promise<ManifestRecord | null>,
): Promise<ManifestRecord | null> {
	let current = fromRoot
	const filesystemRoot = parse(current).root
	for (;;) {
		if (basename(current) !== 'node_modules') {
			const candidate = resolve(current, 'node_modules', packageName, 'package.json')
			const record = await readManifest(candidate)
			if (record) return record
		}
		if (current === filesystemRoot) break
		const parent = dirname(current)
		if (parent === current) break
		current = parent
	}
	return null
}

async function readPackageManifest(
	manifestPath: string,
	subjectPath?: string,
): Promise<ManifestRecord | null> {
	let source: string
	try {
		source = await readFile(manifestPath, 'utf8')
	} catch (cause) {
		if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return null
		throw new Error(
			`Cannot read package manifest ${manifestPath}${subjectPath ? ` while classifying ${subjectPath}` : ''}`,
			{ cause },
		)
	}
	let manifest: unknown
	try {
		manifest = JSON.parse(source)
	} catch (cause) {
		throw new Error(
			`Invalid package manifest ${manifestPath}${subjectPath ? ` while classifying ${subjectPath}` : ''}`,
			{ cause },
		)
	}
	if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
		throw new Error(
			`Invalid package manifest ${manifestPath}${subjectPath ? ` while classifying ${subjectPath}` : ''}: expected a JSON object`,
		)
	}
	const packageManifest = manifest as PackageManifest
	return {
		root: dirname(manifestPath),
		path: manifestPath,
		name: typeof packageManifest.name === 'string' ? packageManifest.name : null,
		manifest: packageManifest,
	}
}

async function findPackageInfo(filePath: string): Promise<PackageInfo | null> {
	let current = dirname(filePath)
	const filesystemRoot = parse(current).root
	let nearest: ManifestRecord | null = null
	while (current !== filesystemRoot) {
		const manifestPath = resolve(current, 'package.json')
		const record = await readPackageManifest(manifestPath, filePath)
		if (record) {
			nearest ??= record
			if (isOwnerManifest(record.manifest)) return { nearest, owner: record }
		}
		const parent = dirname(current)
		if (parent === current) break
		// Never cross a node_modules boundary into an outer consumer manifest.
		if (normalizePath(parent).endsWith('/node_modules')) {
			return nearest ? { nearest, owner: nearest } : null
		}
		current = parent
	}
	return nearest ? { nearest, owner: nearest } : null
}

function isOwnerManifest(manifest: PackageManifest): boolean {
	return (
		typeof manifest.name === 'string' ||
		manifest.pluxel !== undefined ||
		manifest.exports !== undefined ||
		manifest.dependencies !== undefined ||
		manifest.peerDependencies !== undefined ||
		manifest.optionalDependencies !== undefined ||
		isNativeManifest(manifest)
	)
}

function inferFormat(
	resolvedPath: string,
	manifest: PackageManifest | undefined,
): 'module' | 'commonjs' {
	const extension = extname(resolvedPath).toLowerCase()
	if (extension === '.mjs' || extension === '.mts') return 'module'
	if (extension === '.cjs' || extension === '.cts' || extension === '.node') return 'commonjs'
	if (manifest?.type === 'module') return 'module'
	if (manifest?.type === 'commonjs') return 'commonjs'
	return 'commonjs'
}

function cached<K, V>(map: Map<K, Promise<V>>, key: K, create: () => Promise<V>): Promise<V> {
	const existing = map.get(key)
	if (existing) return existing
	const value = create()
	if (map.size >= CACHE_LIMIT) map.delete(map.keys().next().value!)
	map.set(key, value)
	return value
}
