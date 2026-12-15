import { existsSync, realpathSync } from 'node:fs'
import { relative, resolve } from 'pathe'
import {
	normalizeRepositoryIdentity,
	readSourceCheckoutRegistry,
	SOURCE_CONFIG_FILE,
	tryReadSourceProjectConfig,
} from './config'
import { discoverCheckoutRepository, discoverCliCheckout } from './registry'
import { readDevelopmentCheckouts } from '../workspace/setup'
import {
	collectManifestDependencyNames,
	scanSourceWorkspace,
	type ScannedSourceWorkspace,
	type SourceWorkspacePackage,
} from './workspace'

export interface ResolvedSourceCheckout {
	repository: string
	root: string
	origin: 'registered' | 'cli' | 'bound' | 'explicit'
	workspace: ScannedSourceWorkspace
	sources: string[]
	singletons: string[]
}

export interface SourceWorkspacePlan {
	root: string
	configPath: string
	registryPath: string
	bindings: Record<string, string>
	checkout?: string
	switchCore?: boolean
	singletons: string[]
	checkouts: ResolvedSourceCheckout[]
	selectedPackages: SourceWorkspacePackage[]
	selectedByRepository: Map<string, SourceWorkspacePackage[]>
	executionLevels: ResolvedSourceCheckout[][]
	overrides: Record<string, string>
}

