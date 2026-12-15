import { lstatSync, readFileSync } from 'node:fs'
import { ResolverFactory } from 'oxc-resolver'
import { dirname, resolve } from 'pathe'
import { findInstalledPackageRoot, getRequestedPackageName } from './installed-package'

export interface OxcResolveOptions {
	conditionNames?: readonly string[]
	mainFields?: readonly string[] | string
	extensions?: readonly string[]
	extensionAlias?: Record<string, string[]>
	tsconfig?: 'auto' | false | { configFile: string; references?: 'auto' }
	preserveSymlinks?: boolean
	aliasFields?: readonly (string | string[])[]
	exportsFields?: readonly (string | string[])[]
	importsFields?: readonly (string | string[])[]
}

export interface OxcResolveResult {
	path: string
	packageJsonPath?: string
	moduleType?: string
}

type NativeResolveResult = {
	path?: string
	error?: string
	packageJsonPath?: string
	moduleType?: string
}

type NativeResolveOptions = {
	tsconfig?: 'auto' | { configFile: string; references?: 'auto' }
	conditionNames?: string[]
	mainFields?: string | string[]
	extensions?: string[]
	extensionAlias?: Record<string, string[]>
	symlinks?: boolean
	aliasFields?: (string | string[])[]
	exportsFields?: (string | string[])[]
	importsFields?: (string | string[])[]
	moduleType?: boolean
}

type OxcResolverFactory = {
	sync(directory: string, request: string): NativeResolveResult
	resolveFileSync(file: string, request: string): NativeResolveResult
}

const DEFAULT_CONDITIONS = ['import', 'module', 'browser', 'default'] as const
const DEFAULT_EXTENSIONS = [
	'.tsx',
	'.ts',
	'.jsx',
	'.js',
	'.mts',
	'.mjs',
	'.cts',
	'.cjs',
	'.json',
] as const

const resolverCache = new Map<string, OxcResolverFactory>()

/** Discard cached package metadata and resolutions after a producer republishes installed packages. */
export function clearOxcResolveCache(): void {
	resolverCache.clear()
}

export function resolveWithOxc(
	directory: string,
	request: string,
	options: OxcResolveOptions = {},
): OxcResolveResult | null {
	const importer = resolve(directory)
	const normalized = normalizeOxcOptions(options)
	const key = JSON.stringify(normalized)
	let resolver = resolverCache.get(key)
	if (!resolver) {
		resolver = createNativeResolver(normalized, importer, request)
		resolverCache.set(key, resolver)
	}
	return resolveRequest(resolver, importer, request, normalized)
}

/** Resolve from source files within one build. Drop this resolver when inputs change. */
export function createOxcFileResolver(
	options: OxcResolveOptions = {},
): (file: string, request: string) => OxcResolveResult | null {
	const normalized = normalizeOxcOptions(options)
	let resolver: OxcResolverFactory | undefined
	return (file, request) => {
		file = resolve(file)
		const importer = dirname(file)
		resolver ??= createNativeResolver(normalized, importer, request)
		return resolveRequest(resolver, importer, request, normalized, file)
	}
}

function resolveRequest(
	resolver: OxcResolverFactory,
	importer: string,
	request: string,
	options: NativeResolveOptions,
	file?: string,
): OxcResolveResult | null {
	let result: NativeResolveResult
	try {
		result = resolver.sync(importer, request)
		// The Node build checks installed packages before falling back to TS paths.
		// OXC needs the actual importing file for automatic tsconfig discovery.
		if (!result.path && file && options.tsconfig === 'auto')
			result = resolver.resolveFileSync(file, request)
	} catch (cause) {
		throw new Error(
			`OXC resolution failed for ${JSON.stringify(request)} from ${importer} with conditions ${JSON.stringify(options.conditionNames ?? DEFAULT_CONDITIONS)}`,
			{ cause },
		)
	}
	if (!result.path) {
		if (result.error) {
			if (request.startsWith('.') || request.startsWith('#')) {
				const ownerManifest = findValidNearestPackageManifest(importer, request)
				if (request.startsWith('#')) {
					throw new Error(
						`OXC could not resolve package import ${JSON.stringify(request)} from ${importer} with conditions ${JSON.stringify(options.conditionNames ?? DEFAULT_CONDITIONS)}; owner manifest: ${ownerManifest?.path ?? '(none)'}`,
						{ cause: new Error(result.error) },
					)
				}
			}
			const installedPackage = findInstalledPackageRoot(importer, request)
			const packageName = getRequestedPackageName(request)
			if (installedPackage) {
				const manifestPath = resolve(installedPackage, 'package.json')
				validatePackageManifest(manifestPath, importer, request)
				throw new Error(
					`OXC could not resolve ${JSON.stringify(request)} from ${importer} with conditions ${JSON.stringify(options.conditionNames ?? DEFAULT_CONDITIONS)}; package directory found at ${installedPackage}; inspect ${manifestPath} and installed files`,
					{ cause: new Error(result.error) },
				)
			}
			if (packageName) {
				const ownerManifest = findValidNearestPackageManifest(importer, request)
				if (ownerManifest?.value.name === packageName) {
					throw new Error(
						`OXC could not resolve self-reference ${JSON.stringify(request)} from ${importer} with conditions ${JSON.stringify(options.conditionNames ?? DEFAULT_CONDITIONS)}; inspect owner manifest ${ownerManifest.path}`,
						{ cause: new Error(result.error) },
					)
				}
			}
		}
		return null
	}
	return {
		path: result.path,
		packageJsonPath: result.packageJsonPath,
		moduleType: result.moduleType,
	}
}

