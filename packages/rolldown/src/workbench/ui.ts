import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync, type Stats } from 'node:fs'
import {
	access,
	copyFile,
	link,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import {
	WORKBENCH_FEDERATION_BUILD_CONTRACT_VERSION,
	WORKBENCH_FEDERATION_MANIFEST_FILE,
	WORKBENCH_PROFILE_VERSION,
	createWorkbenchFederationProducerPlan,
	workbenchFederationBuildOutDir,
	type WorkbenchFederationProducerPlan,
	type WorkbenchFederationTypeAssetPolicy,
} from '@pluxel/core/federation'
import { fdir } from 'fdir'
import { dirname, isAbsolute, relative, resolve } from 'pathe'
import { isArtifactCacheDisabled } from '../cache/artifact-store.ts'
import {
	findNearestTsconfig,
	loadEffectiveTsconfig,
	type EffectiveTsconfig,
} from '../typescript/tsconfig.ts'
import {
	assertWorkbenchFederationProducerCompatibility,
	resolveWorkbenchFederationBridgeEntry,
	resolveWorkbenchFederationShared,
	type ResolvedFederationShared,
} from './build-contract.ts'
import {
	runWorkbenchBuildCacheTransaction,
	runWorkbenchFederationBuild,
	runWorkbenchOutputTransaction,
} from './build-scheduler.ts'
import { validateWorkbenchFederationArtifact } from './artifact.ts'
import { hashWorkbenchRuntimeGraph, type WorkbenchPackageMode } from './semantic-lowering.ts'
import {
	collectAmbientProjectDtsFiles,
	patchWorkbenchManifestTypes,
	resolveDtsStageDir,
	runWorkbenchDtsBuild,
	runWorkbenchViteBuild,
	type WorkbenchViteBuildOptions,
} from './vite-build.ts'

export type BuildWorkbenchFederationProducerOptions = Readonly<{
	plan: WorkbenchFederationProducerPlan
	/** Package root used to resolve generated Bridge entries and producer source dependencies. */
	root?: string
	/** Host application root that provides the fixed shared winners. @defaultValue root */
	applicationRoot?: string
	/**
	 * Development uses source exports and development conditions. Source compilation uses source
	 * exports and production conditions; distribution assembly consumes built package exports.
	 */
	packageMode: WorkbenchPackageMode
	outDir?: string
	/**
	 * Root for Vite and declaration incremental caches.
	 * Development and source compilation default to `.pluxel/vite-workbench-ui-cache` under `root`.
	 * Distribution uses an ephemeral cache unless this is provided.
	 */
	cacheDir?: string
	/**
	 * Optional persistent store for validated immutable producer revisions, allowing repeated
	 * builds after `clean: true` to publish committed outputs without rerunning Vite or TS7 DTS.
	 */
	artifactCacheDir?: string
	minify?: boolean
	sourcemap?: boolean
	/**
	 * Selects whether dynamic type artifacts are part of this producer candidate.
	 * Development defaults to a runtime-only producer; source and distribution default to strict types.
	 */
	typeAssets?: WorkbenchFederationTypeAssetPolicy
	/** Translation fingerprints from the source compilation that produced this plan. */
	i18n?: WorkbenchViteBuildOptions['i18n']
	/**
	 * Prevents a queued Federation build from starting or publishing after abort. An already-running
	 * Vite build finishes before this operation rejects because Vite has no build cancellation API.
	 */
	signal?: AbortSignal
}>

export type WorkbenchFederationProducerBuild = Readonly<{
	outDir: string
	manifestPath: string
	compatibilitySignature: string
}>

const PRODUCER_STAMP_FILE = 'pluxel-producer.json'
const RUNTIME_STAMP_FILE = 'pluxel-runtime.json'
const DTS_CACHE_META_FILE = 'pluxel-dts-cache.json'
const MF_STATS_FILE = 'mf-stats.json'
const MF_TYPES_FOLDER = '@mf-types'
const MF_TYPES_API_FILE = '@mf-types.d.ts'
const MF_TYPES_ZIP_FILE = '@mf-types.zip'
const WORKBENCH_ARTIFACT_CACHE_KEEP = 3
const WORKBENCH_RUNTIME_CACHE_VERSION = 1
const WORKBENCH_DTS_CACHE_VERSION = 1
const STALE_TEMP_AGE_MS = 5 * 60 * 1000
const FILE_IO_BATCH_SIZE = 64
const DTS_FILE_RE = /\.d\.[cm]?ts(?:\.map)?$/i
const LOCKFILE_NAMES = [
	'pnpm-lock.yaml',
	'package-lock.json',
	'yarn.lock',
	'bun.lock',
	'bun.lockb',
] as const

const requireFromHere = createRequire(import.meta.url)
let cachedWorkbenchToolVersions: string | undefined
let cachedWorkbenchRuntimeToolVersions: string | undefined
let cachedTypeScriptToolVersion: string | undefined
const cachedLockfileHashes = new Map<
	string,
	{ mtimeMs: number; ctimeMs: number; size: number; ino: number; digest: string }
>()

function readToolchainVersion(specifier: string): string {
	try {
		const pkgPath = requireFromHere.resolve(`${specifier}/package.json`)
		const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
		return typeof parsed.version === 'string' ? parsed.version : 'unknown'
	} catch {
		return 'unknown'
	}
}

function workbenchToolVersions(): string {
	if (cachedWorkbenchToolVersions !== undefined) return cachedWorkbenchToolVersions
	cachedWorkbenchToolVersions = JSON.stringify({
		vite: readToolchainVersion('vite'),
		typescript: readToolchainVersion('typescript'),
		moduleFederationVite: readToolchainVersion('@module-federation/vite'),
		runtimeCacheVersion: WORKBENCH_RUNTIME_CACHE_VERSION,
		dtsCacheVersion: WORKBENCH_DTS_CACHE_VERSION,
	})
	return cachedWorkbenchToolVersions
}

function workbenchRuntimeToolVersions(): string {
	if (cachedWorkbenchRuntimeToolVersions !== undefined) return cachedWorkbenchRuntimeToolVersions
	cachedWorkbenchRuntimeToolVersions = JSON.stringify({
		vite: readToolchainVersion('vite'),
		moduleFederationVite: readToolchainVersion('@module-federation/vite'),
		bridgeReact: readToolchainVersion('@module-federation/bridge-react'),
		runtimeCacheVersion: WORKBENCH_RUNTIME_CACHE_VERSION,
	})
	return cachedWorkbenchRuntimeToolVersions
}

function workbenchTypeScriptVersion(): string {
	if (cachedTypeScriptToolVersion !== undefined) return cachedTypeScriptToolVersion
	cachedTypeScriptToolVersion = JSON.stringify({
		typescript: readToolchainVersion('typescript'),
		nativePreview: readToolchainVersion('@typescript/native-preview'),
		dtsCacheVersion: WORKBENCH_DTS_CACHE_VERSION,
	})
	return cachedTypeScriptToolVersion
}

type ProducerStamp = Readonly<{
	profile: typeof WORKBENCH_PROFILE_VERSION
	buildContract: typeof WORKBENCH_FEDERATION_BUILD_CONTRACT_VERSION
	packageMode: BuildWorkbenchFederationProducerOptions['packageMode']
	producer: string
	buildRevision: string
	exposes: readonly string[]
	compatibilitySignature: string
	minify: boolean
	sourcemap: boolean
	typeAssets?: WorkbenchFederationTypeAssetPolicy
}>

type RuntimeBundleStamp = Readonly<{
	version: typeof WORKBENCH_RUNTIME_CACHE_VERSION
	profile: typeof WORKBENCH_PROFILE_VERSION
	buildContract: typeof WORKBENCH_FEDERATION_BUILD_CONTRACT_VERSION
	packageMode: BuildWorkbenchFederationProducerOptions['packageMode']
	producer: string
	runtimeRevision: string
	exposes: readonly string[]
	compatibilitySignature: string
	minify: boolean
	sourcemap: boolean
}>

type DtsCacheMeta = Readonly<{
	version: typeof WORKBENCH_DTS_CACHE_VERSION
	key: string
	extraInputs: Record<string, string>
}>

type AmbientDtsInputs = Readonly<{
	ambientProjectDts: readonly string[]
	ambientProjectDtsDigests: readonly (readonly [string, string])[]
	ambientTypes: readonly unknown[]
}>

async function collectAmbientDtsInputs(
	root: string,
	effectiveTsconfig?: EffectiveTsconfig,
): Promise<AmbientDtsInputs> {
	const ambientProjectDts = await collectAmbientProjectDtsFiles(root, effectiveTsconfig)
	const [ambientTypes, ambientProjectDtsDigests] = await Promise.all([
		collectAmbientTypesFingerprint(root, effectiveTsconfig),
		hashFilesRelative(root, ambientProjectDts),
	])
	return { ambientProjectDts, ambientProjectDtsDigests, ambientTypes }
}

export async function buildWorkbenchFederationProducer(
	options: BuildWorkbenchFederationProducerOptions,
): Promise<WorkbenchFederationProducerBuild> {
	const root = resolve(options.root ?? process.cwd())
	const applicationRoot = resolve(options.applicationRoot ?? root)
	const plan = assertPlan(options.plan)
	const typeAssets = resolveTypeAssetPolicy(options)
	const outDir = resolve(root, options.outDir ?? workbenchFederationBuildOutDir(plan))
	const resolvedShared = resolveWorkbenchFederationShared(applicationRoot)
	if (root !== applicationRoot) {
		assertWorkbenchFederationProducerCompatibility(root, resolvedShared.compatibility)
	}
	const compatibilitySignature = resolvedShared.signature
	const result = Object.freeze({
		outDir,
		manifestPath: resolve(outDir, WORKBENCH_FEDERATION_MANIFEST_FILE),
		compatibilitySignature,
	})

	const minify = options.minify ?? true
	const sourcemap = options.sourcemap ?? false
	const declarationRoot = commonDirectory(root, applicationRoot)

	return runWorkbenchOutputTransaction(outDir, async () => {
		if (
			await isCommittedRevision(
				outDir,
				plan,
				resolvedShared,
				options.packageMode,
				typeAssets,
				minify,
				sourcemap,
			)
		) {
			return result
		}
		if (await exists(outDir)) {
			throw new Error(
				`[workbench-ui] immutable producer revision already exists but does not match its plan: ${outDir}`,
			)
		}

		if (options.artifactCacheDir && !isArtifactCacheDisabled()) {
			const nearestTsconfig = findNearestTsconfig(root)
			const tsconfig = nearestTsconfig ? await loadEffectiveTsconfig(nearestTsconfig) : undefined
			// If a tsconfig exists on disk but fails to load/extend, bypass persistent artifact caching safely.
			if (!nearestTsconfig || tsconfig) {
				const tsconfigFiles = tsconfig?.configFiles.map(({ path, digest }): [string, string] => [
					relative(root, path),
					digest,
				])
				const ambientDtsInputs =
					typeAssets === 'required' ? await collectAmbientDtsInputs(root, tsconfig) : undefined
				const cachedDir = resolveArtifactCacheDir(
					root,
					declarationRoot,
					options.artifactCacheDir,
					plan,
					compatibilitySignature,
					options,
					typeAssets,
					minify,
					sourcemap,
					tsconfigFiles,
					ambientDtsInputs,
				)
				await runWorkbenchOutputTransaction(cachedDir, async () => {
					if (
						await isCommittedRevision(
							cachedDir,
							plan,
							resolvedShared,
							options.packageMode,
							typeAssets,
							minify,
							sourcemap,
						)
					) {
						return
					}
					await buildAndCommitProducer({
						root,
						applicationRoot,
						declarationRoot,
						plan,
						options,
						typeAssets,
						resolvedShared,
						compatibilitySignature,
						targetDir: cachedDir,
						replaceInvalid: true,
						loadedTsconfig: { searched: true, path: nearestTsconfig, effective: tsconfig },
						ambientDtsInputs,
					})
				})
				await publishDirectoryAtomic(cachedDir, outDir, {
					preferHardlink: true,
					replaceInvalid: false,
					isValidTarget: (dir) =>
						isCommittedRevision(
							dir,
							plan,
							resolvedShared,
							options.packageMode,
							typeAssets,
							minify,
							sourcemap,
						),
				})
				await pruneArtifactCache(dirname(cachedDir), cachedDir)
				return result
			}
		}

		await buildAndCommitProducer({
			root,
			applicationRoot,
			declarationRoot,
			plan,
			options,
			typeAssets,
			resolvedShared,
			compatibilitySignature,
			targetDir: outDir,
			replaceInvalid: false,
		})
		return result
	})
}

async function buildAndCommitProducer(params: {
	root: string
	applicationRoot: string
	declarationRoot: string
	plan: WorkbenchFederationProducerPlan
	options: BuildWorkbenchFederationProducerOptions
	typeAssets: WorkbenchFederationTypeAssetPolicy
	resolvedShared: ResolvedFederationShared
	compatibilitySignature: string
	targetDir: string
	replaceInvalid: boolean
	loadedTsconfig?: Readonly<{
		searched: true
		path: string | undefined
		effective: EffectiveTsconfig | undefined
	}>
	ambientDtsInputs?: AmbientDtsInputs
}): Promise<void> {
	const {
		root,
		applicationRoot,
		declarationRoot,
		plan,
		options,
		typeAssets,
		resolvedShared,
		compatibilitySignature,
		targetDir,
		replaceInvalid,
	} = params
	const minify = options.minify ?? true
	const sourcemap = options.sourcemap ?? false
	const buildId = randomUUID()
	const candidateDir = `${targetDir}.candidate-${buildId}`
	const cache = resolveBuildCacheDir(root, plan, options, typeAssets, buildId)
	const stageCacheBase = resolveStageCacheBase(root, options, cache.ephemeral)
	const exposes = Object.fromEntries(
		plan.entries.map((entry) => [entry.expose, resolve(root, entry.bridgeEntryPath)]),
	)
	const entryPaths = Object.values(exposes)
	const cleanupDirs: string[] = []

	try {
		if (options.signal?.aborted) throw options.signal.reason
		const runtimeGraph = stageCacheBase
			? await hashWorkbenchRuntimeGraph({
					root,
					entryPaths,
					packageMode: options.packageMode,
					strict: false,
				})
			: undefined

		const ensureRuntimeBundle = async (): Promise<Readonly<{ dir: string }>> => {
			const viteBuildBase: Omit<WorkbenchViteBuildOptions, 'outDir'> = {
				producerRoot: root,
				applicationRoot,
				packageMode: options.packageMode,
				declarationRoot,
				producer: plan.producer,
				exposes,
				cacheDir: cache.dir,
				shared: resolvedShared.shared,
				bridgeReactEntry: resolveWorkbenchFederationBridgeEntry(),
				minify,
				sourcemap,
				typeAssets: 'optional',
				i18n: options.i18n,
				signal: options.signal,
			}

			if (stageCacheBase && runtimeGraph) {
				const runtimeStamp = createRuntimeStamp(
					plan,
					compatibilitySignature,
					options.packageMode,
					minify,
					sourcemap,
					runtimeGraph.digest,
				)
				const runtimeDigest = createHash('sha256')
					.update(
						JSON.stringify({
							...runtimeStamp,
							tools: workbenchRuntimeToolVersions(),
							applicationRootOffset: relative(applicationRoot, root),
							exposeEntries: plan.entries.map((entry) => [entry.expose, entry.bridgeEntryPath]),
							i18n: canonicalI18nFingerprint(options.i18n),
						}),
					)
					.digest('hex')
					.slice(0, 16)
				const runtimeCacheRoot = resolve(stageCacheBase, 'workbench-runtime', plan.producer)
				const runtimeCachedDir = resolve(
					runtimeCacheRoot,
					`${runtimeGraph.digest}-${runtimeDigest}`,
				)
				await runWorkbenchOutputTransaction(runtimeCachedDir, async () => {
					if (
						await isCommittedRuntimeBundle(runtimeCachedDir, runtimeStamp, plan, resolvedShared)
					) {
						return
					}
					const runtimeCandidateDir = `${runtimeCachedDir}.candidate-${buildId}`
					try {
						if (options.signal?.aborted) throw options.signal.reason
						await runWorkbenchBuildCacheTransaction(cache.dir, () =>
							runWorkbenchFederationBuild(applicationRoot, () => {
								if (options.signal?.aborted) throw options.signal.reason
								return runWorkbenchViteBuild({
									...viteBuildBase,
									outDir: runtimeCandidateDir,
								})
							}),
						)
						if (options.signal?.aborted) throw options.signal.reason
						const validation = await validateWorkbenchFederationArtifact(runtimeCandidateDir, {
							plan,
							compatibility: resolvedShared.compatibility,
							typeAssets: 'optional',
						})
						if (validation.valid === false) {
							throw new Error(
								`[workbench-ui] invalid federation producer runtime candidate: ${validation.reason}`,
							)
						}
						await writeFile(
							resolve(runtimeCandidateDir, RUNTIME_STAMP_FILE),
							`${JSON.stringify(runtimeStamp)}\n`,
							'utf8',
						)
						await commitCandidateDirectory(runtimeCandidateDir, runtimeCachedDir, {
							replaceInvalid: true,
							isValidTarget: (dir) =>
								isCommittedRuntimeBundle(dir, runtimeStamp, plan, resolvedShared),
						})
					} catch (error) {
						await rm(runtimeCandidateDir, { recursive: true, force: true })
						throw error
					}
				})
				await pruneArtifactCache(runtimeCacheRoot, runtimeCachedDir)
				return { dir: runtimeCachedDir }
			}

			const runtimeTempDir = `${targetDir}.runtime-${buildId}`
			cleanupDirs.push(runtimeTempDir)
			if (options.signal?.aborted) throw options.signal.reason
			await runWorkbenchBuildCacheTransaction(cache.dir, () =>
				runWorkbenchFederationBuild(applicationRoot, () => {
					if (options.signal?.aborted) throw options.signal.reason
					return runWorkbenchViteBuild({
						...viteBuildBase,
						outDir: runtimeTempDir,
					})
				}),
			)
			return { dir: runtimeTempDir }
		}

		const ensureDtsAssets = async (): Promise<Readonly<{ dir: string }>> => {
			const dtsStageDir = resolveDtsStageDir(cache.dir, declarationRoot, options.packageMode)
			const nearestTsconfig = params.loadedTsconfig
				? params.loadedTsconfig.path
				: findNearestTsconfig(root)
			const effectiveTsconfig = params.loadedTsconfig
				? params.loadedTsconfig.effective
				: nearestTsconfig
					? await loadEffectiveTsconfig(nearestTsconfig)
					: undefined

			if (stageCacheBase && runtimeGraph && (!nearestTsconfig || effectiveTsconfig)) {
				const [ambientDtsInputs, lockfileFingerprint] = await Promise.all([
					params.ambientDtsInputs
						? Promise.resolve(params.ambientDtsInputs)
						: collectAmbientDtsInputs(root, effectiveTsconfig),
					collectLockfileFingerprint(root),
				])
				const { ambientProjectDts, ambientProjectDtsDigests, ambientTypes } = ambientDtsInputs
				const dtsCacheKey = createHash('sha256')
					.update(
						JSON.stringify({
							version: WORKBENCH_DTS_CACHE_VERSION,
							producer: plan.producer,
							packageMode: options.packageMode,
							exposes: plan.entries.map((entry) => [
								entry.expose,
								toPosix(relative(declarationRoot, resolve(root, entry.bridgeEntryPath))),
							]),
							runtimeRevision: runtimeGraph.digest,
							declarationOffset: toPosix(relative(declarationRoot, root)),
							typescript: workbenchTypeScriptVersion(),
							tsconfigFiles:
								effectiveTsconfig?.configFiles.map(({ path, digest }) => [
									toPosix(relative(root, path)),
									digest,
								]) ?? null,
							ambientTypes,
							ambientProjectDts: ambientProjectDtsDigests,
							lockfileFingerprint,
						}),
					)
					.digest('hex')

				const dtsCacheRoot = resolve(stageCacheBase, 'workbench-dts', plan.producer)
				const dtsCachedDir = resolve(dtsCacheRoot, dtsCacheKey.slice(0, 24))
				let committedToCache = false
				let fallbackDir: string | undefined

				await runWorkbenchOutputTransaction(dtsCachedDir, async () => {
					if (await isValidDtsCacheEntry(dtsCachedDir, dtsCacheKey)) {
						committedToCache = true
						return
					}
					const dtsCandidateDir = `${dtsCachedDir}.candidate-${buildId}`
					try {
						if (options.signal?.aborted) throw options.signal.reason
						const dtsBuild = await runWorkbenchBuildCacheTransaction(dtsStageDir, () => {
							if (options.signal?.aborted) throw options.signal.reason
							return runWorkbenchDtsBuild({
								producerRoot: root,
								declarationRoot,
								packageMode: options.packageMode,
								exposes,
								stageDir: dtsStageDir,
								outDir: dtsCandidateDir,
								effectiveTsconfig,
								ambientProjectDts,
								signal: options.signal,
							})
						})
						if (options.signal?.aborted) throw options.signal.reason
						const extraInputs = await collectDtsExtraInputs(
							root,
							dtsBuild.referencedFiles,
							dtsBuild.referencedPackageJsons,
							lockfileFingerprint.length > 0,
						)
						if (extraInputs !== undefined) {
							const meta: DtsCacheMeta = {
								version: WORKBENCH_DTS_CACHE_VERSION,
								key: dtsCacheKey,
								extraInputs,
							}
							await writeFile(
								resolve(dtsCandidateDir, DTS_CACHE_META_FILE),
								`${JSON.stringify(meta)}\n`,
								'utf8',
							)
							await commitCandidateDirectory(dtsCandidateDir, dtsCachedDir, {
								replaceInvalid: true,
								isValidTarget: (dir) => isValidDtsCacheEntry(dir, dtsCacheKey),
							})
							committedToCache = true
						} else {
							fallbackDir = dtsCandidateDir
							cleanupDirs.push(dtsCandidateDir)
						}
					} catch (error) {
						await rm(dtsCandidateDir, { recursive: true, force: true })
						throw error
					}
				})

				if (committedToCache) {
					await pruneArtifactCache(dtsCacheRoot, dtsCachedDir)
					return { dir: dtsCachedDir }
				}
				return { dir: fallbackDir! }
			}

			const ambientProjectDts =
				params.ambientDtsInputs?.ambientProjectDts ??
				(await collectAmbientProjectDtsFiles(root, effectiveTsconfig))
			const dtsTempDir = `${targetDir}.dts-${buildId}`
			cleanupDirs.push(dtsTempDir)
			if (options.signal?.aborted) throw options.signal.reason
			await runWorkbenchBuildCacheTransaction(dtsStageDir, () => {
				if (options.signal?.aborted) throw options.signal.reason
				return runWorkbenchDtsBuild({
					producerRoot: root,
					declarationRoot,
					packageMode: options.packageMode,
					exposes,
					stageDir: dtsStageDir,
					outDir: dtsTempDir,
					effectiveTsconfig,
					ambientProjectDts,
					signal: options.signal,
				})
			})
			return { dir: dtsTempDir }
		}

		let runtimeResult: Readonly<{ dir: string }>
		let dtsResult: Readonly<{ dir: string }> | undefined
		if (typeAssets === 'required') {
			// Run Stage A (Vite/MF) and Stage B (TS7 DTS) concurrently while preserving
			// Stage A's bundler error priority on failure.
			const [runtimeSettled, dtsSettled] = await Promise.allSettled([
				ensureRuntimeBundle(),
				ensureDtsAssets(),
			])
			if (runtimeSettled.status === 'rejected') throw runtimeSettled.reason
			if (dtsSettled.status === 'rejected') throw dtsSettled.reason
			runtimeResult = runtimeSettled.value
			dtsResult = dtsSettled.value
		} else {
			runtimeResult = await ensureRuntimeBundle()
		}

		if (options.signal?.aborted) throw options.signal.reason

		await mkdir(candidateDir, { recursive: true })
		const runtimeExcludes = new Set<string>([
			RUNTIME_STAMP_FILE,
			...(typeAssets === 'required' ? [WORKBENCH_FEDERATION_MANIFEST_FILE, MF_STATS_FILE] : []),
		])
		await populateDirectoryFiles(runtimeResult.dir, candidateDir, {
			preferHardlink: true,
			excludeTopLevel: runtimeExcludes,
		})
		if (dtsResult) {
			await populateDirectoryFiles(dtsResult.dir, candidateDir, {
				preferHardlink: true,
				excludeTopLevel: new Set([DTS_CACHE_META_FILE]),
			})
			await patchWorkbenchManifestTypes(candidateDir, runtimeResult.dir)
		}

		const validation = await validateWorkbenchFederationArtifact(candidateDir, {
			plan,
			compatibility: resolvedShared.compatibility,
			typeAssets,
		})
		if (validation.valid === false) {
			throw new Error(`[workbench-ui] invalid federation producer candidate: ${validation.reason}`)
		}
		await writeFile(
			resolve(candidateDir, PRODUCER_STAMP_FILE),
			`${JSON.stringify(
				createStamp(
					plan,
					compatibilitySignature,
					options.packageMode,
					typeAssets,
					minify,
					sourcemap,
				),
			)}\n`,
			'utf-8',
		)
		await commitCandidateDirectory(candidateDir, targetDir, {
			replaceInvalid,
			isValidTarget: (dir) =>
				isCommittedRevision(
					dir,
					plan,
					resolvedShared,
					options.packageMode,
					typeAssets,
					minify,
					sourcemap,
				),
		})
	} catch (error) {
		await rm(candidateDir, { recursive: true, force: true })
		throw error
	} finally {
		await Promise.all(
			cleanupDirs.map((dir) =>
				rm(dir, { recursive: true, force: true }).catch((): undefined => undefined),
			),
		)
		if (cache.ephemeral) await rm(cache.dir, { recursive: true, force: true })
	}
}

async function publishDirectoryAtomic(
	sourceDir: string,
	targetDir: string,
	options: Readonly<{
		preferHardlink: boolean
		replaceInvalid: boolean
		isValidTarget: (dir: string) => Promise<boolean>
	}>,
): Promise<void> {
	const stagedDir = `${targetDir}.candidate-${randomUUID()}`
	await mkdir(dirname(targetDir), { recursive: true })
	try {
		await populateDirectoryFiles(sourceDir, stagedDir, {
			preferHardlink: options.preferHardlink,
		})
		await commitCandidateDirectory(stagedDir, targetDir, {
			replaceInvalid: options.replaceInvalid,
			isValidTarget: options.isValidTarget,
		})
	} catch (error) {
		await rm(stagedDir, { recursive: true, force: true })
		throw error
	}
}

async function commitCandidateDirectory(
	candidateDir: string,
	targetDir: string,
	options: Readonly<{
		replaceInvalid: boolean
		isValidTarget: (dir: string) => Promise<boolean>
	}>,
): Promise<void> {
	await mkdir(dirname(targetDir), { recursive: true })
	try {
		await rename(candidateDir, targetDir)
		return
	} catch (renameError) {
		const code = (renameError as NodeJS.ErrnoException)?.code
		if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EPERM') {
			throw renameError
		}
		if (await options.isValidTarget(targetDir)) {
			await rm(candidateDir, { recursive: true, force: true })
			return
		}
		if (!options.replaceInvalid) {
			throw new Error(
				`[workbench-ui] immutable producer revision already exists but does not match its plan: ${targetDir}`,
				{ cause: renameError },
			)
		}
		const staleDir = `${targetDir}.stale-${randomUUID()}`
		let movedStale = false
		try {
			await rename(targetDir, staleDir)
			movedStale = true
		} catch (moveError) {
			const moveCode = (moveError as NodeJS.ErrnoException)?.code
			if (moveCode !== 'ENOENT') {
				if (await options.isValidTarget(targetDir)) {
					await rm(candidateDir, { recursive: true, force: true })
					return
				}
				throw moveError
			}
		}
		try {
			await rename(candidateDir, targetDir)
		} catch (retryError) {
			const retryCode = (retryError as NodeJS.ErrnoException)?.code
			if (
				(retryCode === 'ENOTEMPTY' || retryCode === 'EEXIST' || retryCode === 'EPERM') &&
				(await options.isValidTarget(targetDir))
			) {
				await rm(candidateDir, { recursive: true, force: true })
			} else {
				if (movedStale) {
					await rename(staleDir, targetDir).catch((): undefined => undefined)
				}
				throw retryError
			}
		} finally {
			if (movedStale) {
				await rm(staleDir, { recursive: true, force: true }).catch((): undefined => undefined)
			}
		}
	}
}