export async function createSourceWorkspacePlan(options: {
	root: string
	configPath?: string
	registryPath: string
	checkout?: string
	consumerRoot?: string
}): Promise<SourceWorkspacePlan> {
	const root = realpathSync(options.root)
	const consumerRoot = options.consumerRoot ?? root
	const configPath = options.configPath ?? SOURCE_CONFIG_FILE
	const config = tryReadSourceProjectConfig(consumerRoot, configPath) ?? {
		version: 1,
		sources: [],
		singletons: [],
	}
	const owning = Object.entries(discoverCliCheckout(import.meta.url)).map(([repository, path]) => ({
		repository,
		root: path,
	}))[0]
	const available = new Map<string, Pick<ResolvedSourceCheckout, 'root' | 'origin'>>()
	if (owning) available.set(owning.repository, { root: owning.root, origin: 'cli' })
	const bound = readDevelopmentCheckouts(root) ?? {}
	for (const [repository, path] of Object.entries(bound)) {
		available.set(repository, { root: path, origin: 'bound' })
	}
	let registered: Record<string, string> | undefined
	let replacement: string | undefined
	if (options.checkout) {
		const path = realpathSync(options.checkout)
		replacement = await discoverCheckoutRepository(path)
		if (!replacement) throw new Error(`Expected a Git worktree root with an origin remote: ${path}`)
		if (replacement === owning?.repository && path !== realpathSync(owning.root)) {
			throw new Error(`Switch Pluxel using the CLI from its new checkout: ${path}`)
		}
		available.set(replacement, { root: path, origin: 'explicit' })
	}
	if (
		owning &&
		bound[owning.repository] &&
		replacement !== owning.repository &&
		bound[owning.repository] !== realpathSync(owning.root)
	) {
		throw new Error(
			`Source CLI belongs to ${owning.root}; application expects ${bound[owning.repository]}`,
		)
	}
	const checkouts = new Map<string, ResolvedSourceCheckout>()
	const visiting = new Set<string>()

	const loadCheckout = async (repository: string): Promise<void> => {
		const normalized = normalizeRepositoryIdentity(repository)
		if (checkouts.has(normalized)) return
		if (visiting.has(normalized)) {
			throw new Error(`Source repository cycle includes ${normalized}`)
		}
		let checkout = available.get(normalized)
		if (!checkout) {
			registered ??= readSourceCheckoutRegistry(options.registryPath).checkouts
			const path = registered[normalized]
			if (path) checkout = { root: path, origin: 'registered' }
		}
		if (!checkout) {
			throw new Error(
				`Source checkout is not registered: ${normalized}\nRun \`pluxel source register <path>\`.`,
			)
		}
		if (!existsSync(checkout.root)) {
			throw new Error(`Source checkout does not exist: ${normalized} -> ${checkout.root}`)
		}
		const checkoutRoot = realpathSync(checkout.root)
		visiting.add(normalized)
		const nested = tryReadSourceProjectConfig(checkoutRoot)
		// A provider is also an independent consumer when installing its workspace. Apply the
		// same implicit Git CLI source as a direct install, including its own dev dependencies.
		const sources = [
			...new Set([
				...(owning && normalized !== owning.repository ? [owning.repository] : []),
				...(nested?.sources ?? []),
			]),
		]
		for (const dependency of sources) await loadCheckout(dependency)
		const workspace = await scanSourceWorkspace(checkoutRoot)
		checkouts.set(normalized, {
			repository: normalized,
			root: checkoutRoot,
			origin: checkout.origin,
			workspace,
			sources,
			singletons: nested?.singletons ?? [],
		})
		visiting.delete(normalized)
	}

	if (owning) await loadCheckout(owning.repository)
	else if (config.sources.length === 0)
		throw new Error('Source install requires a Git CLI or explicit source repositories')
	for (const repository of config.sources) await loadCheckout(repository)

	if (replacement && !checkouts.has(replacement)) {
		throw new Error(`Checkout ${replacement} is not a source of ${root}`)
	}
	const consumer = await scanSourceWorkspace(consumerRoot)
	const resolvedCheckouts = [...checkouts.values()]
	const { owners: packageOwners, selected } = selectSourcePackages(consumer, resolvedCheckouts)
	if (selected.size === 0) {
		throw new Error(
			`Source workspace ${consumer.root} does not depend on any package provided by its declared sources`,
		)
	}

	const selectedByRepository = new Map<string, SourceWorkspacePackage[]>()
	for (const pkg of selected.values()) {
		const owner = packageOwners.get(pkg.name)!.checkout.repository
		const list = selectedByRepository.get(owner) ?? []
		list.push(pkg)
		selectedByRepository.set(owner, list)
	}
	for (const list of selectedByRepository.values()) {
		list.sort((a, b) => a.name.localeCompare(b.name))
	}
	const executionLevels = createRepositoryExecutionLevels(
		resolvedCheckouts,
		packageOwners,
		selected,
	)
	const activeRepositories = new Set(executionLevels.flat().map((checkout) => checkout.repository))
	const activeCheckouts = resolvedCheckouts.filter((checkout) =>
		activeRepositories.has(checkout.repository),
	)

	const overrides: Record<string, string> = Object.fromEntries(
		[...selected.values()]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((pkg) => [pkg.name, `link:${normalizeLinkPath(pkg.dir)}`]),
	)
	for (const singleton of config.singletons) {
		overrides[singleton] = resolveSingletonOverride(
			singleton,
			activeCheckouts,
			new Set(selected.keys()),
			false,
		)
	}
	const sortedOverrides = Object.fromEntries(
		Object.entries(overrides).sort(([left], [right]) => left.localeCompare(right)),
	)

	return {
		root,
		configPath: resolve(root, configPath),
		registryPath: options.registryPath,
		bindings: Object.fromEntries(
			resolvedCheckouts.map((checkout) => [checkout.repository, checkout.root]),
		),
		checkout: options.checkout,
		switchCore: Boolean(replacement && replacement === owning?.repository),
		singletons: config.singletons,
		checkouts: activeCheckouts,
		selectedPackages: [...selected.values()].sort((a, b) => a.name.localeCompare(b.name)),
		selectedByRepository,
		executionLevels,
		overrides: sortedOverrides,
	}
}

