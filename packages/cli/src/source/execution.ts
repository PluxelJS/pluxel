import { acquireSourceOperationLocks } from './operation-lock'
import { diagnoseWorkspaceDependencies } from '../workspace/dependencies'
import { archivePnpmfileContents } from './archive'
import { SOURCE_CONFIG_FILE } from './config'
import { discoverCheckoutRepository, sourceGitEnvironment } from './registry'
import {
	readDevelopmentCheckouts,
	preflightDevelopmentSetup,
	markDevelopmentIncomplete,
	setupDevelopmentWorkspace,
} from '../workspace/setup'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'pathe'
import { runCommand } from '../utils/exec'
import {
	createSourceWorkspacePlan,
	sourceCheckoutInstallOverrides,
	sourceCheckoutProviders,
	verifySourceSingletons,
	type ResolvedSourceCheckout,
	type SourceWorkspacePlan,
} from './plan'
import {
	scanSourceWorkspace,
	sourcePackageNeedsBuild,
	type SourcePackageManifest,
	type SourceWorkspacePackage,
} from './workspace'

// Node/TypeScript nominal-identity peer packages whose duplicate physical installations across a
// consumer and a linked source checkout cause `#private` brand or `instanceof` mismatches.
const IDENTITY_SENSITIVE_PEERS = ['elysia', 'capnweb', 'drizzle-orm'] as const

export interface SourcePlanDiagnostics {
	errors: string[]
	warnings: string[]
}

export async function diagnoseSourceWorkspacePlan(
	plan: SourceWorkspacePlan,
	options: { checkOverlay?: boolean } = {},
): Promise<SourcePlanDiagnostics> {
	const errors: string[] = []
	const warnings: string[] = []
	for (const checkout of plan.checkouts) {
		const actual = await discoverCheckoutRepository(checkout.root)
		if (!actual) {
			errors.push(`Expected Git worktree root with origin ${checkout.repository}: ${checkout.root}`)
		} else if (actual !== checkout.repository) {
			errors.push(
				`Registered checkout has the wrong repository: expected ${checkout.repository}, found ${actual} at ${checkout.root}`,
			)
		}
	}
	if (options.checkOverlay !== false) {
		for (const checkout of plan.checkouts) {
			const overrides = sourceCheckoutInstallOverrides(checkout, plan, false)
			if (
				Object.keys(overrides).length > 0 ||
				existsSync(resolve(checkout.root, '.pluxel/source-pnpmfile.cjs'))
			) {
				diagnoseSourceOverlay(checkout.root, overrides, plan.checkouts, errors)
			}
		}
		diagnoseSourceOverlay(plan.root, plan.overrides, plan.checkouts, errors, true)
		try {
			verifySourceSingletons(plan)
			for (const checkout of plan.checkouts) {
				if (checkout.singletons.length > 0) sourceCheckoutInstallOverrides(checkout, plan)
			}
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error))
		}
		for (const { consumer, name, expected, actual } of await inspectSourceConsumers(
			plan,
			warnings,
		)) {
			if (!actual || actual !== expected)
				errors.push(
					`${consumer}: ${name} expected ${expected}, installed ${actual ?? '(not installed)'}`,
				)
		}
	}
	return { errors, warnings }
}

function declaresPackage(manifest: SourcePackageManifest, name: string, includeDev: boolean) {
	return (
		Object.hasOwn(manifest.dependencies ?? {}, name) ||
		Object.hasOwn(manifest.optionalDependencies ?? {}, name) ||
		Object.hasOwn(manifest.peerDependencies ?? {}, name) ||
		(includeDev && Object.hasOwn(manifest.devDependencies ?? {}, name))
	)
}

function resolveInstalledPackagePath(
	dir: string,
	boundary: string,
	name: string,
): string | undefined {
	for (let owner = dir; ; owner = dirname(owner)) {
		const path = resolve(owner, 'node_modules', name)
		if (existsSync(resolve(path, 'package.json'))) {
			return realpathSync(path)
		}
		if (owner === boundary || dirname(owner) === owner) return undefined
	}
}

type SourceMember = { dir: string; manifest: SourcePackageManifest; boundary: string }