async function populateDirectoryFiles(
	sourceDir: string,
	targetDir: string,
	options: Readonly<{
		preferHardlink: boolean
		excludeTopLevel?: ReadonlySet<string>
	}>,
	isRoot = true,
): Promise<void> {
	const entries = await readdir(sourceDir, { withFileTypes: true })
	entries.sort((left, right) => left.name.localeCompare(right.name))
	await mkdir(targetDir, { recursive: true })
	await Promise.all(
		entries.map(async (entry) => {
			if (isRoot && options.excludeTopLevel?.has(entry.name)) return
			const src = resolve(sourceDir, entry.name)
			const dst = resolve(targetDir, entry.name)
			if (entry.isDirectory()) {
				await populateDirectoryFiles(src, dst, options, false)
			} else if (entry.isFile()) {
				await linkOrCopyFile(src, dst, options.preferHardlink)
			}
		}),
	)
}

async function linkOrCopyFile(
	source: string,
	target: string,
	preferHardlink: boolean,
): Promise<void> {
	if (!preferHardlink) {
		await copyFile(source, target)
		return
	}
	try {
		await link(source, target)
	} catch {
		await copyFile(source, target)
	}
}

function resolveStageCacheBase(
	root: string,
	options: BuildWorkbenchFederationProducerOptions,
	ephemeral: boolean,
): string | undefined {
	if (isArtifactCacheDisabled() || ephemeral) return undefined
	if (options.artifactCacheDir) return dirname(resolve(root, options.artifactCacheDir))
	if (options.cacheDir) return dirname(resolve(root, options.cacheDir))
	return resolve(root, '.pluxel/plugin-artifacts')
}