function createRepositoryExecutionLevels(
	checkouts: ResolvedSourceCheckout[],
	owners: Map<string, { checkout: ResolvedSourceCheckout; pkg: SourceWorkspacePackage }>,
	selected: Map<string, SourceWorkspacePackage>,
): ResolvedSourceCheckout[][] {
	const byRepository = new Map(checkouts.map((checkout) => [checkout.repository, checkout]))
	const active = new Set<string>()
	const include = (repository: string) => {
		if (active.has(repository)) return
		active.add(repository)
		for (const source of byRepository.get(repository)?.sources ?? []) {
			include(normalizeRepositoryIdentity(source))
		}
	}
	for (const name of selected.keys()) include(owners.get(name)!.checkout.repository)

	const dependencies = new Map<string, Set<string>>()
	for (const repository of active) {
		const checkout = byRepository.get(repository)!
		dependencies.set(
			repository,
			new Set(
				checkout.sources
					.map(normalizeRepositoryIdentity)
					.filter((dependency) => active.has(dependency)),
			),
		)
	}
	for (const [name, pkg] of selected) {
		const repository = owners.get(name)!.checkout.repository
		const names = collectManifestDependencyNames(pkg.manifest, { includeDev: false })
		for (const peer of Object.keys(pkg.manifest.peerDependencies ?? {})) {
			if (selected.has(peer)) names.add(peer)
		}
		for (const dependencyName of names) {
			const dependency = owners.get(dependencyName)?.checkout.repository
			if (dependency && dependency !== repository && active.has(dependency)) {
				dependencies.get(repository)!.add(dependency)
			}
		}
	}

	const levels: ResolvedSourceCheckout[][] = []
	const completed = new Set<string>()
	while (completed.size < active.size) {
		const ready = [...active]
			.filter(
				(repository) =>
					!completed.has(repository) &&
					[...(dependencies.get(repository) ?? [])].every((dependency) =>
						completed.has(dependency),
					),
			)
			.sort()
		if (ready.length === 0) {
			const remaining = [...active].filter((repository) => !completed.has(repository)).sort()
			throw new Error(`Source package dependency cycle includes ${remaining.join(', ')}`)
		}
		levels.push(ready.map((repository) => byRepository.get(repository)!))
		for (const repository of ready) completed.add(repository)
	}
	return levels
}

export function sourceCheckoutInstallOverrides(
	checkout: ResolvedSourceCheckout,
	plan: SourceWorkspacePlan,
	verifySingletons = true,
) {
	const providers = sourceCheckoutProviders(checkout, plan)
	if (providers.length === 0) return {}
	const { selected } = selectSourcePackages(checkout.workspace, providers)
	const output = Object.fromEntries(
		[...selected.values()].map((pkg) => [pkg.name, `link:${normalizeLinkPath(pkg.dir)}`]),
	)
	for (const singleton of checkout.singletons) {
		output[singleton] = resolveSingletonOverride(
			singleton,
			providers,
			new Set(selected.keys()),
			verifySingletons,
		)
	}
	return Object.fromEntries(Object.entries(output).sort(([a], [b]) => a.localeCompare(b)))
}

export function sourceCheckoutProviders(
	checkout: ResolvedSourceCheckout,
	plan: SourceWorkspacePlan,
) {
	const sources = new Set(checkout.sources)
	const selectedOwners = new Map(
		[...plan.selectedByRepository].flatMap(([repository, packages]) =>
			packages.map((pkg) => [pkg.name, repository] as const),
		),
	)
	for (const pkg of plan.selectedByRepository.get(checkout.repository) ?? []) {
		const deps = {
			...pkg.manifest.dependencies,
			...pkg.manifest.optionalDependencies,
			...pkg.manifest.peerDependencies,
		}
		for (const name of Object.keys(deps)) {
			const owner = selectedOwners.get(name)
			if (owner && owner !== checkout.repository) sources.add(owner)
		}
	}
	return collectSourceClosure([...sources], plan.checkouts)
}

/** A plan is calculable from manifests alone. Installed providers can now prove identity. */
export function verifySourceSingletons(plan: SourceWorkspacePlan) {
	const names = new Set(plan.selectedPackages.map((pkg) => pkg.name))
	for (const singleton of plan.singletons) {
		resolveSingletonOverride(singleton, plan.checkouts, names, true)
	}
}

export function describeSourcePath(root: string, path: string) {
	const rel = relative(root, path).replaceAll('\\', '/')
	return rel && !rel.startsWith('../') ? rel : path
}

function normalizeLinkPath(path: string) {
	return resolve(path).replaceAll('\\', '/')
}