function diagnoseDuplicateSharedPeers(
	plan: SourceWorkspacePlan,
	consumerMembers: SourceMember[],
	sourceMembers: SourceMember[],
	warnings: string[],
) {
	const candidates = IDENTITY_SENSITIVE_PEERS.filter((name) => !plan.singletons.includes(name))
	for (const name of candidates) {
		const consumerPaths = new Set<string>()
		for (const { dir, manifest, boundary } of consumerMembers) {
			if (!declaresPackage(manifest, name, true)) continue
			const resolved = resolveInstalledPackagePath(dir, boundary, name)
			if (resolved) consumerPaths.add(resolved)
		}
		if (consumerPaths.size === 0) continue

		const sourcePaths = new Set<string>()
		for (const { dir, manifest, boundary } of sourceMembers) {
			if (!declaresPackage(manifest, name, false)) continue
			const resolved = resolveInstalledPackagePath(dir, boundary, name)
			if (resolved) sourcePaths.add(resolved)
		}
		if (sourcePaths.size === 0) continue

		const uniquePaths = new Set([...consumerPaths, ...sourcePaths])
		if (uniquePaths.size <= 1) continue

		const sortedConsumer = [...consumerPaths].sort()
		const sortedSource = [...sourcePaths].sort()
		let consumerPath = sortedConsumer[0]!
		let sourcePath = sortedSource.find((candidate) => candidate !== consumerPath)
		if (!sourcePath) {
			sourcePath = sortedSource[0]!
			consumerPath = sortedConsumer.find((candidate) => candidate !== sourcePath)!
		}
		warnings.push(
			`Duplicate physical installation of ${name} between consumer (${consumerPath}) and source checkout (${sourcePath}); add "${name}" to pluxel.sources.jsonc#singletons and re-run pluxel source install to avoid nominal type or runtime mismatches.`,
		)
	}
}

/** Resolve each declared edge in its owning workspace; ancestor repositories are not consumers. */
export async function inspectSourceConsumers(plan: SourceWorkspacePlan, warnings?: string[]) {
	const rows: { consumer: string; name: string; expected: string; actual?: string }[] = []
	const workspace = await scanSourceWorkspace(plan.root)
	const consumerMembers = workspace.packages.map(({ dir, manifest }) => ({
		dir,
		manifest,
		boundary: plan.root,
		includeDev: true,
	}))
	if (!consumerMembers.some(({ dir }) => dir === plan.root)) {
		consumerMembers.push({
			dir: plan.root,
			manifest: workspace.rootManifest,
			boundary: plan.root,
			includeDev: true,
		})
	}
	const sourceMembers = []
	for (const checkout of plan.checkouts) {
		for (const pkg of plan.selectedByRepository.get(checkout.repository) ?? []) {
			sourceMembers.push({
				dir: pkg.dir,
				manifest: pkg.manifest,
				boundary: checkout.root,
				includeDev: false,
			})
		}
	}
	// Diagnose both dependency edges and peer identity against one membership snapshot.
	if (warnings) diagnoseDuplicateSharedPeers(plan, consumerMembers, sourceMembers, warnings)
	for (const { dir, manifest, boundary, includeDev } of [...consumerMembers, ...sourceMembers]) {
		const deps = {
			...manifest.dependencies,
			...manifest.optionalDependencies,
			...manifest.peerDependencies,
			...(includeDev ? manifest.devDependencies : {}),
		}
		for (const name of Object.keys(deps)) {
			const specifier = plan.overrides[name]
			if (!specifier) continue
			const target = specifier.slice('link:'.length)
			const expected = existsSync(target) ? realpathSync(target) : target
			const actual = resolveInstalledPackagePath(dir, boundary, name)
			rows.push({ consumer: dir, name, expected, actual })
		}
	}
	return rows
}

export async function installSourceWorkspace(options: {
	plan: SourceWorkspacePlan
	build: boolean
	frozenLockfile: boolean
	log: (...args: unknown[]) => void
}) {
	preflightDevelopmentSetup(options.plan.root, undefined, options.plan.switchCore)
	const roots = [options.plan.root, ...options.plan.checkouts.map((checkout) => checkout.root)]
	const releaseOperations = await acquireSourceOperationLocks(roots, 'install', options.log)
	try {
		const releaseLocks = acquireSourceInstallLocks(roots)
		try {
			const plan = await createSourceWorkspacePlan({
				root: options.plan.root,
				registryPath: options.plan.registryPath,
				configPath: options.plan.configPath,
				checkout: options.plan.checkout,
			})
			const owned = new Set(roots)
			if (plan.checkouts.some((checkout) => !owned.has(checkout.root))) {
				throw new Error(
					'Source bindings changed while waiting for installation. Run source install again.',
				)
			}
			await assertSharedSourceInstallations(plan)
			for (const root of new Set([plan.root, ...plan.checkouts.map((checkout) => checkout.root)])) {
				const errors = await diagnoseWorkspaceDependencies(
					root,
					undefined,
					root === plan.root && plan.switchCore,
				)
				if (errors.length > 0) throw new Error(errors.join('\n'))
			}
			const identities = await diagnoseSourceWorkspacePlan(plan, { checkOverlay: false })
			if (identities.errors.length > 0) throw new Error(identities.errors.join('\n'))
			ensureSourcePnpmfileBootstrap(plan.root, true)
			await updateSourceBootstrapIgnore(plan.root, true)
			if (
				plan.configPath === resolve(plan.root, SOURCE_CONFIG_FILE) &&
				!existsSync(plan.configPath)
			) {
				writeFileSync(plan.configPath, '{\n\t"version": 1,\n\t"sources": []\n}\n', { flag: 'wx' })
			}
			markDevelopmentIncomplete(plan.root, undefined, plan.switchCore)
			for (const level of plan.executionLevels) {
				await settleSourceOperations(
					level.map(async (checkout) => {
						const overrides = sourceCheckoutInstallOverrides(checkout, plan)
						options.log(`\n→ Installing source checkout ${checkout.repository}`)
						await runPnpmInstall(checkout.root, overrides, plan.checkouts, options.frozenLockfile)
						if (options.build) await buildSourceCheckout(checkout, plan, options.log)
					}),
				)
			}
			verifySourceSingletons(plan)
			options.log('\n→ Installing consumer workspace with source overlay')
			removeStaleArchiveNodeModules(plan.root)
			await runPnpmInstall(plan.root, plan.overrides, plan.checkouts, options.frozenLockfile, true)
			const diagnostics = await diagnoseSourceWorkspacePlan(plan)
			if (diagnostics.errors.length > 0) throw new Error(diagnostics.errors.join('\n'))
			for (const checkout of plan.checkouts) rememberProviderConsumer(checkout.root, plan.root)
			for (const link of setupDevelopmentWorkspace(
				plan.root,
				undefined,
				plan.bindings,
				plan.switchCore,
			))
				options.log(link)
		} finally {
			releaseLocks()
		}
	} finally {
		releaseOperations()
	}
}

