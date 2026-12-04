import { diagnoseWorkspaceDependencies } from '../workspace/dependencies'
import {
	diagnoseDevelopmentWorkspace,
	readDevelopmentCheckouts,
	assertDevelopmentBinding,
	developmentSource,
} from '../workspace/setup'
import { existsSync, realpathSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { archiveDoctor, type ArchiveManifest } from '../source/archive'
import { commitSourceWorkspace } from '../source/commit'
import { installSourceGitHooks } from '../source/git-hooks'
import { type ArgValues, define } from 'gunshi'
import { resolve } from 'pathe'
import {
	sourceBuildDefinition,
	sourceBuildArgs,
	sourceCommandDefinition,
	sourceCommitDefinition,
	sourceDoctorDefinition,
	sourceInstallDefinition,
	sourceListDefinition,
	sourceUnregisterDefinition,
	sourceRegisterArgs,
	sourceRegisterDefinition,
	sourceWorkspaceArgs,
} from '../command-manifest'
import { normalizeRepositoryIdentity, resolveSourceRegistryPath } from '../source/config'
import {
	buildSourceWorkspace,
	diagnoseSourceWorkspacePlan,
	installSourceWorkspace,
	inspectSourceConsumers,
} from '../source/execution'
import { createSourceWorkspacePlan, describeSourcePath } from '../source/plan'
import {
	discoverCheckoutRepository,
	registerSourceCheckout,
	resolveSourceCheckouts,
	unregisterSourceCheckout,
} from '../source/registry'
import { sourcePackageNeedsBuild } from '../source/workspace'

type SourceWorkspaceValues = ArgValues<typeof sourceWorkspaceArgs>
type SourceBuildValues = ArgValues<typeof sourceBuildArgs>
type SourceRegisterValues = ArgValues<typeof sourceRegisterArgs>

export const sourceListCommand = define({
	...sourceListDefinition,
	run(ctx) {
		const registryPath = resolveSourceRegistryPath(ctx.values.registry)
		ctx.log(`registry: ${registryPath}`)
		const checkouts = resolveSourceCheckouts(registryPath)
		if (checkouts.length === 0) ctx.log('No source checkouts. Run `pluxel source register <path>`.')
		for (const checkout of checkouts) {
			ctx.log(
				`${checkout.repository} (${checkout.origin}${existsSync(checkout.root) ? '' : ', missing'})`,
			)
			ctx.log(`  checkout: ${checkout.root}`)
		}
	},
})

export const sourceUnregisterCommand = define({
	...sourceUnregisterDefinition,
	run(ctx) {
		const repository = normalizeRepositoryIdentity(ctx.values.repository)
		const removed = unregisterSourceCheckout({
			registryPath: resolveSourceRegistryPath(ctx.values.registry),
			repository,
		})
		ctx.log(removed ? `Unregistered ${repository}` : `No registration for ${repository}`)
		ctx.log(
			'CLI checkout discovery still applies; run `pluxel source list` to see available sources.',
		)
	},
})

export const sourceRegisterCommand = define({
	...sourceRegisterDefinition,
	async run(ctx) {
		const values = ctx.values as SourceRegisterValues
		const checkoutRoot = resolve(values.checkout || '.')
		if (!existsSync(resolve(checkoutRoot, 'package.json'))) {
			throw new Error(`Source checkout has no package.json: ${checkoutRoot}`)
		}
		const repository = await discoverCheckoutRepository(checkoutRoot)
		if (!repository)
			throw new Error(`Cannot identify Git worktree and repository at ${checkoutRoot}`)
		if (values.repository && normalizeRepositoryIdentity(values.repository) !== repository)
			throw new Error(
				`Source repository mismatch at ${checkoutRoot}: expected ${values.repository}, found ${repository}`,
			)
		const registryPath = resolveSourceRegistryPath(values.registry)
		registerSourceCheckout({ registryPath, repository, checkoutRoot })
		ctx.log(`Registered ${repository}`)
		ctx.log(`  checkout: ${checkoutRoot}`)
		ctx.log(`  registry: ${registryPath}`)
	},
})

export const sourceDoctorCommand = define({
	...sourceDoctorDefinition,
	async run(ctx) {
		const values = ctx.values as SourceWorkspaceValues
		if (archiveMode()) return archiveDoctor(resolve(values.root), ctx.log)
		const plan = await loadPlan(values)
		const diagnostics = await diagnoseSourceWorkspacePlan(plan)
		diagnostics.errors.push(...diagnoseDevelopmentWorkspace(plan.root))
		for (const root of new Set([plan.root, ...plan.checkouts.map((checkout) => checkout.root)]))
			diagnostics.errors.push(...(await diagnoseWorkspaceDependencies(root)))
		printPlan(ctx.log, plan)
		for (const warning of diagnostics.warnings) ctx.log(`warning: ${warning}`)
		if (diagnostics.errors.length > 0) {
			throw new Error(diagnostics.errors.join('\n'))
		}
		ctx.log('Source workspace is valid.')
	},
})

export const sourceBuildCommand = define({
	...sourceBuildDefinition,
	async run(ctx) {
		const values = ctx.values as SourceBuildValues
		const plan = await loadCheckedPlan(values)
		await buildSourceWorkspace({
			plan,
			packages: normalizeSourceBuildPackages(values.package),
			force: values.force,
			log: ctx.log,
		})
	},
})

export const sourceCommitCommand = define({
	...sourceCommitDefinition,
	async run(ctx) {
		const root = realpathSync(resolve(ctx.values.root))
		if (archiveMode()) throw new Error('source commit requires a Git-bound application.')
		assertGitCli(root)
		const errors = diagnoseDevelopmentWorkspace(root)
		if (errors.length > 0) throw new Error(errors.join('\n'))
		const localCli = resolve(root, 'node_modules/@pluxel/cli/bin/pluxel.mjs')
		const expectedCli = resolve(developmentSource().root, 'packages/cli/bin/pluxel.mjs')
		if (
			!readDevelopmentCheckouts(root) ||
			!existsSync(localCli) ||
			realpathSync(localCli) !== realpathSync(expectedCli)
		)
			throw new Error(
				`Application ${root} must be bound to this checkout. Run the upstream CLI's source install --root ${root}.`,
			)
		await commitSourceWorkspace({
			root,
			registryPath: resolveSourceRegistryPath(ctx.values.registry),
			message: ctx.values.message,
			all: ctx.values.all,
			log: ctx.log,
		})
	},
})

export const sourceInstallCommand = define({
	...sourceInstallDefinition,
	async run(ctx) {
		const values = ctx.values as SourceWorkspaceValues & {
			build: boolean
			checkout?: string
			'frozen-lockfile': boolean
		}
		const plan = await loadCheckedPlan(values)
		await installSourceWorkspace({
			plan,
			build: values.build,
			frozenLockfile: values['frozen-lockfile'],
			log: ctx.log,
		})
		installSourceGitHooks(plan.root, ctx.log)
	},
})

export const sourceCommand = define({
	...sourceCommandDefinition,
	async run(ctx) {
		const values = ctx.values as SourceWorkspaceValues
		if (archiveMode()) return archiveDoctor(resolve(values.root), ctx.log)
		const plan = await loadPlan(values)
		printPlan(ctx.log, plan)
		for (const pkg of await inspectSourceConsumers(plan)) {
			ctx.log(
				`  ${pkg.consumer} → ${pkg.name}: ${pkg.actual ?? 'not installed'} (expected ${pkg.expected})`,
			)
		}
		// The working tree may already contain a new candidate; report the committed archive.
		if (existsSync(resolve(plan.root, '.git'))) {
			const options = { cwd: plan.root, encoding: 'utf8' as const }
			const path = '.ci/pluxel/manifest.json'
			const heads =
				spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], options).status === 0
			if (
				heads &&
				execFileSync('git', ['ls-tree', '--name-only', 'HEAD', '--', path], options).trim()
			) {
				const manifest: ArchiveManifest = JSON.parse(
					execFileSync('git', ['show', `HEAD:${path}`], options),
				)
				for (const pkg of manifest.packages)
					ctx.log(`  HEAD ${pkg.name}@${pkg.version}: ${pkg.commit} ${pkg.sha256}`)
			} else ctx.log('HEAD: no committed CI archives')
		}
	},
})

