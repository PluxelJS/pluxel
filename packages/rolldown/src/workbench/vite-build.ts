import { createHash, randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { crc32, deflateRawSync } from 'node:zlib'
import { federation, type ModuleFederationOptions } from '@module-federation/vite'
import { fdir } from 'fdir'
import { ResolverFactory } from 'oxc-resolver'
import picomatch from 'picomatch'
import { build, type InlineConfig, type Plugin, type PluginOption } from 'vite'
import {
	WORKBENCH_FEDERATION_MANIFEST_FILE,
	WORKBENCH_FEDERATION_REMOTE_ENTRY_FILE,
	WORKBENCH_FEDERATION_SHARE_STRATEGY,
	type WorkbenchFederationTypeAssetPolicy,
} from '@pluxel/core/federation'
import { dirname, extname, isAbsolute, relative, resolve } from 'pathe'
import PreprocessorDirectives from 'unplugin-preprocessor-directives/vite'
import { compilePluxelParaglide, type CompiledPluxelParaglideProject } from '../i18n/compiler.ts'
import { i18nVitePlugin } from '../i18n/vite-plugin.ts'
import { emitNativeDeclarations } from '../typescript/emit-declarations.ts'
import { loadEffectiveTsconfig, type EffectiveTsconfig } from '../typescript/tsconfig.ts'
import {
	workbenchCustomConditions,
	workbenchPackageConditions,
	type WorkbenchPackageMode,
} from './semantic-lowering.ts'

const MF_TYPES_FOLDER = '@mf-types'
const MF_COMPILED_TYPES_FOLDER = 'compiled-types'
const MF_TYPES_API_FILE = `${MF_TYPES_FOLDER}.d.ts`
const MF_TYPES_ZIP_FILE = `${MF_TYPES_FOLDER}.zip`
const MF_STATS_FILE = 'mf-stats.json'
const REMOTE_ALIAS_IDENTIFIER = 'REMOTE_ALIAS_IDENTIFIER'
const DTS_FILE_RE = /\.d\.[cm]?ts$/i
const DTS_EXCLUDED_ENTRY_EXT_RE = /\.mdx?$/i
const TS_EMIT_SOURCE_RE = /\.[cm]?[jt]sx?$/i

export type WorkbenchViteBuildOptions = Readonly<{
	producerRoot: string
	applicationRoot: string
	packageMode: WorkbenchPackageMode
	declarationRoot: string
	outDir: string
	producer: string
	exposes: Readonly<Record<string, string>>
	cacheDir: string
	shared: ModuleFederationOptions['shared']
	bridgeReactEntry: string
	minify: boolean
	sourcemap: boolean
	typeAssets: WorkbenchFederationTypeAssetPolicy
	i18n?: readonly Pick<CompiledPluxelParaglideProject, 'packageRoot' | 'fingerprint'>[]
	signal?: AbortSignal
}>

export type WorkbenchDtsBuildOptions = Readonly<{
	producerRoot: string
	declarationRoot: string
	packageMode: WorkbenchPackageMode
	exposes: Readonly<Record<string, string>>
	stageDir: string
	outDir: string
	effectiveTsconfig?: EffectiveTsconfig
	ambientProjectDts?: readonly string[]
	signal?: AbortSignal
}>

export type WorkbenchDtsBuildResult = Readonly<{
	tsBuildInfoPath: string
	referencedFiles: readonly string[]
	referencedPackageJsons: readonly string[]
}>

export async function runWorkbenchViteBuild(options: WorkbenchViteBuildOptions): Promise<void> {
	await verifyTranslationInputs(options)
	if (options.typeAssets !== 'required') {
		await build(createViteConfig(options))
		if (options.i18n) await verifyTranslationInputs(options)
		return
	}
	const dtsStageDir = resolveDtsStageDir(
		options.cacheDir,
		options.declarationRoot,
		options.packageMode,
	)
	const dtsTempOutDir = `${options.outDir}.dts-${randomUUID()}`
	try {
		const [runtimeSettled, dtsSettled] = await Promise.allSettled([
			build(createViteConfig(options)),
			runWorkbenchDtsBuild({
				producerRoot: options.producerRoot,
				declarationRoot: options.declarationRoot,
				packageMode: options.packageMode,
				exposes: options.exposes,
				stageDir: dtsStageDir,
				outDir: dtsTempOutDir,
				signal: options.signal,
			}),
		])
		if (runtimeSettled.status === 'rejected') throw runtimeSettled.reason
		if (dtsSettled.status === 'rejected') throw dtsSettled.reason
		await copyDirectoryFiles(dtsTempOutDir, options.outDir)
		await patchWorkbenchManifestTypes(options.outDir)
		if (options.i18n) await verifyTranslationInputs(options)
	} finally {
		await rm(dtsTempOutDir, { recursive: true, force: true })
	}
}

export function resolveDtsStageDir(
	cacheDir: string,
	declarationRoot: string,
	packageMode: WorkbenchPackageMode,
): string {
	const digest = createHash('sha256')
		.update(JSON.stringify({ declarationRoot: resolve(declarationRoot), packageMode }))
		.digest('hex')
		.slice(0, 12)
	return resolve(cacheDir, `mf-types-stage-${digest}`)
}

export async function runWorkbenchDtsBuild(
	options: WorkbenchDtsBuildOptions,
): Promise<WorkbenchDtsBuildResult> {
	const producerRoot = resolve(options.producerRoot)
	const declarationRoot = resolve(options.declarationRoot)
	const realDeclarationRoot = await realpath(declarationRoot).catch(() => declarationRoot)
	const stageDir = resolve(options.stageDir)
	const compiledTypesDir = resolve(stageDir, MF_TYPES_FOLDER, MF_COMPILED_TYPES_FOLDER)
	const tsBuildInfoPath = resolve(stageDir, 'workbench.tsbuildinfo')
	const tsconfigPath = resolve(stageDir, 'tsconfig.workbench-dts.json')
	await mkdir(stageDir, { recursive: true })

	const producerTsconfigPath = resolve(producerRoot, 'tsconfig.json')
	const hasProducerTsconfig = existsSync(producerTsconfigPath)
	const effectiveTsconfig =
		options.effectiveTsconfig ??
		(hasProducerTsconfig ? await loadEffectiveTsconfig(producerTsconfigPath) : undefined)
	const ambientDtsFiles =
		options.ambientProjectDts ??
		(await collectAmbientProjectDtsFiles(producerRoot, effectiveTsconfig))

	const exposeEntries = Object.entries(options.exposes)
		.map(([expose, entryPath]) => [expose, resolve(entryPath)] as const)
		.sort(([left], [right]) => left.localeCompare(right))
	const customConditions = workbenchCustomConditions(options.packageMode)
	const externalTypeOptions = isPathInside(stageDir, producerRoot)
		? undefined
		: resolveExternalTsconfigTypeOptions(producerRoot, effectiveTsconfig, customConditions)
	const rootFiles = [
		...new Set([
			...exposeEntries
				.map(([, entryPath]) => entryPath)
				.filter((entryPath) => !DTS_EXCLUDED_ENTRY_EXT_RE.test(entryPath)),
			...ambientDtsFiles,
			...(externalTypeOptions?.extraFiles ?? []),
		]),
	].sort()

	const compilerOptions: Record<string, unknown> = {
		...(hasProducerTsconfig
			? {}
			: {
					module: 'ESNext',
					moduleResolution: 'Bundler',
					target: 'ES2022',
					jsx: 'react-jsx',
					skipLibCheck: true,
				}),
		allowImportingTsExtensions: true,
		// TypeScript 7 requires an emit-safe companion for .ts imports. DTS generation must
		// rewrite those specifiers instead of carrying source-only extensions into consumers.
		rewriteRelativeImportExtensions: true,
		// Declaration generation must follow the same package graph as Vite. Otherwise a
		// development renderer can bundle source JS while declarations resolve stale dist.
		customConditions,
		...(externalTypeOptions?.typeRoots ? { typeRoots: externalTypeOptions.typeRoots } : {}),
		...(externalTypeOptions?.types ? { types: externalTypeOptions.types } : {}),
		lib: ['ES2024', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
		// The Vite application may be a nested host directory while producers live in sibling
		// workspace packages. Declarations therefore use their smallest common root.
		rootDir: declarationRoot,
		outDir: compiledTypesDir,
		declarationDir: compiledTypesDir,
		declaration: true,
		emitDeclarationOnly: true,
		noEmit: false,
		composite: false,
		incremental: true,
		tsBuildInfoFile: tsBuildInfoPath,
	}
	if (hasProducerTsconfig) {
		const rawModuleResolution = effectiveTsconfig?.compilerOptions.moduleResolution
		if (
			typeof rawModuleResolution === 'string' &&
			(rawModuleResolution.toLowerCase() === 'node' ||
				rawModuleResolution.toLowerCase() === 'node10')
		) {
			compilerOptions.moduleResolution = 'Bundler'
		}
	}

	const tsconfigBody = `${JSON.stringify(
		{
			...(hasProducerTsconfig ? { extends: producerTsconfigPath } : {}),
			compilerOptions,
			include: [],
			exclude: [],
			files: rootFiles,
		},
		null,
		2,
	)}\n`
	const previousTsconfig = await readFile(tsconfigPath, 'utf8').catch((): undefined => undefined)
	if (previousTsconfig !== tsconfigBody) {
		await writeFile(tsconfigPath, tsconfigBody, 'utf8')
	}

	// Only invalidate incremental state when the persistent stage emit directory itself is absent.
	if (!existsSync(compiledTypesDir)) {
		await rm(tsBuildInfoPath, { force: true })
	}

	const runEmit = async () => {
		try {
			await emitNativeDeclarations(tsconfigPath, { cwd: producerRoot, signal: options.signal })
		} catch (error) {
			throw formatDeclarationBuildError(error)
		}
	}

	await runEmit()

	const expectedExposeOutputs = await Promise.all(
		exposeEntries
			.filter(([, entryPath]) => !DTS_EXCLUDED_ENTRY_EXT_RE.test(entryPath))
			.map(async ([expose, entryPath]) => {
				const relCompiled = await expectedDeclarationRelPath(
					entryPath,
					declarationRoot,
					realDeclarationRoot,
				)
				return {
					expose,
					relCompiled,
					stagePath: resolve(compiledTypesDir, relCompiled),
				}
			}),
	)

	// Guard against partially deleted stage outputs while an old tsbuildinfo still existed.
	if (expectedExposeOutputs.some(({ stagePath }) => !existsSync(stagePath))) {
		await rm(compiledTypesDir, { recursive: true, force: true })
		await rm(tsBuildInfoPath, { force: true })
		await runEmit()
	}

	const parsedBuildInfo = await readTsBuildInfo(tsBuildInfoPath)
	if (parsedBuildInfo) {
		await pruneStaleCompiledTypes(
			compiledTypesDir,
			declarationRoot,
			realDeclarationRoot,
			parsedBuildInfo.referencedFiles,
		)
	}

	const outMfTypesDir = resolve(options.outDir, MF_TYPES_FOLDER)
	const outCompiledDir = resolve(outMfTypesDir, MF_COMPILED_TYPES_FOLDER)
	await mkdir(outCompiledDir, { recursive: true })
	// Copy (never hardlink) from mutable stageDir so future incremental TS builds never mutate cached outputs.
	await copyDirectoryFiles(compiledTypesDir, outCompiledDir)

	for (const { expose, relCompiled } of expectedExposeOutputs) {
		const exposeName = expose === '.' ? 'index' : expose.replace(/^\.\//, '')
		const exposeDtsPath = resolve(outMfTypesDir, `${exposeName}.d.ts`)
		const compiledEntryDts = resolve(outCompiledDir, relCompiled)
		const relImport = toRelativeDeclarationImport(exposeDtsPath, compiledEntryDts)
		await mkdir(dirname(exposeDtsPath), { recursive: true })
		await writeFile(
			exposeDtsPath,
			`export * from '${relImport}';\nexport { default } from '${relImport}';`,
			'utf8',
		)
	}

	const apiTypes = generateApiTypes(options.exposes)
	await writeFile(resolve(options.outDir, MF_TYPES_API_FILE), apiTypes, 'utf8')
	const zipBuffer = await createDeterministicZipFromDirectory(outMfTypesDir)
	await writeFile(resolve(options.outDir, MF_TYPES_ZIP_FILE), zipBuffer)

	return Object.freeze({
		tsBuildInfoPath,
		referencedFiles: Object.freeze(parsedBuildInfo?.referencedFiles ?? []),
		referencedPackageJsons: Object.freeze(parsedBuildInfo?.referencedPackageJsons ?? []),
	})
}

export async function patchWorkbenchManifestTypes(
	outDir: string,
	sourceDir: string = outDir,
): Promise<void> {
	const typesMeta = {
		path: '',
		name: '',
		zip: MF_TYPES_ZIP_FILE,
		api: MF_TYPES_API_FILE,
	}
	for (const fileName of [WORKBENCH_FEDERATION_MANIFEST_FILE, MF_STATS_FILE]) {
		const sourcePath = resolve(sourceDir, fileName)
		const raw = await readFile(sourcePath, 'utf8').catch((): undefined => undefined)
		if (raw === undefined) continue
		const parsed = JSON.parse(raw) as { metaData?: Record<string, unknown> }
		if (parsed && typeof parsed === 'object' && parsed.metaData) {
			parsed.metaData.types = typesMeta
		}
		await writeFile(resolve(outDir, fileName), JSON.stringify(parsed), 'utf8')
	}
}

export async function collectAmbientProjectDtsFiles(
	producerRoot: string,
	effectiveTsconfig?: EffectiveTsconfig,
): Promise<string[]> {
	if (!effectiveTsconfig) return []
	const resolvedRoot = resolve(producerRoot)
	const matched = new Set<string>()
	if (effectiveTsconfig.files) {
		for (const entry of effectiveTsconfig.files.entries) {
			const abs = resolve(effectiveTsconfig.files.baseDir, entry)
			if (
				DTS_FILE_RE.test(abs) &&
				isRegularFile(abs) &&
				!isExcludedAmbientPath(abs, resolvedRoot)
			) {
				matched.add(abs)
			}
		}
	}
	const includeBaseDir = effectiveTsconfig.include?.baseDir ?? effectiveTsconfig.configDir
	const includePatterns =
		effectiveTsconfig.include !== undefined
			? effectiveTsconfig.include.patterns
			: effectiveTsconfig.files !== undefined
				? []
				: ['**/*']
	const excludeBaseDir = effectiveTsconfig.exclude?.baseDir ?? effectiveTsconfig.configDir
	const excludeMatchers = compilePathMatchers(
		effectiveTsconfig.exclude?.patterns ?? [],
		excludeBaseDir,
	)
	const isExcluded = (absPath: string) =>
		isExcludedAmbientPath(absPath, resolvedRoot) || excludeMatchers.some((match) => match(absPath))

	const includeMatchers = compilePathMatchers(includePatterns, includeBaseDir)
	if (includeMatchers.length > 0 && isDirectoryPath(resolvedRoot)) {
		const files = await new fdir()
			.withFullPaths()
			.exclude((dirName, dirPath) => {
				if (
					dirName === 'node_modules' ||
					dirName === '.git' ||
					dirName === '.pluxel' ||
					dirName === 'dist'
				) {
					return true
				}
				return isExcluded(resolve(dirPath))
			})
			.crawl(resolvedRoot)
			.withPromise()
		for (const file of files) {
			const abs = resolve(file)
			if (!DTS_FILE_RE.test(abs) || isExcluded(abs)) continue
			if (includeMatchers.some((match) => match(abs))) matched.add(abs)
		}
	}
	return [...matched].sort()
}

function compilePathMatchers(
	patterns: readonly string[],
	baseDir: string,
): Array<(absPath: string) => boolean> {
	const matchers: Array<(absPath: string) => boolean> = []
	for (const raw of patterns) {
		const trimmed = raw.length > 1 ? raw.replace(/\/+$/, '') : raw
		if (!trimmed || trimmed === '.') {
			const dir = resolve(baseDir)
			matchers.push((absPath) => isWithinDir(dir, absPath))
			continue
		}
		if (!/[*?]/.test(trimmed)) {
			const target = resolve(baseDir, trimmed)
			matchers.push((absPath) => absPath === target || isWithinDir(target, absPath))
			continue
		}
		const matcher = picomatch([trimmed, `${trimmed}/**`], { dot: true })
		const dir = resolve(baseDir)
		matchers.push((absPath) => {
			const rel = relative(dir, absPath).replaceAll('\\', '/')
			return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && matcher(rel)
		})
	}
	return matchers
}

function isExcludedAmbientPath(absPath: string, root: string): boolean {
	const rel = relative(root, absPath).replaceAll('\\', '/')
	if (rel.startsWith('..') || isAbsolute(rel)) return false
	const segments = rel.split('/')
	return (
		segments.includes('node_modules') ||
		segments.includes('.pluxel') ||
		segments.includes('.git') ||
		segments[0] === 'dist'
	)
}

async function readTsBuildInfo(tsBuildInfoPath: string): Promise<
	| Readonly<{
			referencedFiles: string[]
			referencedPackageJsons: string[]
	  }>
	| undefined
> {
	let raw: string
	try {
		raw = await readFile(tsBuildInfoPath, 'utf8')
	} catch {
		return undefined
	}
	let parsed: {
		fileNames?: unknown
		packageJsons?: unknown
		program?: { fileNames?: unknown }
	}
	try {
		parsed = JSON.parse(raw) as typeof parsed
	} catch {
		return undefined
	}
	const baseDir = dirname(tsBuildInfoPath)
	const rawFileNames = Array.isArray(parsed.fileNames)
		? parsed.fileNames
		: Array.isArray(parsed.program?.fileNames)
			? parsed.program.fileNames
			: []
	const referencedFiles = new Set<string>()
	for (const entry of rawFileNames) {
		if (typeof entry !== 'string' || !entry) continue
		// TypeScript built-in lib files are bare names like `lib.es2024.d.ts`.
		if (!entry.includes('/') && !entry.includes('\\') && /^lib\..*\.d\.ts$/i.test(entry)) continue
		referencedFiles.add(resolve(baseDir, entry))
	}
	const referencedPackageJsons = new Set<string>()
	if (Array.isArray(parsed.packageJsons)) {
		for (const entry of parsed.packageJsons) {
			if (typeof entry !== 'string' || !entry) continue
			referencedPackageJsons.add(resolve(baseDir, entry))
		}
	}
	return {
		referencedFiles: [...referencedFiles].sort(),
		referencedPackageJsons: [...referencedPackageJsons].sort(),
	}
}

async function expectedDeclarationRelPath(
	entryPath: string,
	declarationRoot: string,
	realDeclarationRoot: string,
): Promise<string> {
	const resolvedEntry = resolve(entryPath)
	let rel = relative(declarationRoot, resolvedEntry).replaceAll('\\', '/')
	if (rel.startsWith('..') || isAbsolute(rel)) {
		const realEntry = await realpath(resolvedEntry).catch(() => resolvedEntry)
		rel = relative(realDeclarationRoot, realEntry).replaceAll('\\', '/')
	}
	return sourceRelPathToDeclarationRelPath(rel)
}

function sourceRelPathToDeclarationRelPath(relPath: string): string {
	const ext = extname(relPath).toLowerCase()
	if (ext === '.mts' || ext === '.mjs') return `${relPath.slice(0, -ext.length)}.d.mts`
	if (ext === '.cts' || ext === '.cjs') return `${relPath.slice(0, -ext.length)}.d.cts`
	if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx') {
		return `${relPath.slice(0, -ext.length)}.d.ts`
	}
	return `${relPath}.d.ts`
}

async function pruneStaleCompiledTypes(
	compiledTypesDir: string,
	declarationRoot: string,
	realDeclarationRoot: string,
	referencedFiles: readonly string[],
): Promise<void> {
	if (!existsSync(compiledTypesDir)) return
	const expectedOutputs = new Set<string>()
	for (const file of referencedFiles) {
		if (DTS_FILE_RE.test(file)) continue
		let rel = relative(declarationRoot, file).replaceAll('\\', '/')
		if (rel.startsWith('..') || isAbsolute(rel)) {
			const realFile = await realpath(file).catch(() => file)
			rel = relative(realDeclarationRoot, realFile).replaceAll('\\', '/')
		}
		if (
			!rel ||
			rel.startsWith('..') ||
			isAbsolute(rel) ||
			rel.split('/').includes('node_modules')
		) {
			continue
		}
		if (TS_EMIT_SOURCE_RE.test(rel)) {
			const dtsRel = sourceRelPathToDeclarationRelPath(rel)
			expectedOutputs.add(dtsRel)
			expectedOutputs.add(`${dtsRel}.map`)
		} else if (rel.endsWith('.json')) {
			expectedOutputs.add(rel)
			expectedOutputs.add(`${rel.slice(0, -5)}.d.json.ts`)
		}
	}

	const walkAndPrune = async (dir: string): Promise<boolean> => {
		const entries = await readdir(dir, { withFileTypes: true }).catch((): never[] => [])
		let hasRemaining = false
		for (const entry of entries) {
			const fullPath = resolve(dir, entry.name)
			if (entry.isDirectory()) {
				const childKept = await walkAndPrune(fullPath)
				if (!childKept) {
					await rm(fullPath, { recursive: true, force: true }).catch((): undefined => undefined)
				} else {
					hasRemaining = true
				}
			} else {
				const rel = relative(compiledTypesDir, fullPath).replaceAll('\\', '/')
				if (!expectedOutputs.has(rel)) {
					await rm(fullPath, { force: true }).catch((): undefined => undefined)
				} else {
					hasRemaining = true
				}
			}
		}
		return hasRemaining
	}
	await walkAndPrune(compiledTypesDir)
}

function toRelativeDeclarationImport(fromFile: string, targetDtsFile: string): string {
	let rel = relative(dirname(fromFile), targetDtsFile).replaceAll('\\', '/')
	if (/\.d\.ts$/i.test(rel)) rel = rel.slice(0, -5)
	else if (/\.d\.mts$/i.test(rel)) rel = `${rel.slice(0, -6)}.mjs`
	else if (/\.d\.cts$/i.test(rel)) rel = `${rel.slice(0, -6)}.cjs`
	return rel.startsWith('.') ? rel : `./${rel}`
}

function generateApiTypes(exposes: Readonly<Record<string, string>>): string {
	const exposeKeys = Object.keys(exposes).sort()
	const exposePaths: string[] = []
	let packageType = 'any;'
	for (const exposeKey of exposeKeys) {
		const normalized = exposeKey === '.' ? '' : exposeKey.replace(/^\.\//, '')
		const exposePath = normalized
			? `${REMOTE_ALIAS_IDENTIFIER}/${normalized}`
			: REMOTE_ALIAS_IDENTIFIER
		exposePaths.push(`'${exposePath}'`)
		packageType = `T extends '${exposePath}' ? typeof import('${exposePath}') :${packageType}`
	}
	return `\n    export type RemoteKeys = ${exposePaths.join(' | ')};\n    type PackageType<T> = ${packageType}`
}

async function copyDirectoryFiles(sourceDir: string, targetDir: string): Promise<void> {
	const entries = await readdir(sourceDir, { withFileTypes: true })
	entries.sort((left, right) => left.name.localeCompare(right.name))
	await mkdir(targetDir, { recursive: true })
	await Promise.all(
		entries.map(async (entry) => {
			const src = resolve(sourceDir, entry.name)
			const dst = resolve(targetDir, entry.name)
			if (entry.isDirectory()) {
				await copyDirectoryFiles(src, dst)
			} else if (entry.isFile()) {
				await copyFile(src, dst)
			}
		}),
	)
}

async function createDeterministicZipFromDirectory(rootDir: string): Promise<Buffer> {
	const entries: Array<{ name: string; data: Buffer }> = []
	const collect = async (dir: string): Promise<void> => {
		const items = await readdir(dir, { withFileTypes: true })
		items.sort((left, right) => left.name.localeCompare(right.name))
		for (const item of items) {
			const fullPath = resolve(dir, item.name)
			if (item.isDirectory()) {
				await collect(fullPath)
			} else if (item.isFile()) {
				const rel = relative(rootDir, fullPath).replaceAll('\\', '/')
				entries.push({ name: rel, data: await readFile(fullPath) })
			}
		}
	}
	await collect(rootDir)
	entries.sort((left, right) => left.name.localeCompare(right.name))

	const localParts: Buffer[] = []
	const centralParts: Buffer[] = []
	let offset = 0
	// Fixed DOS timestamp (1980-01-01 00:00:00) for byte-for-byte deterministic ZIP output.
	const dosTime = 0
	const dosDate = 0x0021

	for (const entry of entries) {
		const nameBytes = Buffer.from(entry.name, 'utf8')
		const checksum = crc32(entry.data) >>> 0
		const deflated = deflateRawSync(entry.data)
		const useDeflate = deflated.length < entry.data.length
		const method = useDeflate ? 8 : 0
		const compressed = useDeflate ? deflated : entry.data

		const localHeader = Buffer.allocUnsafe(30)
		localHeader.writeUInt32LE(0x04034b50, 0)
		localHeader.writeUInt16LE(20, 4) // version needed: 2.0
		localHeader.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
		localHeader.writeUInt16LE(method, 8)
		localHeader.writeUInt16LE(dosTime, 10)
		localHeader.writeUInt16LE(dosDate, 12)
		localHeader.writeUInt32LE(checksum, 14)
		localHeader.writeUInt32LE(compressed.length, 18)
		localHeader.writeUInt32LE(entry.data.length, 22)
		localHeader.writeUInt16LE(nameBytes.length, 26)
		localHeader.writeUInt16LE(0, 28)

		localParts.push(localHeader, nameBytes, compressed)

		const centralHeader = Buffer.allocUnsafe(46)
		centralHeader.writeUInt32LE(0x02014b50, 0)
		centralHeader.writeUInt16LE(0x0314, 4) // version made by: Unix, 2.0
		centralHeader.writeUInt16LE(20, 6) // version needed: 2.0
		centralHeader.writeUInt16LE(0x0800, 8) // UTF-8 filename flag
		centralHeader.writeUInt16LE(method, 10)
		centralHeader.writeUInt16LE(dosTime, 12)
		centralHeader.writeUInt16LE(dosDate, 14)
		centralHeader.writeUInt32LE(checksum, 16)
		centralHeader.writeUInt32LE(compressed.length, 20)
		centralHeader.writeUInt32LE(entry.data.length, 24)
		centralHeader.writeUInt16LE(nameBytes.length, 28)
		centralHeader.writeUInt16LE(0, 30) // extra length
		centralHeader.writeUInt16LE(0, 32) // comment length
		centralHeader.writeUInt16LE(0, 34) // disk number start
		centralHeader.writeUInt16LE(0, 36) // internal file attributes
		centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38) // external file attributes (regular file)
		centralHeader.writeUInt32LE(offset, 42)

		centralParts.push(centralHeader, nameBytes)
		offset += localHeader.length + nameBytes.length + compressed.length
	}

	const centralDirectory = Buffer.concat(centralParts)
	const endRecord = Buffer.allocUnsafe(22)
	endRecord.writeUInt32LE(0x06054b50, 0)
	endRecord.writeUInt16LE(0, 4)
	endRecord.writeUInt16LE(0, 6)
	endRecord.writeUInt16LE(entries.length, 8)
	endRecord.writeUInt16LE(entries.length, 10)
	endRecord.writeUInt32LE(centralDirectory.length, 12)
	endRecord.writeUInt32LE(offset, 16)
	endRecord.writeUInt16LE(0, 20)

	return Buffer.concat([...localParts, centralDirectory, endRecord])
}

function formatDeclarationBuildError(error: unknown): Error {
	if (error && typeof error === 'object') {
		const record = error as { stdout?: unknown; stderr?: unknown; message?: unknown }
		const stdout =
			typeof record.stdout === 'string'
				? record.stdout.trim()
				: Buffer.isBuffer(record.stdout)
					? record.stdout.toString('utf8').trim()
					: ''
		const stderr =
			typeof record.stderr === 'string'
				? record.stderr.trim()
				: Buffer.isBuffer(record.stderr)
					? record.stderr.toString('utf8').trim()
					: ''
		const details = [stdout, stderr].filter(Boolean).join('\n')
		if (details) {
			return new Error(`[workbench-ui] TypeScript declaration build failed:\n${details}`, {
				cause: error,
			})
		}
	}
	return error instanceof Error ? error : new Error(String(error))
}

async function verifyTranslationInputs(options: WorkbenchViteBuildOptions): Promise<void> {
	const rootProject = await compilePluxelParaglide(options.producerRoot)
	if (!options.i18n) return
	const changed = (root: string) =>
		new Error(
			`[workbench-ui] translation inputs changed for ${root} while building ${options.producer}`,
		)
	if (
		rootProject &&
		!options.i18n.some(({ packageRoot }) => packageRoot === rootProject.packageRoot)
	) {
		throw changed(rootProject.packageRoot)
	}
	for (const input of options.i18n) {
		const project =
			input.packageRoot === rootProject?.packageRoot
				? rootProject
				: await compilePluxelParaglide(input.packageRoot)
		if (project?.fingerprint !== input.fingerprint) throw changed(input.packageRoot)
	}
}

function createViteConfig(options: WorkbenchViteBuildOptions): InlineConfig {
	return {
		configFile: false,
		// MF inspects host-provided shared exports from Vite's project root. Source imports still
		// resolve from their absolute producer files, while the application root guarantees that
		// every fixed shared winner is locally inspectable even for a nested package producer.
		root: options.applicationRoot,
		cacheDir: options.cacheDir,
		publicDir: false,
		envDir: false,
		clearScreen: false,
		logLevel: 'error',
		resolve: {
			conditions: workbenchPackageConditions(options.packageMode),
			preserveSymlinks: false,
			tsconfigPaths: true,
			alias: [
				{
					find: /^@module-federation\/bridge-react$/,
					replacement: options.bridgeReactEntry,
				},
			],
		},
		// A development producer can be consumed by the production-built Shell.
		// Use jsx/jsxs, which both React runtime variants provide; production has no jsxDEV.
		oxc: { jsx: { development: false } },
		plugins: createPlugins(options),
		build: {
			outDir: options.outDir,
			emptyOutDir: true,
			target: 'chrome89',
			manifest: false,
			reportCompressedSize: false,
			minify: options.minify,
			cssCodeSplit: true,
			sourcemap: options.sourcemap,
			rolldownOptions: {
				input: Object.fromEntries(
					Object.entries(options.exposes).map(([expose, entry]) => [
						expose.slice('./views/'.length),
						entry,
					]),
				),
			},
		},
		server: { watch: null },
	}
}

function createPlugins(options: WorkbenchViteBuildOptions): PluginOption[] {
	const [declareFullSharedSurface, removeSharedSurfaceDeclaration] =
		fullSharedSurfaceAnalysisPlugins(options)
	return [
		rejectHostOwnedMantineStyles(),
		...(declareFullSharedSurface ? [declareFullSharedSurface] : []),
		PreprocessorDirectives(),
		i18nVitePlugin({ root: options.producerRoot }),
		federation({
			name: options.producer,
			filename: WORKBENCH_FEDERATION_REMOTE_ENTRY_FILE,
			exposes: options.exposes,
			manifest: { fileName: WORKBENCH_FEDERATION_MANIFEST_FILE },
			// Type declarations are emitted via Stage B's persistent incremental TS7 compiler.
			dts: false,
			publicPath: 'auto',
			shared: options.shared,
			shareStrategy: WORKBENCH_FEDERATION_SHARE_STRATEGY,
		}),
		...(removeSharedSurfaceDeclaration ? [removeSharedSurfaceDeclaration] : []),
	]
}

function fullSharedSurfaceAnalysisPlugins(
	options: WorkbenchViteBuildOptions,
): readonly [beforeFederation?: Plugin, afterFederation?: Plugin] {
	const exposeEntries = new Set(Object.values(options.exposes).map((entry) => resolve(entry)))
	const requests = Object.entries(options.shared ?? {})
		.filter(([, config]) => typeof config === 'object' && config?.import === false)
		.map(([request]) => request)
	const marker = '@pluxel-workbench-full-shared-surface'
	const declaration = requests
		.map((request) => `import ${JSON.stringify(request)} /* ${marker} */`)
		.join('\n')
	const prefix = declaration ? `${declaration}\n` : ''
	if (!prefix || exposeEntries.size === 0) return [undefined, undefined]
	const exposeIdPatterns = [...exposeEntries].map(
		(entry) => new RegExp(`^${escapeRegExp(entry)}(?:[?#]|$)`, 'u'),
	)
	const isExposeEntry = (id: string) => exposeEntries.has(resolve(cleanModuleId(id)))
	return [
		{
			name: 'pluxel:workbench-declare-full-shared-surface',
			enforce: 'pre',
			transform: {
				filter: { id: exposeIdPatterns },
				handler(code, id) {
					if (!isExposeEntry(id)) return undefined
					return { code: `${prefix}${code}`, map: null }
				},
			},
		},
		{
			name: 'pluxel:workbench-remove-shared-surface-declarations',
			enforce: 'post',
			transform: {
				filter: { id: exposeIdPatterns },
				handler(code, id) {
					if (!isExposeEntry(id) || !code.startsWith(prefix)) return undefined
					return { code: code.slice(prefix.length), map: null }
				},
			},
		},
	]
}

function rejectHostOwnedMantineStyles(): Plugin {
	return {
		name: 'pluxel:workbench-host-owned-mantine-styles',
		enforce: 'pre',
		resolveId: {
			filter: { id: /^@mantine\/core\/styles(?:\.css|\.layer\.css|\/)/u },
			handler(source) {
				const request = cleanModuleId(source)
				if (
					request === '@mantine/core/styles.css' ||
					request === '@mantine/core/styles.layer.css' ||
					request.startsWith('@mantine/core/styles/')
				) {
					throw new Error(
						'[workbench-ui] Mantine core styles are provided once by the Workbench Shell; remove the remote stylesheet import',
					)
				}
			},
		},
	}
}

function escapeRegExp(value: string): string {
	return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function cleanModuleId(id: string): string {
	const suffix = id.search(/[?#]/u)
	return suffix < 0 ? id : id.slice(0, suffix)
}

function isWithinDir(parentDir: string, candidate: string): boolean {
	const rel = relative(parentDir, candidate)
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isPathInside(target: string, parent: string): boolean {
	const rel = relative(parent, target)
	return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'))
}

function collectAncestorTypeRoots(fromDir: string): string[] {
	const roots: string[] = []
	let current = resolve(fromDir)
	for (let depth = 0; depth < 16; depth += 1) {
		const candidate = resolve(current, 'node_modules', '@types')
		if (isDirectoryPath(candidate)) roots.push(candidate)
		const parent = dirname(current)
		if (parent === current) break
		current = parent
	}
	return roots
}

/**
 * When `stageDir` lives outside `producerRoot` (e.g. a shared host cache or ephemeral `/tmp` dir),
 * TypeScript resolves default `typeRoots` and non-`@types` `compilerOptions.types` entries (such
 * as `"vite/client"`) relative to the generated tsconfig directory instead of `producerRoot`.
 * Anchor `typeRoots` and pre-resolve package-subpath type libraries from `producerRoot`.
 */
function resolveExternalTsconfigTypeOptions(
	producerRoot: string,
	effectiveTsconfig: EffectiveTsconfig | undefined,
	customConditions: readonly string[],
): Readonly<{
	typeRoots?: readonly string[]
	types?: readonly string[]
	extraFiles: readonly string[]
}> {
	const typeRoots = effectiveTsconfig?.typeRoots
		? [...effectiveTsconfig.typeRoots]
		: collectAncestorTypeRoots(effectiveTsconfig?.configDir ?? producerRoot)
	const declaredTypes = Array.isArray(effectiveTsconfig?.compilerOptions.types)
		? effectiveTsconfig.compilerOptions.types.filter(
				(entry): entry is string => typeof entry === 'string',
			)
		: undefined
	if (!declaredTypes) {
		return {
			...(typeRoots.length > 0 ? { typeRoots } : {}),
			extraFiles: [],
		}
	}
	const resolver = new ResolverFactory({
		conditionNames: ['types', ...customConditions, 'import', 'default'],
		extensions: ['.d.ts', '.d.mts', '.d.cts', '.ts', '.tsx'],
		mainFields: ['types', 'typings', 'main'],
	})
	const remainingTypes: string[] = []
	const extraFiles: string[] = []
	const resolveFrom = effectiveTsconfig?.configDir ?? producerRoot
	for (const typeName of declaredTypes) {
		const inTypeRoots = typeRoots.some((root) => isDirectoryPath(resolve(root, typeName)))
		if (inTypeRoots) {
			remainingTypes.push(typeName)
			continue
		}
		const resolved = resolver.sync(resolveFrom, typeName)
		if (resolved.path && isRegularFile(resolved.path)) {
			extraFiles.push(resolve(resolved.path))
		} else {
			// Keep unresolved names so TypeScript reports the original TS2688 diagnostic.
			remainingTypes.push(typeName)
		}
	}
	return {
		...(typeRoots.length > 0 ? { typeRoots } : {}),
		types: remainingTypes,
		extraFiles,
	}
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