export function resolvePackageJsonPathWithOxc(
	root: string,
	packageName: string,
	options: OxcResolveOptions = {},
): string | null {
	const entry = resolveWithOxc(root, packageName, options)
	if (entry?.packageJsonPath) return entry.packageJsonPath
	const packageJson = resolveWithOxc(root, `${packageName}/package.json`, options)
	return packageJson?.path ?? null
}

function findValidNearestPackageManifest(
	importer: string,
	request: string,
): { path: string; value: Record<string, unknown> } | null {
	let current = importer
	for (;;) {
		const manifestPath = resolve(current, 'package.json')
		const value = validatePackageManifest(manifestPath, importer, request)
		if (!value) {
			const parent = dirname(current)
			if (parent === current) return null
			current = parent
			continue
		}
		return { path: manifestPath, value }
	}
}

function validatePackageManifest(
	manifestPath: string,
	importer: string,
	request: string,
): Record<string, unknown> | null {
	let contents: string
	try {
		contents = readFileSync(manifestPath, 'utf8')
	} catch (cause) {
		if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
			// A dangling package.json symlink is a broken manifest, not an absent one.
			try {
				lstatSync(manifestPath)
			} catch (statCause) {
				if (statCause instanceof Error && 'code' in statCause && statCause.code === 'ENOENT')
					return null
			}
		}
		throw new Error(
			`Cannot read package manifest ${manifestPath} while resolving ${JSON.stringify(request)} from ${importer}`,
			{ cause },
		)
	}
	let value: unknown
	try {
		value = JSON.parse(contents)
		if (!value || typeof value !== 'object' || Array.isArray(value))
			throw new Error('Expected a JSON object')
	} catch (cause) {
		throw new Error(
			`Invalid package manifest ${manifestPath} while resolving ${JSON.stringify(request)} from ${importer}`,
			{ cause },
		)
	}
	return value as Record<string, unknown>
}

function createNativeResolver(
	normalized: NativeResolveOptions,
	importer: string,
	request: string,
): OxcResolverFactory {
	try {
		return new ResolverFactory(normalized)
	} catch (cause) {
		throw new Error(
			`Cannot initialize OXC resolver for ${JSON.stringify(request)} from ${importer} with conditions ${JSON.stringify(normalized.conditionNames)}`,
			{ cause },
		)
	}
}

function normalizeOxcOptions(options: OxcResolveOptions): NativeResolveOptions {
	const out: NativeResolveOptions = {
		conditionNames: [...(options.conditionNames ?? DEFAULT_CONDITIONS)],
		extensions: [...(options.extensions ?? DEFAULT_EXTENSIONS)],
		mainFields: options.mainFields
			? [...toArray(options.mainFields)]
			: ['browser', 'module', 'main'],
		symlinks: options.preserveSymlinks !== true,
		moduleType: true,
	}
	if (options.tsconfig !== false) {
		out.tsconfig = options.tsconfig ?? 'auto'
	}
	if (options.extensionAlias) out.extensionAlias = options.extensionAlias
	if (options.aliasFields) out.aliasFields = options.aliasFields.map((item) => toFieldPath(item))
	if (options.exportsFields)
		out.exportsFields = options.exportsFields.map((item) => toFieldPath(item))
	if (options.importsFields)
		out.importsFields = options.importsFields.map((item) => toFieldPath(item))
	return out
}

function toArray(value: readonly string[] | string): string[] {
	return typeof value === 'string' ? [value] : [...value]
}

function toFieldPath(value: string | string[]): string | string[] {
	return Array.isArray(value) ? [...value] : value
}
