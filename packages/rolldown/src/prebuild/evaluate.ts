import { isBuiltin } from 'node:module'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { HostRuntime } from '@pluxel/core/plugin-targets'
import { ResolverFactory } from 'oxc-resolver'
import { rolldown } from 'rolldown'
import { readPackageName, sourceExtensionAliases } from '../artifacts/node-module-imports'
import { i18nRolldownPlugin } from '../i18n/rolldown-plugin'
import { createPluxelMetaDefine } from '../targets/runtime-meta'
import {
	discoverDerivedFactories,
	extractModuleDeclarations,
	type PrebuildSourceModule,
	type SlicedModule,
} from './slice'
import type { PluxelEvaluateDeclarationsOptions, PluxelEvaluateTransform } from './types'

export type { PrebuildSourceModule }

export type PrebuildHostResolve = (
	source: string,
	importer?: string,
) => Promise<{ readonly id: string; readonly external: boolean } | null>

export type PrebuildEvaluateEnvironment = Readonly<{
	/**
	 * Exact compile-time `HostRuntime` to fold during application builds.
	 * Omit during target-neutral package prebuilds (`vp pack`); any user declaration slice
	 * referencing `import.meta.pluxel` will then fail closed rather than silently folding to Node.
	 */
	runtime?: HostRuntime
	allModulesById?: ReadonlyMap<string, string>
	hostResolve?: PrebuildHostResolve
	/** Execution timeout for the isolated Node Worker in milliseconds. @defaultValue 30_000 */
	timeoutMs?: number
}>

const DEFAULT_EVAL_TIMEOUT_MS = 30_000
const isSourceRuntime = import.meta.url.endsWith('.ts')

/** Single authority for canonical framework packages bundled into the evaluator Worker realm. */
const CANONICAL_FRAMEWORK_SHORT_NAMES = [
	'core',
	'context',
	'commands',
	'host',
	'services',
	'workbench',
	'test',
] as const

const CANONICAL_FRAMEWORK_PACKAGES = new Set<string>(
	CANONICAL_FRAMEWORK_SHORT_NAMES.map((name) => `@pluxel/${name}`),
)

const FRAMEWORK_PATH_SEGMENTS = CANONICAL_FRAMEWORK_SHORT_NAMES.flatMap((name) => [
	`/packages/${name}/`,
	`/node_modules/@pluxel/${name}/`,
])

function isFrameworkRuntimeFile(id: string): boolean {
	const normalized = id.replaceAll('\\', '/')
	return FRAMEWORK_PATH_SEGMENTS.some((segment) => normalized.includes(segment))
}

function createFrameworkResolver(): ResolverFactory {
	return new ResolverFactory({
		conditionNames: isSourceRuntime
			? ['@pluxel/source', 'development', 'node', 'import', 'module', 'default']
			: ['node', 'import', 'module', 'default'],
		mainFields: ['module', 'main'],
		extensions: isSourceRuntime
			? ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.cjs', '.json']
			: ['.mjs', '.js', '.mts', '.ts', '.tsx', '.jsx', '.cjs', '.json'],
		extensionAlias: sourceExtensionAliases,
	})
}

function createSourceResolver(): ResolverFactory {
	return new ResolverFactory({
		conditionNames: isSourceRuntime
			? ['@pluxel/hmr', '@pluxel/source', 'node', 'import', 'module', 'default']
			: ['@pluxel/hmr', 'node', 'import', 'module', 'default'],
		mainFields: ['module', 'main'],
		extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.cjs', '.json'],
		extensionAlias: sourceExtensionAliases,
	})
}