function resolveSingletonOverride(
	name: string,
	checkouts: ResolvedSourceCheckout[],
	selectedPackages: Set<string>,
	verify: boolean,
) {
	const owners = checkouts.flatMap((checkout) =>
		checkout.workspace.packages.filter(
			(pkg) =>
				selectedPackages.has(pkg.name) &&
				(Object.hasOwn(pkg.manifest.dependencies ?? {}, name) ||
					Object.hasOwn(pkg.manifest.peerDependencies ?? {}, name)),
		),
	)
	if (owners.length === 0) {
		throw new Error(`Singleton ${name} has no selected source dependency or peer owner`)
	}
	// Several linked UI packages can share one installed peer. Compare physical
	// installations before linking; never pick one of conflicting copies.
	if (verify) {
		const installations = new Map<string, string[]>()
		for (const owner of owners) {
			const path = resolve(owner.dir, 'node_modules', name)
			let installation: string
			try {
				installation = realpathSync(path)
			} catch (cause) {
				throw new Error(
					`Cannot resolve singleton ${name} for ${owner.name} at ${path}; install the source checkout dependencies first`,
					{ cause },
				)
			}
			const names = installations.get(installation) ?? []
			names.push(owner.name)
			installations.set(installation, names)
		}
		if (installations.size !== 1)
			throw new Error(
				`Singleton ${name} resolves to different source installations: ${[...installations]
					.map(([path, names]) => `${names.join(', ')} -> ${path}`)
					.join('; ')}; align the source checkout dependencies first`,
			)
	}
	return `link:${normalizeLinkPath(resolve(owners[0]!.dir, 'node_modules', name))}`
}

function selectSourcePackages(
	consumer: ScannedSourceWorkspace,
	checkouts: ResolvedSourceCheckout[],
) {
	const owners = new Map<
		string,
		{ checkout: ResolvedSourceCheckout; pkg: SourceWorkspacePackage }
	>()
	for (const checkout of checkouts) {
		for (const pkg of checkout.workspace.packages) {
			const existing = owners.get(pkg.name)
			if (existing) {
				throw new Error(
					`Source package ${pkg.name} is provided by both ${existing.checkout.repository} and ${checkout.repository}`,
				)
			}
			owners.set(pkg.name, { checkout, pkg })
		}
	}

	const consumerPackageNames = new Set(consumer.packages.map((pkg) => pkg.name))
	const requested = new Set<string>()
	for (const pkg of consumer.packages) {
		for (const name of collectManifestDependencyNames(pkg.manifest, { includeDev: true })) {
			requested.add(name)
		}
	}
	if (consumer.packages.every((pkg) => pkg.dir !== consumer.root)) {
		for (const name of collectManifestDependencyNames(consumer.rootManifest, {
			includeDev: true,
		})) {
			requested.add(name)
		}
	}

	const selected = new Map<string, SourceWorkspacePackage>()
	const queue = [...requested]
	while (queue.length > 0) {
		const name = queue.shift()!
		if (consumerPackageNames.has(name)) continue
		const owned = owners.get(name)
		if (!owned || selected.has(name)) continue
		selected.set(name, owned.pkg)
		for (const dependency of collectManifestDependencyNames(owned.pkg.manifest, {
			includeDev: false,
		})) {
			queue.push(dependency)
		}
	}
	return { owners, selected }
}

function collectSourceClosure(repositories: string[], checkouts: ResolvedSourceCheckout[]) {
	const byRepository = new Map(checkouts.map((checkout) => [checkout.repository, checkout]))
	const included = new Set<string>()
	const visit = (repository: string) => {
		const normalized = normalizeRepositoryIdentity(repository)
		if (included.has(normalized)) return
		const checkout = byRepository.get(normalized)
		if (!checkout) throw new Error(`Missing resolved source checkout: ${normalized}`)
		included.add(normalized)
		for (const source of checkout.sources) visit(source)
	}
	for (const repository of repositories) visit(repository)
	return checkouts.filter((checkout) => included.has(checkout.repository))
}