function canonicalI18nFingerprint(
	i18n: BuildWorkbenchFederationProducerOptions['i18n'],
): Array<[string, string]> {
	return (i18n ?? [])
		.map(({ packageRoot, fingerprint }): [string, string] => [packageRoot, fingerprint])
		.sort(([left], [right]) => left.localeCompare(right))
}

function resolveArtifactCacheDir(
	root: string,
	declarationRoot: string,
	artifactCacheDir: string,
	plan: WorkbenchFederationProducerPlan,
	compatibilitySignature: string,
	options: BuildWorkbenchFederationProducerOptions,
	typeAssets: WorkbenchFederationTypeAssetPolicy,
	minify: boolean,
	sourcemap: boolean,
	tsconfigFiles?: Array<[string, string]>,
	ambientDtsInputs?: AmbientDtsInputs,
): string {
	const digest = createHash('sha256')
		.update(
			JSON.stringify({
				...createStamp(
					plan,
					compatibilitySignature,
					options.packageMode,
					typeAssets,
					minify,
					sourcemap,
				),
				tools: workbenchToolVersions(),
				declarationOffset: relative(declarationRoot, root),
				tsconfigFiles: tsconfigFiles ?? null,
				...(ambientDtsInputs
					? {
							ambientTypes: ambientDtsInputs.ambientTypes,
							ambientProjectDts: ambientDtsInputs.ambientProjectDtsDigests,
						}
					: {}),
				i18n: canonicalI18nFingerprint(options.i18n),
			}),
		)
		.digest('hex')
		.slice(0, 16)
	return resolve(root, artifactCacheDir, plan.producer, `${plan.buildRevision}-${digest}`)
}