function resolveCanonicalFrameworkPath(
	resolver: ResolverFactory,
	root: string,
	specifier: string,
	baseDir?: string,
): string | undefined {
	if (isSourceRuntime) {
		const pkgSegment = specifier.startsWith('@pluxel/')
			? specifier.slice('@pluxel/'.length).split('/', 1)[0]
			: undefined
		const siblingPkgRoot = pkgSegment
			? resolve(import.meta.dirname, '../../..', pkgSegment)
			: undefined
		return (
			(siblingPkgRoot ? resolver.sync(siblingPkgRoot, specifier).path : undefined) ??
			resolver.sync(import.meta.dirname, specifier).path ??
			(baseDir ? resolver.sync(baseDir, specifier).path : undefined) ??
			resolver.sync(root, specifier).path
		)
	}
	return (
		resolver.sync(root, specifier).path ??
		(baseDir ? resolver.sync(baseDir, specifier).path : undefined) ??
		resolver.sync(import.meta.dirname, specifier).path
	)
}

function isModuleInExcludedRoots(
	moduleId: string,
	excludedRoots: ReadonlySet<string> | undefined,
): boolean {
	if (!excludedRoots || excludedRoots.size === 0) return false
	for (const root of excludedRoots) {
		if (moduleId === root || moduleId.startsWith(root + sep)) return true
	}
	return false
}

/**
 * Discover and evaluate top-level declarative bindings (including cross-module factory wrappers)
 * inside a short-lived, isolated Node `Worker` without writing temp files or leaking ESM cache.
 */
