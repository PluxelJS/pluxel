import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as files from 'node:fs/promises'
import { findPackageJSON } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { CatalogInput, CompilerOptions } from '@inlang/paraglide-js'
import type { InlangPlugin } from '@inlang/sdk'
import { basename, dirname, isAbsolute, normalize, relative, resolve } from 'pathe'
import { createJsonArtifactStore } from '../cache/artifact-store'
import {
	isParaglideConfigName,
	isPluxelParaglideImport,
	paraglideImportIssue,
	ParaglideManifestError,
	PLUXEL_PARAGLIDE_OUTDIR,
	PLUXEL_PARAGLIDE_SETTINGS,
	readParaglideManifestIssues,
} from './manifest'

export { isPluxelParaglideImport, PLUXEL_PARAGLIDE_OUTDIR, PLUXEL_PARAGLIDE_SETTINGS }

const generatedDirectory = `/${PLUXEL_PARAGLIDE_OUTDIR}/`

export function isParaglideGeneratedFile(file: string): boolean {
	return file.replaceAll('\\', '/').includes(generatedDirectory)
}

export function paraglideGeneratedModule(file: string): { root: string; name: string } | undefined {
	const id = file.replaceAll('\\', '/')
	const index = id.lastIndexOf(generatedDirectory)
	if (index < 0 || !isAbsolute(id)) return undefined
	return {
		root: resolve(id.slice(0, index + 1)),
		name: id.slice(index + generatedDirectory.length),
	}
}

export const pluxelParaglideCompilerOptions: Pick<
	CompilerOptions,
	'strategy' | 'disableAsyncLocalStorage' | 'emitGitIgnore' | 'emitPrettierIgnore' | 'emitReadme'
> = {
	strategy: ['baseLocale'],
	disableAsyncLocalStorage: true,
	emitGitIgnore: false,
	emitPrettierIgnore: false,
	emitReadme: false,
}

const MESSAGE_FORMAT_KEY = 'plugin.inlang.messageFormat'
const LOCALE_PLACEHOLDER = /\{(?:locale|languageTag)\}/g
const I18N_CACHE_VERSION = 6
const MAX_REPORTED_MISSING_ENGLISH_KEYS = 20

type CachedParaglidePayload = Readonly<{
	inputsFingerprint: string
	outputFingerprint: string
	projectFingerprint: string
	localeFiles: Record<string, string>
	rolldownModules?: Record<string, string>
	catalog: CatalogInput
}>

let cachedToolVersions: Promise<{ paraglide: string; sdk: string }> | undefined

const REMOTE_MODULE_URL_RE = /^https?:\/\//i

function tryFindPackageJSON(specifier: string, base: string | URL): string | undefined {
	try {
		return findPackageJSON(specifier, base)
	} catch {
		return undefined
	}
}

async function readParaglideToolVersions(): Promise<{ paraglide: string; sdk: string }> {
	cachedToolVersions ??= (async () => {
		const readVersion = async (pkg: string): Promise<string> => {
			const manifestPath = tryFindPackageJSON(pkg, import.meta.url)
			if (!manifestPath) return 'unknown'
			try {
				const parsed = JSON.parse(await files.readFile(manifestPath, 'utf8')) as {
					version?: unknown
				}
				return typeof parsed.version === 'string' ? parsed.version : 'unknown'
			} catch {
				return 'unknown'
			}
		}
		const [paraglide, sdk] = await Promise.all([
			readVersion('@inlang/paraglide-js'),
			readVersion('@inlang/sdk'),
		])
		return { paraglide, sdk }
	})()
	return cachedToolVersions
}

export type PluxelParaglideProject = Readonly<{
	packageRoot: string
	settingsPath: string
	outdir: string
	/** Existing authored inputs, including the inlang settings file. */
	sources: readonly string[]
	/** Exact authored paths to observe, including files that have yet to be created. */
	watchFiles: readonly string[]
	/** Parent directories of inputs, which can be watched even when inputs are absent. */
	watchRoots: readonly string[]
	/** Matches configured inputs including files that have yet to be created. */
	matchesSource(file: string): boolean
}>

export type CompiledPluxelParaglideProject = PluxelParaglideProject &
	Readonly<{
		/** Identifies the authored inputs, generated files and compiler. */
		fingerprint: string
	}>

