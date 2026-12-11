import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'

interface ParsedTsconfigLayer {
	path: string
	digest: string
	hasReferences: boolean
	compilerOptions?: Record<string, unknown>
	include?: string[]
	exclude?: string[]
	files?: string[]
}

export interface EffectiveTsconfig {
	configPath: string
	configDir: string
	configFiles: Array<{ path: string; digest: string }>
	hasReferences: boolean
	compilerOptions: Record<string, unknown>
	include?: { baseDir: string; patterns: string[] }
	exclude?: { baseDir: string; patterns: string[] }
	files?: { baseDir: string; entries: string[] }
	paths?: { baseDir: string; entries: Record<string, string[]> }
	baseUrl?: string
	typeRoots?: string[]
}

function sha256(content: string): string {
	return createHash('sha256').update(content).digest('hex')
}

function toPosix(path: string): string {
	return path.split(sep).join('/')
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

function expandConfigDir(value: string, configDirPosix: string): string {
	return toPosix(value).replaceAll('${configDir}', configDirPosix)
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
	const req = createRequire(fromFile)
	const tryResolveJson = (candidate: string): string | undefined => {
		try {
			const resolved = req.resolve(candidate)
			return resolved.endsWith('.json') && isRegularFile(resolved) ? resolved : undefined
		} catch {
			return undefined
		}
	}
	return (
		tryResolveJson(specifier) ??
		tryResolveJson(`${specifier}.json`) ??
		tryResolveJson(`${specifier}/tsconfig.json`)
	)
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
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || errors.length > 0) {
			return undefined
		}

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
				parsed.compilerOptions &&
				typeof parsed.compilerOptions === 'object' &&
				!Array.isArray(parsed.compilerOptions)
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

/** Find the nearest `tsconfig.json` (or named tsconfig file) walking upward from `startDir`. */
export function findNearestTsconfig(
	startDir: string,
	fileName = 'tsconfig.json',
): string | undefined {
	let current = resolve(startDir)
	while (true) {
		const candidate = resolve(current, fileName)
		if (isRegularFile(candidate)) return candidate
		const parent = dirname(current)
		if (parent === current) return undefined
		current = parent
	}
}

/** Resolve a `tsconfig` option (file path, directory containing `tsconfig.json`, or upward search) matching tsdown/TS. */
export function resolveTsconfigPath(
	baseDir: string,
	tsconfig?: string | boolean,
): string | undefined {
	if (tsconfig === false) return undefined
	if (typeof tsconfig !== 'string' || tsconfig.length === 0) {
		return findNearestTsconfig(baseDir)
	}
	const direct = resolve(baseDir, tsconfig)
	if (isRegularFile(direct)) return direct
	if (isDirectoryPath(direct)) {
		const nested = resolve(direct, 'tsconfig.json')
		if (isRegularFile(nested)) return nested
	}
	// Match tsdown's upward search for plain tsconfig filenames (e.g. './tsconfig.json' in a workspace package).
	if (!isAbsolute(tsconfig) && !tsconfig.startsWith('..')) {
		const cleaned = tsconfig.replace(/^\.\//, '')
		if (!cleaned.includes('/') && !cleaned.includes('\\')) {
			return findNearestTsconfig(baseDir, cleaned)
		}
	}
	return undefined
}

/**
 * Load and merge a `tsconfig` file and its full `extends` chain using TypeScript's
 * left-to-right inheritance semantics and `${configDir}` template substitution.
 */
export async function loadEffectiveTsconfig(
	tsconfigPath: string,
): Promise<EffectiveTsconfig | undefined> {
	const layers = await parseTsconfigLayer(tsconfigPath, new Set(), new Map())
	if (!layers || layers.length === 0) return undefined
	const resolvedPath = resolve(tsconfigPath)
	const configDir = dirname(resolvedPath)
	const configDirPosix = toPosix(configDir)
	const compilerOptions: Record<string, unknown> = {}
	let include: { baseDir: string; patterns: string[] } | undefined
	let exclude: { baseDir: string; patterns: string[] } | undefined
	let files: { baseDir: string; entries: string[] } | undefined
	let paths: { baseDir: string; entries: Record<string, string[]> } | undefined
	let baseUrl: string | undefined
	let typeRoots: string[] | undefined
	const seenConfigFiles = new Set<string>()
	const configFiles: Array<{ path: string; digest: string }> = []

	for (const layer of layers) {
		const layerDir = dirname(layer.path)
		if (!seenConfigFiles.has(layer.path)) {
			seenConfigFiles.add(layer.path)
			configFiles.push({ path: layer.path, digest: layer.digest })
		}
		if (layer.compilerOptions) {
			Object.assign(compilerOptions, layer.compilerOptions)
			if (typeof layer.compilerOptions.baseUrl === 'string') {
				baseUrl = resolve(layerDir, expandConfigDir(layer.compilerOptions.baseUrl, configDirPosix))
			}
			if (
				layer.compilerOptions.paths &&
				typeof layer.compilerOptions.paths === 'object' &&
				!Array.isArray(layer.compilerOptions.paths)
			) {
				const entries: Record<string, string[]> = {}
				for (const [pattern, targets] of Object.entries(
					layer.compilerOptions.paths as Record<string, unknown>,
				)) {
					if (!Array.isArray(targets)) continue
					entries[pattern] = targets
						.filter((item): item is string => typeof item === 'string')
						.map((target) => expandConfigDir(target, configDirPosix))
				}
				paths = { baseDir: layerDir, entries }
			}
			if (Array.isArray(layer.compilerOptions.typeRoots)) {
				typeRoots = layer.compilerOptions.typeRoots
					.filter((item): item is string => typeof item === 'string')
					.map((entry) => resolve(layerDir, expandConfigDir(entry, configDirPosix)))
			}
		}
		if (layer.include !== undefined) {
			include = {
				baseDir: layerDir,
				patterns: layer.include.map((pattern) => expandConfigDir(pattern, configDirPosix)),
			}
		}
		if (layer.exclude !== undefined) {
			exclude = {
				baseDir: layerDir,
				patterns: layer.exclude.map((pattern) => expandConfigDir(pattern, configDirPosix)),
			}
		}
		if (layer.files !== undefined) {
			files = {
				baseDir: layerDir,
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
		paths,
		baseUrl,
		typeRoots,
	}
}

export interface TsconfigDecoratorOptions {
	experimentalDecorators: boolean | undefined
	emitDecoratorMetadata: boolean
	hasEmitDecoratorMetadata: boolean
}

/**
 * Read decorator-related `compilerOptions` from the resolved `tsconfig` (including its `extends` chain).
 *
 * OXC ignores `tsconfig.json`'s `emitDecoratorMetadata` whenever an explicit
 * `decorator` object is passed, so Pluxel inherits this setting explicitly before
 * forcing `legacy: true` and suppresses redundant identical-value conflict warnings.
 */
export async function resolveTsconfigDecoratorOptions(
	root: string,
	tsconfig?: string | boolean,
): Promise<TsconfigDecoratorOptions> {
	const targetPath = resolveTsconfigPath(root, tsconfig)
	if (!targetPath) {
		return {
			experimentalDecorators: undefined,
			emitDecoratorMetadata: false,
			hasEmitDecoratorMetadata: false,
		}
	}
	const effective = await loadEffectiveTsconfig(targetPath)
	const experimentalDecorators =
		typeof effective?.compilerOptions.experimentalDecorators === 'boolean'
			? effective.compilerOptions.experimentalDecorators
			: undefined
	const hasEmitDecoratorMetadata =
		typeof effective?.compilerOptions.emitDecoratorMetadata === 'boolean'
	const emitDecoratorMetadata = effective?.compilerOptions.emitDecoratorMetadata === true
	return { experimentalDecorators, emitDecoratorMetadata, hasEmitDecoratorMetadata }
}

/**
 * Read whether the resolved `tsconfig` (including its `extends` chain) enables
 * `compilerOptions.emitDecoratorMetadata`.
 */
export async function resolveTsconfigEmitDecoratorMetadata(
	root: string,
	tsconfig?: string | boolean,
): Promise<boolean> {
	const resolved = await resolveTsconfigDecoratorOptions(root, tsconfig)
	return resolved.emitDecoratorMetadata
}