export async function evaluateDeclarations<T = unknown>(
	root: string,
	modules: readonly PrebuildSourceModule[],
	options: PluxelEvaluateDeclarationsOptions & { readonly transform: PluxelEvaluateTransform },
	env?: PrebuildEvaluateEnvironment,
): Promise<T | undefined>
export async function evaluateDeclarations<T = unknown>(
	root: string,
	modules: readonly PrebuildSourceModule[],
	options: PluxelEvaluateDeclarationsOptions & { readonly transform?: undefined },
	env?: PrebuildEvaluateEnvironment,
): Promise<readonly T[]>
export async function evaluateDeclarations<T = unknown>(
	root: string,
	modules: readonly PrebuildSourceModule[],
	options: PluxelEvaluateDeclarationsOptions,
	env?: PrebuildEvaluateEnvironment,
): Promise<T | readonly T[] | undefined> {
	const { sources, importedName, excludePackageRoots, transform } = options
	if (!Array.isArray(sources) || sources.length === 0 || !importedName) {
		throw new TypeError(
			'[pluxel:prebuild] evaluateDeclarations requires non-empty sources and importedName',
		)
	}
	if (
		transform !== undefined &&
		(!transform ||
			typeof transform !== 'object' ||
			typeof transform.module !== 'string' ||
			!transform.module.trim() ||
			typeof transform.exportName !== 'string' ||
			!transform.exportName.trim())
	) {
		throw new TypeError(
			'[pluxel:prebuild] evaluateDeclarations transform requires non-empty module and exportName',
		)
	}

	const runtime = env?.runtime
	const timeoutMs = env?.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS
	const sourceResolver = createSourceResolver()
	const frameworkResolver = createFrameworkResolver()
	const sourceSet = new Set(sources)

	// Pass 1: Propagate derived factory exports across reachable modules (including `export *`).
	const exportedFactories = discoverDerivedFactories(
		modules,
		sourceSet,
		importedName,
		sourceResolver,
	)

	// Pass 2: Extract top-level calls (direct or factory-wrapped) and fail fast on dynamic calls.
	const slices: SlicedModule[] = []
	for (let index = 0; index < modules.length; index++) {
		const mod = modules[index]!
		const resolvedId = resolve(mod.id)
		if (isModuleInExcludedRoots(resolvedId, excludePackageRoots)) continue
		const extracted = extractModuleDeclarations(
			mod.code,
			resolvedId,
			sourceSet,
			importedName,
			exportedFactories,
			sourceResolver,
		)
		if (!extracted) continue
		if (runtime === undefined && extracted.mentionsPluxelMeta) {
			throw new Error(
				`[pluxel:prebuild] Runtime-dependent ${importedName}() declaration at ${resolvedId} references \`import.meta.pluxel\`, which cannot be prebuilt target-neutrally during \`vp pack\`. Keep package-stage declarations runtime-neutral or run this prebuild contributor at application build time.`,
			)
		}
		slices.push({
			virtualId: `\0pluxel:prebuild-slice:${index}:${resolvedId}`,
			originId: resolvedId,
			code: extracted.code,
			mentionsPluxelMeta: extracted.mentionsPluxelMeta,
		})
	}

	if (slices.length === 0) {
		return transform ? undefined : Object.freeze([])
	}

	const sliceByVirtualId = new Map(slices.map((item) => [item.virtualId, item]))
	const moduleCodeByPath = new Map(modules.map((item) => [resolve(item.id), item.code]))
	const allModulesById = env?.allModulesById
	const hostResolve = env?.hostResolve
	const entryId = '\0pluxel:prebuild-eval-entry'

	const build = await rolldown({
		cwd: root,
		input: entryId,
		platform: 'node',
		...(runtime !== undefined
			? {
					transform: {
						define: createPluxelMetaDefine(runtime),
					},
				}
			: {}),
		treeshake: {
			moduleSideEffects: false,
		},
		plugins: [
			i18nRolldownPlugin(root),
			{
				name: 'pluxel:prebuild-slice-loader',
				async resolveId(source, importer) {
					if (source === entryId) return entryId
					if (sliceByVirtualId.has(source)) return source
					if (source.startsWith('node:') || isBuiltin(source)) {
						return { id: source, external: true }
					}
					if (source.startsWith('cloudflare:')) return '\0pluxel:prebuild-empty-stub'

					const realImporter =
						importer && sliceByVirtualId.has(importer)
							? sliceByVirtualId.get(importer)!.originId
							: importer && !importer.startsWith('\0')
								? importer
								: resolve(root, 'package.json')
					const baseDir = dirname(realImporter)

					// Bundle canonical @pluxel framework runtime packages into the SAME single Worker chunk
					// so WeakMap registries (PluginRef, CommandDef, etc.) share one identity naturally.
					const pkgName = readPackageName(source)
					if (pkgName && CANONICAL_FRAMEWORK_PACKAGES.has(pkgName)) {
						const hit = resolveCanonicalFrameworkPath(frameworkResolver, root, source, baseDir)
						if (hit) return resolve(hit)
					}

					if (allModulesById?.has(source)) return source

					if (hostResolve) {
						const hostImporter =
							importer && sliceByVirtualId.has(importer) ? realImporter : importer
						const resolved = await hostResolve(source, hostImporter).catch((): null => null)
						if (resolved && !resolved.external) {
							if (allModulesById?.has(resolved.id)) return resolved.id
							const clean = resolved.id.split('?', 1)[0]!
							if (isAbsolute(clean)) {
								if (clean.endsWith('.node')) {
									return { id: pathToFileURL(clean).href, external: true }
								}
								return resolve(clean)
							}
						}
					}

					if (source.startsWith('.') || source.startsWith('#') || isAbsolute(source)) {
						const hit = sourceResolver.sync(baseDir, source).path
						if (hit) return resolve(hit)
						return null
					}

					const hit =
						sourceResolver.sync(baseDir, source).path ?? sourceResolver.sync(root, source).path
					if (hit) {
						if (hit.endsWith('.node')) {
							return { id: pathToFileURL(hit).href, external: true }
						}
						return resolve(hit)
					}
					return null
				},
				load(id) {
					if (id === entryId) {
						const imports = slices
							.map(
								(slice, i) =>
									`import { __pluxel_extracted as __s${i} } from ${JSON.stringify(slice.virtualId)};`,
							)
							.join('\n')
						const spreads = slices.map((_, i) => `...__s${i}`).join(', ')
						const transformImport = transform
							? `import { ${transform.exportName} as __pluxel_transform } from ${JSON.stringify(transform.module)};\n`
							: ''
						const transformArgs =
							transform?.args && transform.args.length > 0
								? `, ...${JSON.stringify(transform.args)}`
								: ''
						const produceExpr = transform
							? `await __pluxel_transform(__pluxel_all${transformArgs})`
							: '__pluxel_all'
						return [
							`import { parentPort } from 'node:worker_threads';`,
							transformImport,
							imports,
							`const __pluxel_all = [${spreads}];`,
							`try {`,
							`  const __pluxel_value = ${produceExpr};`,
							`  parentPort.postMessage({ ok: true, value: __pluxel_value });`,
							`} catch (error) {`,
							`  parentPort.postMessage({`,
							`    ok: false,`,
							`    name: error instanceof Error ? error.name : 'Error',`,
							`    message: error instanceof Error ? error.message : String(error),`,
							`    stack: error instanceof Error ? error.stack : undefined,`,
							`  });`,
							`}`,
						].join('\n')
					}
					if (id === '\0pluxel:prebuild-empty-stub') {
						return 'export default {};\n'
					}
					const slice = sliceByVirtualId.get(id)
					if (slice) return slice.code
					if (!isFrameworkRuntimeFile(id)) {
						const fromGraph = allModulesById?.get(id)
						if (fromGraph !== undefined) return fromGraph
						const clean = resolve(id.split('?', 1)[0]!)
						const existing = moduleCodeByPath.get(clean)
						if (existing !== undefined) return existing
					}
					return null
				},
			},
		],
	})

	try {
		const generated = await build.generate({
			format: 'esm',
			codeSplitting: false,
		})
		const chunk = generated.output.find((item) => item.type === 'chunk')
		if (!chunk || chunk.type !== 'chunk') {
			return transform ? undefined : Object.freeze([])
		}
		const evaluated = await runInIsolatedWorker<T | readonly T[]>(chunk.code, timeoutMs)
		if (transform) return evaluated as T
		return Object.freeze([...((evaluated as readonly T[] | undefined) ?? [])])
	} finally {
		await build.close()
	}
}