type ProjectConfiguration = {
	packageRoot: string
	settingsPath: string
	outdir: string
	settings: Buffer
	messagePaths: readonly string[]
	sourcePaths: ReadonlySet<string>
	inputPaths: readonly string[]
	npmModules: readonly string[]
	hasRemoteModules: boolean
}

type PreparedPackage = {
	inputs: string
	output: string
	project: CompiledPluxelParaglideProject
	catalog: CatalogInput
	cacheDir?: string
	cacheKey?: string
	localeFiles: Record<string, string>
	rolldownModules?: Record<string, string>
}

const pending = new Map<string, Promise<PreparedPackage | undefined>>()
const pendingRolldown = new Map<
	string,
	Promise<
		| {
				project: CompiledPluxelParaglideProject
				modules: Record<string, string>
		  }
		| undefined
	>
>()
const compiled = new Map<string, PreparedPackage>()

/** Reads inputs for build watchers without loading inlang modules or parsing message files. */
export async function readPluxelParaglideProject(
	packageRoot: string,
): Promise<PluxelParaglideProject | undefined> {
	const config = await readProjectConfiguration(await files.realpath(packageRoot))
	if (!config) return undefined
	const existing = await Promise.all(
		[...config.sourcePaths].map(async (file) => {
			const status = await files.stat(file).catch(optionalMissingFile)
			return status?.isFile() ? file : undefined
		}),
	)
	return describeProject(
		config,
		existing.filter((file) => file !== undefined),
	)
}

/** Prepares physical locale modules and declarations for source execution and TypeScript. */
export async function compilePluxelParaglide(
	packageRoot: string,
): Promise<CompiledPluxelParaglideProject | undefined> {
	const prepared = await prepareParaglidePackage(packageRoot)
	return prepared?.project
}