async function updateSourceBootstrapIgnore(root: string, application: boolean) {
	const result = await runCommand('git', ['-C', root, 'rev-parse', '--git-path', 'info/exclude'], {
		env: sourceGitEnvironment(),
	})
	if (result.code !== 0 || !result.stdout.trim()) return
	const rawPath = result.stdout.trim()
	const excludePath = isAbsolute(rawPath) ? rawPath : resolve(root, rawPath)
	const files = application ? [excludePath, resolve(root, '.gitignore')] : [excludePath]
	for (const path of files) {
		const current = existsSync(path) ? readFileSync(path, 'utf8') : ''
		if (application) {
			const next = current.replaceAll(/^\/?\.pnpmfile\.cjs(?:\r?\n|$)/gm, '')
			if (next !== current) writeFileAtomic(path, next)
		} else if (!current.split(/\r?\n/).includes('.pnpmfile.cjs')) {
			writeFileAtomic(
				path,
				`${current}${current && !current.endsWith('\n') ? '\n' : ''}.pnpmfile.cjs\n`,
			)
		}
	}
}

function providerConsumers(root: string): string[] {
	const path = resolve(root, '.pluxel/source-consumers.json')
	if (!existsSync(path)) return []
	const consumers: unknown = JSON.parse(readFileSync(path, 'utf8'))
	if (
		!Array.isArray(consumers) ||
		!consumers.every((entry) => typeof entry === 'string' && isAbsolute(entry))
	) {
		throw new Error(`Invalid source consumer list: ${path}`)
	}
	return consumers
}

function rememberProviderConsumer(root: string, consumer: string) {
	const users = providerConsumers(root)
	if (users.includes(consumer)) return
	writeFileAtomic(
		resolve(root, '.pluxel/source-consumers.json'),
		JSON.stringify([...users, consumer].sort(), null, 2) + '\n',
	)
}

async function assertSharedSourceInstallations(plan: SourceWorkspacePlan) {
	const ownerPlans = new Map<string, SourceWorkspacePlan>()
	for (const checkout of [undefined, ...plan.checkouts]) {
		const root = checkout?.root ?? plan.root
		const owners = [root, ...providerConsumers(root)]
		const consumers = owners.filter((owner) => {
			if (owner === plan.root) return false
			const bound = readDevelopmentCheckouts(owner)
			return bound && (owner === root || Object.values(bound).includes(root))
		})
		if (consumers.length === 0) continue
		const overrides = checkout
			? sourceCheckoutInstallOverrides(checkout, plan, false)
			: plan.overrides
		if (
			Object.keys(overrides).length === 0 &&
			!existsSync(resolve(root, '.pluxel/source-pnpmfile.cjs'))
		)
			continue
		// With matching links the current installation can keep serving its other consumers.
		const errors: string[] = []
		diagnoseSourceOverlay(root, overrides, plan.checkouts, errors)
		if (errors.length === 0) continue
		for (const owner of consumers) {
			const bound = readDevelopmentCheckouts(owner)!
			for (const provider of checkout ? sourceCheckoutProviders(checkout, plan) : plan.checkouts) {
				const previous = bound[provider.repository]
				if (previous && previous !== provider.root) {
					throw new Error(
						`Shared worktree ${root} uses ${provider.repository} at ${previous} for ${owner}, requested ${provider.root} for ${plan.root}. Use independent worktrees.`,
					)
				}
			}
			let previous = ownerPlans.get(owner)
			if (!previous) {
				previous = await createSourceWorkspacePlan({ root: owner, registryPath: plan.registryPath })
				ownerPlans.set(owner, previous)
			}
			const provider = previous.checkouts.find((candidate) => candidate.root === root)
			const expected =
				owner === root
					? previous.overrides
					: provider && sourceCheckoutInstallOverrides(provider, previous, false)
			if (expected && !isDeepStrictEqual(expected, overrides)) {
				throw new Error(
					`Shared worktree ${root} requires different source overrides for ${owner} and ${plan.root}. Use independent worktrees.`,
				)
			}
		}
	}
}

