import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { access, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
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
import { dirname, isAbsolute, relative, resolve } from 'pathe'
import { findNearestTsconfig, loadEffectiveTsconfig } from '../typescript/tsconfig.ts'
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
import { runWorkbenchViteBuild, type WorkbenchViteBuildOptions } from './vite-build.ts'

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
	packageMode: 'development' | 'source' | 'distribution'
	outDir?: string
	/**
	 * Root for Vite and declaration incremental caches.
	 * Development and source compilation default to `.pluxel/vite-workbench-ui-cache` under `root`.
	 * Distribution uses an ephemeral cache unless this is provided.
	 */
	cacheDir?: string
	/**
	 * Optional persistent store for validated immutable producer revisions, allowing repeated
	 * builds after `clean: true` to copy committed outputs without rerunning Vite or MF DTS.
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
const WORKBENCH_ARTIFACT_CACHE_KEEP = 3
const requireFromHere = createRequire(import.meta.url)
let cachedWorkbenchToolVersions: string | undefined

function workbenchToolVersions(): string {
	if (cachedWorkbenchToolVersions !== undefined) return cachedWorkbenchToolVersions
	const readVersion = (specifier: string): string => {
		try {
			const pkgPath = requireFromHere.resolve(`${specifier}/package.json`)
			const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
			return typeof parsed.version === 'string' ? parsed.version : 'unknown'
		} catch {
			return 'unknown'
		}
	}
	cachedWorkbenchToolVersions = JSON.stringify({
		vite: readVersion('vite'),
		typescript: readVersion('typescript'),
		moduleFederationVite: readVersion('@module-federation/vite'),
	})
	return cachedWorkbenchToolVersions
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

		if (options.artifactCacheDir) {
			const nearestTsconfig = findNearestTsconfig(root)
			const tsconfig = nearestTsconfig ? await loadEffectiveTsconfig(nearestTsconfig) : undefined
			// If a tsconfig exists on disk but fails to load/extend, bypass persistent artifact caching safely.
			if (!nearestTsconfig || tsconfig) {
				const tsconfigFiles = tsconfig?.configFiles.map(({ path, digest }): [string, string] => [
					relative(root, path),
					digest,
				])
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
					await rm(cachedDir, { recursive: true, force: true })
					await buildAndCommitProducer({
						root,
						applicationRoot,
						plan,
						options,
						typeAssets,
						resolvedShared,
						compatibilitySignature,
						targetDir: cachedDir,
					})
				})
				await copyAndCommitProducer(cachedDir, outDir)
				await pruneArtifactCache(dirname(cachedDir), cachedDir)
				return result
			}
		}

		await buildAndCommitProducer({
			root,
			applicationRoot,
			plan,
			options,
			typeAssets,
			resolvedShared,
			compatibilitySignature,
			targetDir: outDir,
		})
		return result
	})
}

async function buildAndCommitProducer(params: {
	root: string
	applicationRoot: string
	plan: WorkbenchFederationProducerPlan
	options: BuildWorkbenchFederationProducerOptions
	typeAssets: WorkbenchFederationTypeAssetPolicy
	resolvedShared: ResolvedFederationShared
	compatibilitySignature: string
	targetDir: string
}): Promise<void> {
	const {
		root,
		applicationRoot,
		plan,
		options,
		typeAssets,
		resolvedShared,
		compatibilitySignature,
		targetDir,
	} = params
	const buildId = randomUUID()
	const candidateDir = `${targetDir}.candidate-${buildId}`
	const cache = resolveBuildCacheDir(root, plan, options, typeAssets, buildId)
	try {
		const viteBuild: WorkbenchViteBuildOptions = {
			producerRoot: root,
			applicationRoot,
			packageMode: options.packageMode,
			declarationRoot: commonDirectory(root, applicationRoot),
			outDir: candidateDir,
			producer: plan.producer,
			exposes: Object.fromEntries(
				plan.entries.map((entry) => [entry.expose, resolve(root, entry.bridgeEntryPath)]),
			),
			cacheDir: cache.dir,
			shared: resolvedShared.shared,
			bridgeReactEntry: resolveWorkbenchFederationBridgeEntry(),
			minify: options.minify ?? true,
			sourcemap: options.sourcemap ?? false,
			typeAssets,
			i18n: options.i18n,
		}
		if (options.signal?.aborted) throw options.signal.reason
		await runWorkbenchBuildCacheTransaction(cache.dir, () =>
			runWorkbenchFederationBuild(applicationRoot, () => {
				if (options.signal?.aborted) throw options.signal.reason
				return runWorkbenchViteBuild(viteBuild)
			}),
		)
		if (options.signal?.aborted) throw options.signal.reason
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
					options.minify ?? true,
					options.sourcemap ?? false,
				),
			)}\n`,
			'utf-8',
		)
		await mkdir(dirname(targetDir), { recursive: true })
		try {
			await rename(candidateDir, targetDir)
		} catch (renameError) {
			const code = (renameError as NodeJS.ErrnoException)?.code
			if (
				(code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'EPERM') &&
				(await isCommittedRevision(
					targetDir,
					plan,
					resolvedShared,
					options.packageMode,
					typeAssets,
					options.minify ?? true,
					options.sourcemap ?? false,
				))
			) {
				await rm(candidateDir, { recursive: true, force: true })
				return
			}
			throw renameError
		}
	} catch (error) {
		await rm(candidateDir, { recursive: true, force: true })
		throw error
	} finally {
		if (cache.ephemeral) await rm(cache.dir, { recursive: true, force: true })
	}
}

async function copyAndCommitProducer(sourceDir: string, targetDir: string): Promise<void> {
	const stagedDir = `${targetDir}.candidate-${randomUUID()}`
	await mkdir(dirname(targetDir), { recursive: true })
	try {
		await cp(sourceDir, stagedDir, { recursive: true, force: true })
		await rename(stagedDir, targetDir)
	} catch (error) {
		await rm(stagedDir, { recursive: true, force: true })
		throw error
	}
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
				i18n: (options.i18n ?? [])
					.map(({ packageRoot, fingerprint }) => [packageRoot, fingerprint])
					.sort(([left], [right]) => left.localeCompare(right)),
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
	for (const name of entries) {
		if (name === currentName || name.includes('.candidate-')) continue
		const info = await stat(resolve(producerDir, name)).catch((): null => null)
		if (info?.isDirectory()) revisions.push({ name, mtime: info.mtimeMs })
	}
	revisions.sort((a, b) => b.mtime - a.mtime)
	for (const stale of revisions.slice(Math.max(0, WORKBENCH_ARTIFACT_CACHE_KEEP - 1))) {
		await rm(resolve(producerDir, stale.name), { recursive: true, force: true }).catch(
			(): undefined => undefined,
		)
	}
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