export function paraglideImportPackageRoot(importer: string | undefined): string | undefined {
	if (!importer) return undefined
	const file = importer.split(/[?#]/, 1)[0]!
	if (!isAbsolute(file)) return undefined
	let directory = dirname(file)
	while (true) {
		if (fs.existsSync(resolve(directory, 'package.json'))) {
			return normalize(fs.realpathSync.native(directory))
		}
		const parent = dirname(directory)
		if (parent === directory) return undefined
		directory = parent
	}
}

/** Prepare managed modules before resolution. The author's package.json is read-only. */
export async function ensureParaglideForImport(
	specifier: string,
	importer: string | undefined,
	options: { cache?: Map<string, Promise<CompiledPluxelParaglideProject | undefined>> } = {},
): Promise<CompiledPluxelParaglideProject | undefined> {
	if (!isPluxelParaglideImport(specifier) || !importer || !isAbsolute(importer)) return undefined
	const issue = paraglideImportIssue(specifier)
	if (issue) throw new Error(`[pluxel:i18n] ${importer}: ${issue}`)
	const root = paraglideImportPackageRoot(importer)
	if (!root) throw new Error(`[pluxel:i18n] Cannot locate package.json for ${importer}`)
	let cached = options.cache?.get(root)
	if (!cached) {
		cached = compilePluxelParaglide(root)
		options.cache?.set(root, cached)
	}
	const project = await cached
	if (!project) {
		throw new Error(
			`[pluxel:i18n] Missing ${resolve(root, PLUXEL_PARAGLIDE_SETTINGS)} for ${specifier}`,
		)
	}
	return project
}

/** Rolldown can read per-message modules directly from the same validated catalog as the declarations. */
export async function compileParaglideForRolldown(packageRoot: string): Promise<
	| {
			project: CompiledPluxelParaglideProject
			modules: Record<string, string>
	  }
	| undefined
> {
	const root = await files.realpath(packageRoot)
	const active = pendingRolldown.get(root)
	if (active) return active
	const task = (async () => {
		const prepared = await prepareParaglidePackage(root)
		if (!prepared) return undefined
		if (prepared.rolldownModules) {
			return { project: prepared.project, modules: prepared.rolldownModules }
		}
		const { compileCatalog } = await import('@inlang/paraglide-js')
		const modules = await compileCatalog({
			catalog: prepared.catalog,
			projectPath: dirname(prepared.project.settingsPath),
			compilerOptions: {
				...pluxelParaglideCompilerOptions,
				isDevelopment: 'false',
			},
		})
		prepared.rolldownModules = modules
		if (prepared.cacheDir && prepared.cacheKey) {
			const store = createJsonArtifactStore<CachedParaglidePayload>({
				dir: prepared.cacheDir,
				version: I18N_CACHE_VERSION,
			})
			await store.write(prepared.cacheKey, {
				inputsFingerprint: prepared.inputs,
				outputFingerprint: prepared.output,
				projectFingerprint: prepared.project.fingerprint,
				localeFiles: prepared.localeFiles,
				rolldownModules: modules,
				catalog: prepared.catalog,
			})
		}
		return { project: prepared.project, modules }
	})()
	pendingRolldown.set(root, task)
	try {
		return await task
	} finally {
		pendingRolldown.delete(root)
	}
}

/** The Vite plugin accepts an inlang project. Feed it the same detached catalog as the declarations. */
export function createParaglideCatalogFs(
	{ settings, bundles }: CatalogInput,
	logicalRoot: string,
): typeof fs {
	const messages = bundles.flatMap((bundle) => bundle.messages)
	const rows = {
		bundles: bundles.map(({ id, declarations, description }) => ({
			id,
			declarations,
			description,
		})),
		messages: messages.map(({ bundle_id, locale, selectors }) => ({
			bundleId: bundle_id,
			locale,
			selectors,
		})),
		variants: messages.flatMap(({ bundle_id, locale, variants }) =>
			variants.map(({ matches, pattern }) => ({
				messageBundleId: bundle_id,
				messageLocale: locale,
				matches,
				pattern,
			})),
		),
	} satisfies Awaited<ReturnType<NonNullable<InlangPlugin['importFiles']>>>
	const inputs = new Map<string, Buffer | undefined>([
		[
			resolve(logicalRoot, PLUXEL_PARAGLIDE_SETTINGS),
			Buffer.from(JSON.stringify({ ...settings, modules: ['./catalog-plugin.js'] })),
		],
		// The validated catalog already carries the merged descriptions.
		[resolve(logicalRoot, 'project.inlang/descriptions.json'), undefined],
		[resolve(logicalRoot, 'catalog-plugin.js'), Buffer.from(catalogPlugin)],
		[resolve(logicalRoot, 'catalog.json'), Buffer.from(JSON.stringify(rows))],
	])
	return createSnapshotFileSystem(inputs)
}

// The module source stays constant across builds. Only the resource contains project data.
const catalogPlugin = `export default {
	key: 'plugin.pluxel.catalog',
	toBeImportedFiles: ({ settings }) => [{ path: './catalog.json', locale: settings.baseLocale }],
	importFiles: ({ files }) => JSON.parse(new TextDecoder().decode(files[0].content))
}`

export async function prepareParaglidePackage(
	packageRoot: string,
): Promise<PreparedPackage | undefined> {
	const root = await files.realpath(packageRoot)
	const active = pending.get(root)
	if (active) return active
	const task = compilePackage(root)
	pending.set(root, task)
	try {
		return await task
	} finally {
		pending.delete(root)
	}
}

async function compilePackage(packageRoot: string): Promise<PreparedPackage | undefined> {
	const manifestPath = resolve(packageRoot, 'package.json')
	const manifest = await files.readFile(manifestPath, 'utf8').catch(optionalMissingFile)
	const imports: unknown = manifest === undefined ? undefined : JSON.parse(manifest)?.imports
	const issues = await readParaglideManifestIssues(packageRoot, imports, false)
	if (issues.length > 0) {
		const hint = issues.some(({ edit }) => edit) ? '\nRun pluxel lint --fix.' : ''
		throw new ParaglideManifestError(
			`[pluxel:i18n] ${manifestPath}:\n${issues.map(({ message }) => message).join('\n')}${hint}`,
		)
	}
	const config = await readProjectConfiguration(packageRoot)
	if (!config) return undefined
	try {
		const inputs = new Map<string, Buffer | undefined>([[config.settingsPath, config.settings]])
		for (const file of config.inputPaths) {
			inputs.set(file, await files.readFile(file).catch(optionalMissingFile))
		}
		const inputsFingerprint = fingerprintFiles(packageRoot, inputs)
		const previousOutput = await readGeneratedFiles(config.outdir)
		const previousOutputFingerprint = fingerprintFiles(config.outdir, previousOutput)
		const previous = config.hasRemoteModules ? undefined : compiled.get(packageRoot)
		if (previous?.inputs === inputsFingerprint && previous.output === previousOutputFingerprint) {
			return previous
		}

		const versions = await readParaglideToolVersions()
		const moduleVersions = await readInstalledInlangModuleVersions(packageRoot, config.npmModules)
		const sources = [...config.sourcePaths].filter((file) => inputs.get(file) !== undefined)
		const cacheDir = resolve(packageRoot, '.pluxel/plugin-artifacts/i18n')
		const cacheKey = createHash('sha256')
			.update(
				JSON.stringify({
					versions,
					moduleVersions,
					inputsFingerprint,
					compilerOptions: pluxelParaglideCompilerOptions,
					indexJavaScript,
					indexDeclaration,
				}),
			)
			.digest('hex')

		if (!config.hasRemoteModules) {
			const store = createJsonArtifactStore<CachedParaglidePayload>({
				dir: cacheDir,
				version: I18N_CACHE_VERSION,
			})
			const cached = await store.read(cacheKey)
			if (
				cached &&
				cached.inputsFingerprint === inputsFingerprint &&
				cached.localeFiles &&
				typeof cached.localeFiles === 'object' &&
				cached.catalog
			) {
				if (previousOutputFingerprint !== cached.outputFingerprint) {
					await publishGeneratedFiles(config.outdir, cached.localeFiles, previousOutput)
				}
				const project = Object.freeze({
					...describeProject(config, sources),
					fingerprint: cached.projectFingerprint,
				})
				const restored: PreparedPackage = {
					inputs: inputsFingerprint,
					output: cached.outputFingerprint,
					project,
					catalog: cached.catalog,
					cacheDir,
					cacheKey,
					localeFiles: cached.localeFiles,
					rolldownModules: cached.rolldownModules,
				}
				compiled.set(packageRoot, restored)
				return restored
			}
		}

		const observed = new Set<string>()
		let hadUntrackedRead = false
		const catalogFs = createSnapshotFileSystem(inputs, observed, () => {
			hadUntrackedRead = true
		})
		const { createCatalogLoader } = await import('@inlang/sdk/catalog')
		const catalog = await createCatalogLoader({
			path: dirname(config.settingsPath),
			fs: catalogFs,
		}).load()
		const importErrors = catalog.diagnostics.filter((error) => error.name === 'PluginImportError')
		if (importErrors.length > 0) {
			throw new AggregateError(importErrors, importErrors.map((error) => error.message).join('\n'))
		}
		if (catalog.type !== 'reset') throw new Error('Expected a fresh inlang catalog')
		if (!config.messagePaths.every((file) => observed.has(file))) {
			throw new Error(
				`An inlang module must load the message files declared in ${MESSAGE_FORMAT_KEY}.pathPattern; add @inlang/plugin-message-format to modules`,
			)
		}
		assertEnglishTranslationsComplete(catalog.bundles)

		const { compileCatalog } = await import('@inlang/paraglide-js')
		const input = { settings: catalog.settings, bundles: [...catalog.bundles] }
		const generated = await compileCatalog({
			catalog: input,
			projectPath: dirname(config.settingsPath),
			compilerOptions: {
				...pluxelParaglideCompilerOptions,
				// Host admission owns the watcher, so prepare the upstream Vite serve layout here.
				outputStructure: 'locale-modules',
				emitTsDeclarations: true,
			},
		})
		generated['index.js'] = indexJavaScript
		generated['index.d.ts'] = indexDeclaration
		generated['package.json'] = '{ "type": "module" }\n'
		const outputFingerprint = fingerprintFiles(config.outdir, Object.entries(generated))
		const projectFingerprint = createHash('sha256')
			.update(`paraglide-vite:${versions.paraglide}\n`)
			.update(inputsFingerprint)
			.update(outputFingerprint)
			.digest('hex')
		const project = Object.freeze({
			...describeProject(config, sources),
			fingerprint: projectFingerprint,
		})
		await publishGeneratedFiles(config.outdir, generated, previousOutput)
		const cacheable = !config.hasRemoteModules && !hadUntrackedRead
		const prepared: PreparedPackage = {
			inputs: inputsFingerprint,
			output: outputFingerprint,
			project,
			catalog: input,
			cacheDir: cacheable ? cacheDir : undefined,
			cacheKey: cacheable ? cacheKey : undefined,
			localeFiles: generated,
		}
		if (cacheable) {
			const store = createJsonArtifactStore<CachedParaglidePayload>({
				dir: cacheDir,
				version: I18N_CACHE_VERSION,
			})
			await store.write(cacheKey, {
				inputsFingerprint,
				outputFingerprint,
				projectFingerprint,
				localeFiles: generated,
				catalog: input,
			})
			compiled.set(packageRoot, prepared)
		} else {
			compiled.delete(packageRoot)
		}
		return prepared
	} catch (cause) {
		compiled.delete(packageRoot)
		throw new Error(`[pluxel:i18n] Failed to compile ${config.settingsPath}: ${String(cause)}`, {
			cause,
		})
	}
}

async function readProjectConfiguration(
	packageRoot: string,
): Promise<ProjectConfiguration | undefined> {
	const root = resolve(packageRoot)
	const settingsPath = resolve(root, PLUXEL_PARAGLIDE_SETTINGS)
	const projectDir = dirname(settingsPath)
	const outdir = resolve(root, PLUXEL_PARAGLIDE_OUTDIR)
	const settings = await files.readFile(settingsPath).catch(optionalMissingFile)
	if (!settings) {
		const project = await files.stat(projectDir).catch(optionalMissingFile)
		if (!project) return undefined
		throw new Error(`[pluxel:i18n] Missing ${settingsPath}`)
	}

	try {
		const data: unknown = JSON.parse(settings.toString('utf8'))
		if (!isRecord(data)) throw new Error('Expected a JSON object')
		const { baseLocale, locales, modules } = data
		if (
			!isStringArray(locales) ||
			typeof baseLocale !== 'string' ||
			!locales.includes(baseLocale) ||
			locales.some((locale) => !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/i.test(locale))
		) {
			throw new Error('Expected locales to contain valid locale tags, including baseLocale')
		}
		const normalized = new Set(locales.map((locale) => locale.toLowerCase().replaceAll('_', '-')))
		if (normalized.size !== locales.length) throw new Error('Expected distinct locale tags')
		if (!locales.includes('en')) throw new Error('Expected locales to include "en"')
		if (!isStringArray(modules) || modules.length === 0) {
			throw new Error('Expected modules to include @inlang/plugin-message-format')
		}
		const messageFormat = data[MESSAGE_FORMAT_KEY]
		const pathPattern = isRecord(messageFormat) ? messageFormat.pathPattern : undefined
		const patterns = typeof pathPattern === 'string' ? [pathPattern] : pathPattern
		if (
			!isStringArray(patterns) ||
			patterns.length === 0 ||
			patterns.some(
				(pattern) =>
					!/\{(?:locale|languageTag)\}/.test(pattern) ||
					!pattern.endsWith('.json') ||
					/[*?]/.test(pattern),
			)
		) {
			throw new Error(
				`Expected ${MESSAGE_FORMAT_KEY}.pathPattern to be a JSON file path or an array of JSON file paths containing {locale}; list each split catalog explicitly`,
			)
		}
		const messagePaths = [
			...new Set(
				patterns.flatMap((pattern) =>
					locales.map((locale) => resolve(root, pattern.replaceAll(LOCALE_PLACEHOLDER, locale))),
				),
			),
		].sort()
		if (messagePaths.some((file) => isWithin(outdir, file))) {
			throw new Error(
				`Message files must live outside the generated ${PLUXEL_PARAGLIDE_OUTDIR} directory`,
			)
		}
		const descriptions = resolve(projectDir, 'descriptions.json')
		const hasRemoteModules = modules.some(
			(module) =>
				REMOTE_MODULE_URL_RE.test(module) ||
				(/^[a-z][a-z0-9+.-]*:/i.test(module) && !module.startsWith('file:')),
		)
		const localModules: string[] = []
		const npmModules: string[] = []
		for (const module of modules) {
			if (REMOTE_MODULE_URL_RE.test(module)) continue
			if (module.startsWith('file:')) {
				localModules.push(resolve(fileURLToPath(module)))
			} else if (/^[a-z][a-z0-9+.-]*:/i.test(module)) {
				continue
			} else if (module.startsWith('.') || isAbsolute(module)) {
				localModules.push(resolve(root, module))
			} else {
				npmModules.push(module)
			}
		}
		npmModules.sort()
		const sourcePaths = new Set([
			settingsPath,
			descriptions,
			...messagePaths,
			...localModules.filter((file) => !file.split('/').includes('node_modules')),
		])
		const inputPaths = [...new Set([descriptions, ...messagePaths, ...localModules])]
		return {
			packageRoot: root,
			settingsPath,
			outdir,
			settings,
			messagePaths,
			sourcePaths,
			inputPaths,
			npmModules,
			hasRemoteModules,
		}
	} catch (cause) {
		throw new Error(`[pluxel:i18n] Invalid ${settingsPath}: ${String(cause)}`, { cause })
	}
}

async function readInstalledInlangModuleVersions(
	packageRoot: string,
	modules: readonly string[],
): Promise<Array<[string, string, string]>> {
	if (modules.length === 0) return []
	const fromManifest = resolve(packageRoot, 'package.json')
	return Promise.all(
		modules.map(async (specifier): Promise<[string, string, string]> => {
			const pkgName = specifier.startsWith('@')
				? specifier.split('/').slice(0, 2).join('/')
				: specifier.split('/', 1)[0]!
			const manifestPath =
				tryFindPackageJSON(pkgName, fromManifest) ?? tryFindPackageJSON(pkgName, import.meta.url)
			if (!manifestPath) return [specifier, 'unresolved', 'unresolved']
			try {
				const realManifest = await files.realpath(manifestPath)
				const parsed = JSON.parse(await files.readFile(realManifest, 'utf8')) as {
					version?: unknown
				}
				return [
					specifier,
					realManifest,
					typeof parsed.version === 'string' ? parsed.version : 'unknown',
				]
			} catch {
				return [specifier, manifestPath, 'unknown']
			}
		}),
	)
}

function describeProject(config: ProjectConfiguration, sources: string[]): PluxelParaglideProject {
	const watchFiles = config.sourcePaths
	return Object.freeze({
		packageRoot: config.packageRoot,
		settingsPath: config.settingsPath,
		outdir: config.outdir,
		sources: Object.freeze(sources.sort()),
		watchFiles: Object.freeze([...watchFiles].sort()),
		watchRoots: Object.freeze([...new Set([...config.sourcePaths].map(dirname))].sort()),
		matchesSource: (file: string) => {
			const path = resolve(file)
			return (
				watchFiles.has(path) ||
				(dirname(path) === dirname(config.settingsPath) && isParaglideConfigName(basename(path)))
			)
		},
	})
}

function createSnapshotFileSystem(
	inputs: ReadonlyMap<string, Buffer | undefined>,
	observed?: Set<string>,
	onUntrackedRead?: () => void,
): typeof fs {
	// The SDK reads the same settings and resource bytes used for the revision.
	const readFile = async (
		file: fs.PathLike | files.FileHandle,
		options?: BufferEncoding | { encoding?: BufferEncoding | null } | null,
	) => {
		const path = typeof file === 'string' ? resolve(file) : undefined
		if (!path || !inputs.has(path)) {
			onUntrackedRead?.()
			return files.readFile(file, options ?? null)
		}
		observed?.add(path)
		const contents = inputs.get(path)
		if (!contents) throw Object.assign(new Error(`No such file: ${path}`), { code: 'ENOENT' })
		const encoding = typeof options === 'string' ? options : options?.encoding
		return encoding ? contents.toString(encoding) : Buffer.from(contents)
	}
	return { ...fs, promises: { ...files, readFile: readFile as typeof files.readFile } }
}

function assertEnglishTranslationsComplete(
	bundles: readonly CatalogInput['bundles'][number][],
): void {
	const missing = bundles
		.filter(
			(bundle) =>
				!bundle.messages.some((message) => message.locale === 'en' && message.variants.length > 0),
		)
		.map((bundle) => bundle.id)
		.sort()
	if (missing.length === 0) return
	const preview = missing.slice(0, MAX_REPORTED_MISSING_ENGLISH_KEYS).join(', ')
	const remainder =
		missing.length > MAX_REPORTED_MISSING_ENGLISH_KEYS
			? ` (+${missing.length - MAX_REPORTED_MISSING_ENGLISH_KEYS} more)`
			: ''
	throw new Error(
		`Missing "en" translations for ${missing.length} message key(s): ${preview}${remainder}`,
	)
}

function isWithin(directory: string, file: string): boolean {
	const path = relative(directory, file)
	return path !== '..' && !path.startsWith('../') && !isAbsolute(path)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.length > 0)
	)
}