type SourceBuildOptions = {
	plan: SourceWorkspacePlan
	packages?: readonly string[]
	force?: boolean
	log: (...args: unknown[]) => void
}

export async function buildSourceWorkspace(options: SourceBuildOptions) {
	const release = await acquireSourceOperationLocks(
		[options.plan.root, ...options.plan.checkouts.map((checkout) => checkout.root)],
		'build',
		options.log,
	)
	try {
		await buildSourceTargets(options)
	} finally {
		release()
	}
}

/** Caller owns the source graph for the duration of the build and subsequent pack. */
export async function buildSourceTargets(options: SourceBuildOptions) {
	const targets = options.packages?.length
		? new Set(selectSourceBuildTargets(options.plan, options.packages).map((pkg) => pkg.name))
		: undefined
	for (const level of options.plan.executionLevels) {
		await settleSourceOperations(
			level.map(async (checkout) => {
				const selected = options.plan.selectedByRepository.get(checkout.repository) ?? []
				const packages = targets ? selected.filter((pkg) => targets.has(pkg.name)) : selected
				if (packages.length > 0)
					await buildSourceCheckout(checkout, options.plan, options.log, packages, options.force)
			}),
		)
	}
}

/**
 * Select explicit build artifacts from the source closure without widening it to every linked
 * package. The selected package's own Vite+/pnpm task graph remains the authority for its build
 * prerequisites.
 */
export function selectSourceBuildTargets(
	plan: Pick<SourceWorkspacePlan, 'selectedPackages'>,
	packageNames: readonly string[],
): SourceWorkspacePackage[] {
	const packages = new Map(plan.selectedPackages.map((pkg) => [pkg.name, pkg]))
	const targets: SourceWorkspacePackage[] = []
	for (const name of new Set(packageNames)) {
		const pkg = packages.get(name)
		if (!pkg) {
			throw new Error(
				`Source build target ${name} is not selected by this consumer's source dependency closure`,
			)
		}
		if (!sourcePackageNeedsBuild(pkg.manifest)) {
			throw new Error(`Source build target ${name} does not expose a required build artifact`)
		}
		targets.push(pkg)
	}
	return targets
}

export function removeStaleArchiveNodeModules(root: string): boolean {
	const archiveNodeModules = resolve(root, '.ci/pluxel/node_modules')
	if (!lstatSync(archiveNodeModules, { throwIfNoEntry: false })) return false
	rmSync(archiveNodeModules, { recursive: true, force: true })
	return true
}

export function createSourceInstallArgs(overrides: Record<string, string>, frozenLockfile = false) {
	return frozenLockfile ? ['install', '--frozen-lockfile'] : ['install']
}

export function createPnpmInvocation(packageManager: string | undefined, args: string[]) {
	if (packageManager && !packageManager.startsWith('pnpm@')) {
		throw new Error(`Source workspaces require pnpm, but packageManager is ${packageManager}`)
	}
	const version = packageManager?.slice('pnpm@'.length)
	const exactVersion = version && /^\d+\.\d+\.\d+(?:-[\dA-Za-z.-]+)?(?:\+[\w.-]+)?$/.test(version)
	return exactVersion ? { command: 'corepack', args: ['pnpm', ...args] } : { command: 'pnpm', args }
}

export function createSourceBuildArgs(
	names: readonly string[],
	hasVitePlus: boolean,
	force = false,
	sourceBuildTask?: string,
) {
	if (
		sourceBuildTask !== undefined &&
		(!hasVitePlus ||
			typeof sourceBuildTask !== 'string' ||
			!/^[a-zA-Z0-9][a-zA-Z0-9:_-]*$/.test(sourceBuildTask))
	) {
		throw new Error('pluxel.sourceBuildTask must name a root Vite+ task in a Vite+ workspace')
	}
	if (!hasVitePlus) {
		return [
			[...names.flatMap((name) => ['--filter', `${name}...`]), '--if-present', 'run', 'build'],
		]
	}
	const run = ['run', ...(force ? ['--no-cache'] : [])]
	return sourceBuildTask
		? [[...run, '--workspace-root', sourceBuildTask]]
		: names.map((name) => [...run, `${name}#build`])
}