async function pruneArtifactCache(producerDir: string, currentDir: string): Promise<void> {
	const currentName = currentDir.slice(producerDir.length + 1)
	const entries = await readdir(producerDir).catch((): string[] => [])
	const revisions: Array<{ name: string; mtime: number }> = []
	const now = Date.now()
	for (const name of entries) {
		if (name === currentName) continue
		const fullPath = resolve(producerDir, name)
		const info = await stat(fullPath).catch((): null => null)
		if (!info?.isDirectory()) continue
		if (name.includes('.candidate-') || name.includes('.stale-')) {
			if (now - info.mtimeMs > STALE_TEMP_AGE_MS) {
				await rm(fullPath, { recursive: true, force: true }).catch((): undefined => undefined)
			}
			continue
		}
		revisions.push({ name, mtime: info.mtimeMs })
	}
	revisions.sort((a, b) => b.mtime - a.mtime)
	for (const stale of revisions.slice(Math.max(0, WORKBENCH_ARTIFACT_CACHE_KEEP - 1))) {
		await rm(resolve(producerDir, stale.name), { recursive: true, force: true }).catch(
			(): undefined => undefined,
		)
	}
}

async function isCommittedRuntimeBundle(
	dir: string,
	expectedStamp: RuntimeBundleStamp,
	plan: WorkbenchFederationProducerPlan,
	shared: ResolvedFederationShared,
): Promise<boolean> {
	let stamp: RuntimeBundleStamp
	try {
		stamp = JSON.parse(
			await readFile(resolve(dir, RUNTIME_STAMP_FILE), 'utf8'),
		) as RuntimeBundleStamp
	} catch {
		return false
	}
	if (JSON.stringify(stamp) !== JSON.stringify(expectedStamp)) return false
	const validation = await validateWorkbenchFederationArtifact(dir, {
		plan,
		compatibility: shared.compatibility,
		typeAssets: 'optional',
	})
	return validation.valid
}