function optionalMissingFile(error: NodeJS.ErrnoException): undefined {
	if (error.code !== 'ENOENT') throw error
	return undefined
}

function fingerprintFiles(
	root: string,
	entries: Iterable<readonly [string, string | Buffer | undefined]>,
): string {
	const hash = createHash('sha256')
	const namesAndHashes = [...entries].map(
		([file, content]) =>
			[
				relative(root, resolve(root, file)),
				content === undefined ? null : createHash('sha256').update(content).digest('hex'),
			] as const,
	)
	namesAndHashes.sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1))
	return hash.update(JSON.stringify(namesAndHashes)).digest('hex')
}

async function readGeneratedFiles(outdir: string): Promise<Map<string, string>> {
	const entries = await files
		.readdir(outdir, { recursive: true, withFileTypes: true })
		.catch(optionalMissingFile)
	const output = new Map<string, string>()
	for (const entry of entries ?? []) {
		if (entry.isDirectory()) continue
		const file = resolve(entry.parentPath, entry.name)
		const contents = await files.readFile(file, 'utf8').catch(optionalMissingFile)
		if (contents !== undefined) output.set(relative(outdir, file), contents)
	}
	return output
}

async function publishGeneratedFiles(
	outdir: string,
	generated: Record<string, string>,
	previous: ReadonlyMap<string, string>,
): Promise<void> {
	const changed = Object.entries(generated).filter(
		([file, contents]) => previous.get(file) !== contents,
	)
	const stale = [...previous.keys()].filter((file) => !Object.hasOwn(generated, file))
	if (changed.length > 0) {
		const parent = dirname(outdir)
		await files.mkdir(parent, { recursive: true })
		const stage = await files.mkdtemp(resolve(parent, 'i18n-write-'))
		try {
			await Promise.all(
				changed.map(async ([file, contents]) => {
					const staged = resolve(stage, file)
					await files.mkdir(dirname(staged), { recursive: true })
					await files.writeFile(staged, contents, 'utf8')
				}),
			)
			for (const [file] of changed) {
				const destination = resolve(outdir, file)
				await files.mkdir(dirname(destination), { recursive: true })
				await files.rename(resolve(stage, file), destination)
			}
		} finally {
			await files.rm(stage, { recursive: true, force: true })
		}
	}
	for (const file of stale) await files.rm(resolve(outdir, file), { force: true })
}