async function runPnpmInstall(
	root: string,
	overrides: Record<string, string>,
	checkouts: ResolvedSourceCheckout[],
	frozenLockfile: boolean,
	application = false,
) {
	const generated = resolve(root, '.pluxel/source-pnpmfile.cjs')
	if (application || Object.keys(overrides).length > 0 || existsSync(generated)) {
		// A workspace already bound as an application retains its committed two-mode hook.
		if (!application && !applicationSourceHook(root)) {
			ensureSourcePnpmfileBootstrap(root)
			if (
				readFileSync(resolve(root, '.pnpmfile.cjs'), 'utf8') === sourcePnpmfileBootstrapContents()
			)
				await updateSourceBootstrapIgnore(root, false)
		}
		const stableOverrides = materializeSourceOverrides(root, overrides, checkouts)
		writeSourcePnpmfile(root, stableOverrides)
	}
	await runPnpm(createSourceInstallArgs(overrides, frozenLockfile), root)
}

export function materializeSourceOverrides(
	root: string,
	overrides: Record<string, string>,
	checkouts: ResolvedSourceCheckout[],
) {
	const stable: Record<string, string> = {}
	const desiredLinks = new Map<string, Set<string>>()
	for (const [name, specifier] of Object.entries(overrides)) {
		if (!specifier.startsWith('link:')) throw new Error(`Unsupported source override: ${specifier}`)
		const sourcePackageDir = resolve(specifier.slice('link:'.length))
		const checkout = findOwningCheckout(checkouts, sourcePackageDir)
		if (!checkout) throw new Error(`Source package ${name} is outside every declared checkout`)
		const sourceLink = ensureSourceTargetLink(root, checkout, name, sourcePackageDir)
		const repositoryRoot = dirname(sourceLink)
		const desired = desiredLinks.get(repositoryRoot) ?? new Set<string>()
		desired.add(basename(sourceLink))
		desiredLinks.set(repositoryRoot, desired)
		stable[name] = `link:${relativePath(root, sourceLink)}`
	}
	pruneStaleSourceTargetLinks(root, desiredLinks)
	return stable
}

function diagnoseSourceOverlay(
	root: string,
	overrides: Record<string, string>,
	checkouts: ResolvedSourceCheckout[],
	errors: string[],
	application = false,
) {
	const bootstrap = resolve(root, '.pnpmfile.cjs')
	if (!existsSync(bootstrap)) {
		errors.push(`Source overlay is not installed in ${root}; run \`pluxel source install\``)
		return
	}
	const contents = readFileSync(bootstrap, 'utf8')
	if (!applicationSourceHook(root) && (application || !providerHook(contents))) {
		errors.push(`Source overlay bootstrap is stale or custom: ${bootstrap}`)
	}

	const stable = expectedStableOverrides(root, overrides, checkouts, errors)
	const generated = resolve(root, '.pluxel/source-pnpmfile.cjs')
	if (!existsSync(generated)) {
		errors.push(`Source overlay config is missing: ${generated}`)
	} else if (readFileSync(generated, 'utf8') !== sourcePnpmfileContents(stable)) {
		errors.push(`Source overlay config does not match the current package closure: ${generated}`)
	}
}

function expectedStableOverrides(
	root: string,
	overrides: Record<string, string>,
	checkouts: ResolvedSourceCheckout[],
	errors: string[],
) {
	const stable: Record<string, string> = {}
	const expectedPaths = new Set<string>()
	for (const [name, specifier] of Object.entries(overrides)) {
		if (!specifier.startsWith('link:')) {
			errors.push(`Unsupported source override: ${specifier}`)
			continue
		}
		const sourcePackageDir = resolve(specifier.slice('link:'.length))
		const checkout = findOwningCheckout(checkouts, sourcePackageDir)
		if (!checkout) {
			errors.push(`Source package ${name} is outside every declared checkout`)
			continue
		}
		const path = sourceTargetPath(root, checkout, name)
		expectedPaths.add(path)
		stable[name] = `link:${relativePath(root, path)}`
		let stat: ReturnType<typeof lstatSync> | undefined
		try {
			stat = lstatSync(path)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
		}
		if (!stat?.isSymbolicLink()) {
			errors.push(`Source package proxy is missing: ${path}`)
			continue
		}
		const actual = resolve(dirname(path), readlinkSync(path))
		const expectedTarget = existsSync(sourcePackageDir)
			? realpathSync(sourcePackageDir)
			: sourcePackageDir
		if (actual !== expectedTarget) {
			errors.push(`Source package proxy is stale: ${path} -> ${actual}`)
		}
	}
	for (const path of findUnexpectedSourceProxyPaths(root, expectedPaths)) {
		errors.push(`Stale source package proxy: ${path}`)
	}
	return stable
}

export function writeSourcePnpmfile(root: string, overrides: Record<string, string>) {
	const path = resolve(root, '.pluxel/source-pnpmfile.cjs')
	const contents = sourcePnpmfileContents(overrides)
	mkdirSync(dirname(path), { recursive: true })
	const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
	try {
		writeFileSync(temporary, contents, 'utf8')
		renameSync(temporary, path)
	} finally {
		rmSync(temporary, { force: true })
	}
	return path
}