async function isValidDtsCacheEntry(dir: string, expectedKey: string): Promise<boolean> {
	let meta: DtsCacheMeta
	try {
		meta = JSON.parse(await readFile(resolve(dir, DTS_CACHE_META_FILE), 'utf8')) as DtsCacheMeta
	} catch {
		return false
	}
	if (
		!meta ||
		typeof meta !== 'object' ||
		meta.version !== WORKBENCH_DTS_CACHE_VERSION ||
		meta.key !== expectedKey ||
		!meta.extraInputs ||
		typeof meta.extraInputs !== 'object'
	) {
		return false
	}
	if (
		!(await exists(resolve(dir, MF_TYPES_API_FILE))) ||
		!(await exists(resolve(dir, MF_TYPES_ZIP_FILE))) ||
		!(await exists(resolve(dir, MF_TYPES_FOLDER)))
	) {
		return false
	}
	const entries = Object.entries(meta.extraInputs)
	for (let index = 0; index < entries.length; index += FILE_IO_BATCH_SIZE) {
		const batch = entries.slice(index, index + FILE_IO_BATCH_SIZE)
		const results = await Promise.all(
			batch.map(async ([filePath, expectedDigest]) => {
				const content = await readFile(filePath).catch((): undefined => undefined)
				return content !== undefined && sha256(content) === expectedDigest
			}),
		)
		if (results.some((ok) => !ok)) return false
	}
	return true
}