const indexJavaScript = `import { baseLocale, isLocale, locales } from './runtime.js'

export { baseLocale, isLocale, locales }

function normalizeLocale(locale) {
	return locale.trim().replaceAll('_', '-').toLowerCase()
}

const normalizedLocales = new Map(locales.map((locale) => [normalizeLocale(locale), locale]))

export function resolveLocale(requested) {
	if (requested == null) return baseLocale
	if (isLocale(requested)) return requested
	let candidate = normalizeLocale(requested)
	while (candidate) {
		const locale = normalizedLocales.get(candidate)
		if (locale !== undefined) return locale
		const separator = candidate.lastIndexOf('-')
		if (separator === -1) break
		candidate = candidate.slice(0, separator)
	}
	return baseLocale
}

const TEXT_LOCALES = Symbol.for('pluxel.i18n.textLocales')
const frozenLocales = Object.freeze([...locales])

export function text(message) {
	const resolve = (locale) => message({}, { locale: resolveLocale(locale) })
	Object.defineProperty(resolve, TEXT_LOCALES, { value: frozenLocales })
	if ((import.meta.pluxel?.catalog ?? 'open') === 'open') {
		let digest
		Object.defineProperty(resolve, Symbol.for('pluxel.i18n.textIdentity'), {
			get() {
				return (digest ??= frozenLocales.map((locale) => locale + '\\0' + message({}, { locale })).join('\\0'))
			},
		})
	}
	return resolve
}
`

const indexDeclaration = `import type { Locale, LocalizedString } from './runtime.js'

export { baseLocale, isLocale, locales } from './runtime.js'
export type { Locale }

/** Finds the closest supported locale, using the project base locale as the fallback. */
export declare function resolveLocale(requested?: string | null): Locale

/** Wraps a zero-argument Paraglide message function as a locale-aware text resolver. */
export declare function text(
	message: (inputs?: Record<string, never>, options?: { locale?: Locale }) => LocalizedString,
): (locale?: string) => string
`