async function loadCheckedPlan(values: SourceWorkspaceValues & { checkout?: string }) {
	const plan = await loadPlan(values)
	const diagnostics = await diagnoseSourceWorkspacePlan(plan, { checkOverlay: false })
	if (diagnostics.errors.length > 0) throw new Error(diagnostics.errors.join('\n'))
	return plan
}

function archiveMode() {
	const mode = process.env.PLUXEL_SOURCE_MODE
	if (mode !== undefined && mode !== 'git' && mode !== 'archive')
		throw new Error(`Unknown PLUXEL_SOURCE_MODE: ${mode}`)
	return mode === 'archive'
}

function assertGitCli(root: string, checkout?: string) {
	const source = developmentSource()
	if (source.kind !== 'git')
		throw new Error(
			'Source workspaces require the CLI from a Pluxel Git checkout; npm users run pluxel workspace setup',
		)
	const switchCore = Boolean(checkout && realpathSync(resolve(checkout)) === source.root)
	assertDevelopmentBinding(root, source, undefined, switchCore)
}

function loadPlan(values: SourceWorkspaceValues & { checkout?: string }) {
	assertGitCli(resolve(values.root), values.checkout)
	return createSourceWorkspacePlan({
		root: resolve(process.cwd(), values.root || '.'),
		checkout: values.checkout,
		configPath: values.config,
		registryPath: resolveSourceRegistryPath(values.registry),
	})
}

function normalizeSourceBuildPackages(value: SourceBuildValues['package']): string[] | undefined {
	if (!value) return undefined
	const packages = (Array.isArray(value) ? value : [value])
		.map((name) => name.trim())
		.filter(Boolean)
	return packages.length > 0 ? [...new Set(packages)] : undefined
}

function printPlan(log: (...args: unknown[]) => void, plan: Awaited<ReturnType<typeof loadPlan>>) {
	log(`consumer: ${plan.root}`)
	log(`config: ${describeSourcePath(plan.root, plan.configPath)}`)
	log(`registry: ${plan.registryPath}`)
	log('sources:')
	for (const checkout of plan.checkouts) {
		const selected = plan.selectedByRepository.get(checkout.repository) ?? []
		log(`  - ${checkout.repository}`)
		log(`    checkout: ${checkout.root}`)
		log(`    origin: ${checkout.origin}`)
		log(`    packages: ${selected.map((pkg) => pkg.name).join(', ') || '(none)'}`)
		log(
			`    artifacts: ${
				selected
					.filter((pkg) => sourcePackageNeedsBuild(pkg.manifest))
					.map((pkg) => pkg.name)
					.join(', ') || '(none)'
			}`,
		)
	}
}