async function collectDtsExtraInputs(
	root: string,
	referencedFiles: readonly string[],
	referencedPackageJsons: readonly string[],
	hasLockfile: boolean,
): Promise<Record<string, string> | undefined> {
	if (referencedFiles.length === 0) return undefined
	const candidatePaths = new Set<string>()
	for (const rawPath of [...referencedFiles, ...referencedPackageJsons]) {
		let realPath = resolve(rawPath)
		try {
			realPath = realpathSync(realPath)
		} catch {
			return undefined
		}
		if (hasLockfile && isInsideNodeModules(realPath, root)) continue
		candidatePaths.add(realPath)
	}
	const sorted = [...candidatePaths].sort()
	const extraInputs: Record<string, string> = {}
	for (let index = 0; index < sorted.length; index += FILE_IO_BATCH_SIZE) {
		const batch = sorted.slice(index, index + FILE_IO_BATCH_SIZE)
		const results = await Promise.all(
			batch.map(async (filePath) => ({
				filePath,
				content: await readFile(filePath).catch((): undefined => undefined),
			})),
		)
		for (const { filePath, content } of results) {
			if (content === undefined) return undefined
			extraInputs[filePath] = sha256(content)
		}
	}
	return extraInputs
}

async function hashFilesRelative(
	root: string,
	files: readonly string[],
): Promise<Array<[string, string]>> {
	const sorted = [...files].sort()
	const out: Array<[string, string]> = []
	for (let index = 0; index < sorted.length; index += FILE_IO_BATCH_SIZE) {
		const batch = sorted.slice(index, index + FILE_IO_BATCH_SIZE)
		const results = await Promise.all(
			batch.map(async (filePath) => {
				const content = await readFile(filePath).catch((): undefined => undefined)
				return [
					toPosix(relative(root, filePath)),
					content !== undefined ? sha256(content) : 'missing',
				] as [string, string]
			}),
		)
		out.push(...results)
	}
	return out
}