function sourcePnpmfileContents(overrides: Record<string, string>) {
	return [
		'// Generated by `pluxel source install`; machine-local and safe to delete.',
		`const sourceOverrides = ${JSON.stringify(overrides, null, 2)}`,
		'module.exports = {',
		'\thooks: {',
		'\t\tupdateConfig(config) {',
		'\t\t\tconfig.overrides = { ...config.overrides, ...sourceOverrides }',
		'\t\t\treturn config',
		'\t\t},',
		'\t},',
		'}',
		'',
	].join('\n')
}

function providerHook(contents: string) {
	return (
		contents === sourcePnpmfileBootstrapContents() ||
		/require\(\s*(['"])\.\/\.pluxel\/source-pnpmfile\.cjs\1\s*\)/.test(contents)
	)
}

const customHookCompanion = 'pluxel.pnpmfile.cjs'

function matchesRecordedHook(
	root: string,
	file: string,
	contents: string,
	mode: 'git' | 'archive',
) {
	if (
		!contents.startsWith('// Generated by pluxel source install.') ||
		!lstatSync(resolve(root, file)).isFile()
	)
		return false
	let manifest: string
	if (mode === 'git') {
		const result = spawnSync('git', ['show', 'HEAD:./.ci/pluxel/manifest.json'], {
			cwd: root,
			encoding: 'utf8',
			env: sourceGitEnvironment(),
		})
		if (result.status !== 0) return false
		manifest = result.stdout
	} else {
		const path = resolve(root, '.ci/pluxel/manifest.json')
		if (!existsSync(path)) return false
		manifest = readFileSync(path, 'utf8')
	}
	return (
		JSON.parse(manifest)?.inputs?.[file] === createHash('sha256').update(contents).digest('hex')
	)
}

export function applicationSourceHook(root: string, archive = false) {
	const path = resolve(root, '.pnpmfile.cjs')
	if (!existsSync(path)) return undefined
	const contents = readFileSync(path, 'utf8')
	const matches = (file: string, bytes: string) =>
		bytes === archivePnpmfileContents() ||
		(archive && matchesRecordedHook(root, file, bytes, 'archive'))
	if (matches('.pnpmfile.cjs', contents)) return '.pnpmfile.cjs'
	const companion = resolve(root, customHookCompanion)
	if (
		/require\(\s*(['"])\.\/pluxel\.pnpmfile\.cjs\1\s*\)/.test(contents) &&
		existsSync(companion) &&
		matches(customHookCompanion, readFileSync(companion, 'utf8'))
	) {
		return customHookCompanion
	}
	return undefined
}

export function ensureSourcePnpmfileBootstrap(root: string, application = false) {
	const path = resolve(root, '.pnpmfile.cjs')
	const contents = application ? archivePnpmfileContents() : sourcePnpmfileBootstrapContents()
	if (existsSync(path)) {
		const current = readFileSync(path, 'utf8')
		if (application ? applicationSourceHook(root) : providerHook(current)) return path
		if (
			application &&
			(current === sourcePnpmfileBootstrapContents() ||
				matchesRecordedHook(root, '.pnpmfile.cjs', current, 'git'))
		) {
			writeFileAtomic(path, contents)
			return path
		}
		if (application) {
			const companion = resolve(root, customHookCompanion)
			if (
				!existsSync(companion) ||
				matchesRecordedHook(root, customHookCompanion, readFileSync(companion, 'utf8'), 'git')
			)
				writeFileAtomic(companion, contents)
			if (readFileSync(companion, 'utf8') !== contents)
				throw new Error(
					`Custom pnpm hook companion already occupies ${companion}; move it before running source install.`,
				)
			if (applicationSourceHook(root)) return path
			throw new Error(
				`Preserved custom hook ${path}. Call require('./${customHookCompanion}').hooks.updateConfig(config) after its own updateConfig, return the result, then run source install again. Commit both files.`,
			)
		}
		throw new Error(
			`Source workspace requires ${path}, but the project already owns a custom pnpmfile. Compose its hooks with .pluxel/source-pnpmfile.cjs explicitly.`,
		)
	}
	writeFileAtomic(path, contents)
	return path
}

export function sourcePnpmfileBootstrapContents(
	marker = '// Generated by `pluxel source install`; machine-local and safe to delete.',
) {
	return [
		marker,
		"const { existsSync } = require('node:fs')",
		"const { resolve } = require('node:path')",
		"const generated = resolve(__dirname, '.pluxel/source-pnpmfile.cjs')",
		'if (!existsSync(generated)) {',
		'\tthrow new Error(',
		"\t\t'Source overlay is missing. Run `pluxel source install` from an independently installed CLI.',",
		'\t)',
		'}',
		'module.exports = require(generated)',
		'',
	].join('\n')
}

function writeFileAtomic(path: string, contents: string) {
	const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
	try {
		writeFileSync(temporary, contents, 'utf8')
		renameSync(temporary, path)
	} finally {
		rmSync(temporary, { force: true })
	}
}

function ensureSourceTargetLink(
	root: string,
	checkout: ResolvedSourceCheckout,
	name: string,
	sourcePackageDir: string,
) {
	const consumerRoot = realpathSync(root)
	const target = realpathSync(sourcePackageDir)
	if (isInside(target, consumerRoot)) {
		throw new Error(
			`Source package ${name} contains the consumer workspace and cannot be linked safely: ${target} -> ${consumerRoot}`,
		)
	}

	const linksRoot = resolve(root, '.pluxel/sources')
	const path = sourceTargetPath(root, checkout, name)
	const repositoryRoot = dirname(path)
	mkdirSync(linksRoot, { recursive: true })

	let repositoryStat: ReturnType<typeof lstatSync> | undefined
	try {
		repositoryStat = lstatSync(repositoryRoot)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	if (repositoryStat && !repositoryStat.isDirectory()) {
		throw new Error(`Refusing to replace non-directory source path: ${repositoryRoot}`)
	}
	mkdirSync(repositoryRoot, { recursive: true })

	let stat: ReturnType<typeof lstatSync> | undefined
	try {
		stat = lstatSync(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	if (stat) {
		if (!stat.isSymbolicLink()) {
			throw new Error(`Refusing to replace non-symlink source path: ${path}`)
		}
		const current = resolve(dirname(path), readlinkSync(path))
		if (current === target) return path
		rmSync(path)
	}
	const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
	try {
		symlinkSync(target, temporary, process.platform === 'win32' ? 'junction' : 'dir')
		renameSync(temporary, path)
	} finally {
		rmSync(temporary, { force: true })
	}
	return path
}

function sourceTargetPath(root: string, checkout: ResolvedSourceCheckout, name: string) {
	const repositoryId = createHash('sha256').update(checkout.repository).digest('hex').slice(0, 12)
	const packageHash = createHash('sha256').update(name).digest('hex').slice(0, 12)
	const packageSlug = name.replace(/^@/, '').replaceAll('/', '+')
	return resolve(root, '.pluxel/sources', repositoryId, `${packageSlug}-${packageHash}`)
}

function findOwningCheckout(checkouts: ResolvedSourceCheckout[], sourcePackageDir: string) {
	return checkouts
		.filter((candidate) => isInside(candidate.root, sourcePackageDir))
		.sort((a, b) => b.root.length - a.root.length)[0]
}

function pruneStaleSourceTargetLinks(
	root: string,
	desiredLinks: ReadonlyMap<string, ReadonlySet<string>>,
) {
	const expected = new Set(
		[...desiredLinks].flatMap(([repositoryRoot, names]) =>
			[...names].map((name) => resolve(repositoryRoot, name)),
		),
	)
	for (const path of findUnexpectedSourceProxyPaths(root, expected)) {
		const stat = lstatSync(path)
		if (!stat.isSymbolicLink()) {
			throw new Error(`Refusing to remove non-symlink stale source path: ${path}`)
		}
		rmSync(path)
	}
}

function findUnexpectedSourceProxyPaths(root: string, expected: ReadonlySet<string>) {
	const linksRoot = resolve(root, '.pluxel/sources')
	if (!existsSync(linksRoot)) return []
	const unexpected: string[] = []
	for (const repository of readdirSync(linksRoot, { withFileTypes: true })) {
		const repositoryRoot = resolve(linksRoot, repository.name)
		if (!repository.isDirectory()) {
			if (!expected.has(repositoryRoot)) unexpected.push(repositoryRoot)
			continue
		}
		for (const entry of readdirSync(repositoryRoot, { withFileTypes: true })) {
			const path = resolve(repositoryRoot, entry.name)
			if (!expected.has(path)) unexpected.push(path)
		}
	}
	return unexpected.sort()
}

function isInside(root: string, path: string) {
	const rel = relativePath(root, path)
	return rel === '.' || (!rel.startsWith('../') && rel !== '..')
}

function relativePath(from: string, to: string) {
	return (relative(resolve(from), resolve(to)) || '.').replaceAll('\\', '/')
}

async function buildSourceCheckout(
	checkout: ResolvedSourceCheckout,
	plan: SourceWorkspacePlan,
	log: (...args: unknown[]) => void,
	selected?: readonly SourceWorkspacePackage[],
	force = false,
) {
	const targets = (selected ?? plan.selectedByRepository.get(checkout.repository) ?? []).filter(
		(pkg) => sourcePackageNeedsBuild(pkg.manifest),
	)
	if (targets.length === 0) {
		log(`→ No build artifacts required from ${checkout.repository}`)
		return
	}
	log(`\n→ Building ${targets.map((pkg) => pkg.name).join(', ')} from ${checkout.repository}`)
	const manifest = checkout.workspace.rootManifest
	const hasVitePlus = Boolean(
		manifest.devDependencies?.['vite-plus'] || manifest.dependencies?.['vite-plus'],
	)
	const names = targets.map(({ name }) => name)
	const sourceBuildTask = manifest.pluxel?.sourceBuildTask
	const args = createSourceBuildArgs(names, hasVitePlus, force, sourceBuildTask)
	if (hasVitePlus) {
		// Resolve only this checkout's installation; a consumer/global vp must not own its tasks.
		const packagePath = resolve(checkout.root, 'node_modules/vite-plus/package.json')
		const installed = JSON.parse(readFileSync(packagePath, 'utf8')) as { bin: { vp: string } }
		const executable = resolve(dirname(packagePath), installed.bin.vp)
		for (const invocation of args) {
			await runInherited(
				process.execPath,
				[executable, ...invocation],
				checkout.root,
				sourceBuildTask ? names : undefined,
			)
		}
	} else {
		for (const invocation of args) {
			await runPnpm(invocation, checkout.root, manifest.packageManager)
		}
	}
}

function acquireSourceInstallLocks(roots: string[]): () => void {
	const locks: Array<{ descriptor: number; path: string }> = []
	try {
		for (const root of [...new Set(roots.map((candidate) => realpathSync(candidate)))].sort()) {
			const directory = resolve(root, '.pluxel')
			const path = resolve(directory, 'source-install.lock')
			mkdirSync(directory, { recursive: true })
			let descriptor: number
			try {
				descriptor = openSync(path, 'wx', 0o600)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
					throw new Error(`Another source install owns ${path}`, { cause: error })
				}
				throw error
			}
			writeFileSync(descriptor, `${process.pid}\n`, 'utf8')
			locks.push({ descriptor, path })
		}
	} catch (error) {
		releaseSourceInstallLocks(locks)
		throw error
	}
	return () => releaseSourceInstallLocks(locks)
}

function releaseSourceInstallLocks(locks: Array<{ descriptor: number; path: string }>) {
	for (const lock of locks.toReversed()) {
		closeSync(lock.descriptor)
		try {
			unlinkSync(lock.path)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
		}
	}
}

async function runPnpm(args: string[], cwd: string, packageManager = readPackageManager(cwd)) {
	const invocation = createPnpmInvocation(packageManager, args)
	if (invocation.command === 'corepack' && packageManager?.startsWith('pnpm@')) {
		const expectedVersion = packageManager.slice('pnpm@'.length).split('+')[0]
		const probe = spawnSync('pnpm', ['--version'], {
			cwd,
			env: sourceChildEnvironment(cwd),
			encoding: 'utf8',
			shell: process.platform === 'win32',
		})
		if (probe.status === 0 && probe.stdout.trim() === expectedVersion) {
			await runInherited('pnpm', args, cwd)
			return
		}
	}
	await runInherited(invocation.command, invocation.args, cwd)
}

function readPackageManager(root: string): string | undefined {
	const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
		packageManager?: unknown
	}
	const packageManager = manifest.packageManager
	if (packageManager !== undefined && typeof packageManager !== 'string') {
		throw new Error(`${resolve(root, 'package.json')}: packageManager must be a string`)
	}
	return packageManager as string | undefined
}

async function runInherited(
	command: string,
	args: string[],
	cwd: string,
	targets?: readonly string[],
) {
	const { spawn } = await import('node:child_process')
	await new Promise<void>((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd,
			env: {
				...sourceChildEnvironment(cwd),
				PLUXEL_SOURCE_BUILD_TARGETS: targets && JSON.stringify(targets),
			},
			stdio: 'inherit',
			shell: process.platform === 'win32',
		})
		child.once('error', reject)
		child.once('exit', (code) => {
			if (code === 0) resolvePromise()
			else reject(new Error(`${command} ${args.join(' ')} failed in ${cwd}`))
		})
	})
}

export function sourceChildEnvironment(root: string): NodeJS.ProcessEnv {
	const env = sourceGitEnvironment()
	// A source checkout owns package-manager selection independently from the consumer. Keeping the
	// consumer's marker makes pnpm think Corepack already pinned it and prevents nested exact
	// packageManager declarations from switching versions.
	delete env.COREPACK_ROOT
	// Nested member scripts must resolve catalogs from this checkout, never from the consumer.
	env.PNPM_CONFIG_WORKSPACE_DIR = root
	return env
}

async function settleSourceOperations(operations: Promise<unknown>[]): Promise<void> {
	const results = await Promise.allSettled(operations)
	const failures = results
		.filter((result) => result.status === 'rejected')
		.map((result) => result.reason)
	if (failures.length === 1) throw failures[0]
	if (failures.length > 1) throw new AggregateError(failures, 'Source operations failed')
}