type WorkerOutcome<T> =
	| Readonly<{ ok: true; value: T }>
	| Readonly<{ ok: false; name?: string; message: string; stack?: string }>

async function runInIsolatedWorker<T>(esmCode: string, timeoutMs: number): Promise<T> {
	const worker = new Worker(esmCode, { eval: true })
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await new Promise<T>((resolvePromise, rejectPromise) => {
			let settled = false
			const finishOk = (value: T) => {
				if (settled) return
				settled = true
				resolvePromise(value)
			}
			const finishErr = (error: unknown) => {
				if (settled) return
				settled = true
				rejectPromise(error)
			}
			if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
				timer = setTimeout(() => {
					finishErr(
						new Error(
							`[pluxel:prebuild] Isolated declaration evaluator timed out after ${timeoutMs}ms`,
						),
					)
				}, timeoutMs)
				timer.unref()
			}
			worker.once('message', (msg: WorkerOutcome<T>) => {
				if (msg && typeof msg === 'object' && msg.ok === true) {
					finishOk(msg.value)
					return
				}
				const failed = msg && typeof msg === 'object' && msg.ok === false ? msg : undefined
				const err = new Error(
					failed && typeof failed.message === 'string'
						? failed.message
						: '[pluxel:prebuild] Isolated declaration evaluator failed',
				)
				if (failed && typeof failed.name === 'string') err.name = failed.name
				if (failed && typeof failed.stack === 'string') err.stack = failed.stack
				finishErr(err)
			})
			worker.once('error', (error) => finishErr(error))
			worker.once('exit', (code) => {
				if (!settled) {
					finishErr(
						new Error(
							`[pluxel:prebuild] Isolated declaration evaluator exited unexpectedly with code ${code}`,
						),
					)
				}
			})
		})
	} finally {
		if (timer !== undefined) clearTimeout(timer)
		await worker.terminate().catch((): undefined => undefined)
	}
}