async function collectLockfileFingerprint(root: string): Promise<Array<[string, string]>> {
	let current = resolve(root)
	for (let depth = 0; depth < 12; depth += 1) {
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
	tsconfig?: EffectiveTsconfig,
): Promise<Array<unknown>> {
	const explicitTypes = Array.isArray(tsconfig?.compilerOptions.types)
		? new Set(
				tsconfig.compilerOptions.types.filter((item): item is string => typeof item === 'string'),
			)
		: undefined
	if (explicitTypes && explicitTypes.size === 0) return []

	const roots: string[] = []
	if (tsconfig?.typeRoots) {
		for (const dir of tsconfig.typeRoots) {
			if (isDirectoryPath(dir)) roots.push(dir)
		}
	} else {
		let current = tsconfig?.configDir ?? resolve(root)
		for (let depth = 0; depth < 12; depth += 1) {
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

function isInsideNodeModules(targetPath: string, referenceRoot: string): boolean {
	const targetParts = toPosix(resolve(targetPath)).split('/')
	const refParts = toPosix(resolve(referenceRoot)).split('/')
	let common = 0
	while (
		common < targetParts.length &&
		common < refParts.length &&
		targetParts[common] === refParts[common]
	) {
		common += 1
	}
	return targetParts.slice(common).includes('node_modules')
}

function isDirectoryPath(target: string): boolean {
	try {
		return statSync(target).isDirectory()
	} catch {
		return false
	}
}

function sha256(content: Uint8Array | string): string {
	return createHash('sha256').update(content).digest('hex')
}

function toPosix(path: string): string {
	return path.replaceAll('\\', '/')
}

function commonDirectory(left: string, right: string): string {
	const target = resolve(right)
	let current = resolve(left)
	for (;;) {
		const path = relative(current, target)
		if (!isAbsolute(path) && path !== '..' && !path.startsWith('../')) return current
		const parent = dirname(current)
		if (parent === current) return current
		current = parent
	}
}

async function isCommittedRevision(
	outDir: string,
	plan: WorkbenchFederationProducerPlan,
	shared: ResolvedFederationShared,
	packageMode: BuildWorkbenchFederationProducerOptions['packageMode'],
	typeAssets: WorkbenchFederationTypeAssetPolicy,
	minify: boolean,
	sourcemap: boolean,
): Promise<boolean> {
	let stamp: ProducerStamp
	try {
		stamp = JSON.parse(
			await readFile(resolve(outDir, PRODUCER_STAMP_FILE), 'utf-8'),
		) as ProducerStamp
	} catch {
		return false
	}
	if (
		JSON.stringify(stamp) !==
		JSON.stringify(createStamp(plan, shared.signature, packageMode, typeAssets, minify, sourcemap))
	) {
		return false
	}
	const validation = await validateWorkbenchFederationArtifact(outDir, {
		plan,
		compatibility: shared.compatibility,
		typeAssets,
	})
	return validation.valid
}

function createStamp(
	plan: WorkbenchFederationProducerPlan,
	compatibilitySignature: string,
	packageMode: BuildWorkbenchFederationProducerOptions['packageMode'],
	typeAssets: WorkbenchFederationTypeAssetPolicy,
	minify: boolean,
	sourcemap: boolean,
): ProducerStamp {
	return {
		profile: WORKBENCH_PROFILE_VERSION,
		buildContract: WORKBENCH_FEDERATION_BUILD_CONTRACT_VERSION,
		packageMode,
		producer: plan.producer,
		buildRevision: plan.buildRevision,
		exposes: plan.entries.map((entry) => entry.expose),
		compatibilitySignature,
		minify,
		sourcemap,
		...(typeAssets === 'required' ? {} : { typeAssets }),
	}
}

function createRuntimeStamp(
	plan: WorkbenchFederationProducerPlan,
	compatibilitySignature: string,
	packageMode: BuildWorkbenchFederationProducerOptions['packageMode'],
	minify: boolean,
	sourcemap: boolean,
	runtimeRevision: string,
): RuntimeBundleStamp {
	return {
		version: WORKBENCH_RUNTIME_CACHE_VERSION,
		profile: WORKBENCH_PROFILE_VERSION,
		buildContract: WORKBENCH_FEDERATION_BUILD_CONTRACT_VERSION,
		packageMode,
		producer: plan.producer,
		runtimeRevision,
		exposes: plan.entries.map((entry) => entry.expose),
		compatibilitySignature,
		minify,
		sourcemap,
	}
}

function resolveTypeAssetPolicy(
	options: BuildWorkbenchFederationProducerOptions,
): WorkbenchFederationTypeAssetPolicy {
	const typeAssets =
		options.typeAssets ?? (options.packageMode === 'development' ? 'optional' : 'required')
	if (typeAssets !== 'required' && typeAssets !== 'optional') {
		throw new TypeError('[workbench-ui] invalid Workbench federation type asset policy')
	}
	return typeAssets
}

function resolveBuildCacheDir(
	root: string,
	plan: WorkbenchFederationProducerPlan,
	options: BuildWorkbenchFederationProducerOptions,
	typeAssets: WorkbenchFederationTypeAssetPolicy,
	buildId: string,
): Readonly<{ dir: string; ephemeral: boolean }> {
	const cacheRoot = options.cacheDir
		? resolve(root, options.cacheDir)
		: resolve(root, '.pluxel/vite-workbench-ui-cache')
	const persistent = options.packageMode !== 'distribution' || Boolean(options.cacheDir)
	if (persistent) {
		return Object.freeze({
			dir: resolve(cacheRoot, options.packageMode, typeAssets, plan.producer),
			ephemeral: false,
		})
	}
	return Object.freeze({
		dir: resolve(cacheRoot, 'ephemeral', `${plan.producer}-${buildId}`),
		ephemeral: true,
	})
}

function assertPlan(input: WorkbenchFederationProducerPlan): WorkbenchFederationProducerPlan {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('[workbench-ui] invalid Workbench federation producer plan')
	}
	const expectedPlanKeys = ['profile', 'definition', 'buildRevision', 'producer', 'entries']
	if (!hasExactKeys(input as unknown as Record<string, unknown>, expectedPlanKeys)) {
		throw new TypeError('[workbench-ui] invalid Workbench federation producer plan fields')
	}
	if (input.profile !== WORKBENCH_PROFILE_VERSION || !Array.isArray(input.entries)) {
		throw new TypeError('[workbench-ui] invalid Workbench federation producer plan profile')
	}
	for (const entry of input.entries) {
		if (
			!entry ||
			typeof entry !== 'object' ||
			Array.isArray(entry) ||
			!hasExactKeys(entry as unknown as Record<string, unknown>, [
				'descriptor',
				'expose',
				'bridgeEntryPath',
			])
		) {
			throw new TypeError('[workbench-ui] invalid Workbench federation producer entry fields')
		}
	}
	const canonical = createWorkbenchFederationProducerPlan({
		definition: input.definition,
		buildRevision: input.buildRevision,
		entries: input.entries.map((entry) => ({
			descriptor: entry.descriptor,
			bridgeEntryPath: entry.bridgeEntryPath,
		})),
	})
	if (
		input.producer !== canonical.producer ||
		input.entries.length !== canonical.entries.length ||
		input.entries.some(
			(entry, index) =>
				entry.expose !== canonical.entries[index]?.expose ||
				entry.bridgeEntryPath !== canonical.entries[index]?.bridgeEntryPath,
		)
	) {
		throw new TypeError('[workbench-ui] non-canonical Workbench federation producer plan')
	}
	return canonical
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(record)
	return keys.length === expected.length && keys.every((key) => expected.includes(key))
}

async function exists(path: string): Promise<boolean> {
	return access(path).then(
		(): true => true,
		(): false => false,
	)
}
