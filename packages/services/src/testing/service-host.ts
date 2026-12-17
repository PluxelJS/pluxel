import {
	pluginDefinitionAddressEqual,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type CommitSummary,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
	type PluginSourceForkTarget,
	type RootContext,
} from '@pluxel/core'
import {
	closeOwnerInvocations,
	consumePluginDefinitionCandidate,
	requireConfigService,
	requirePluginService,
	type ConcretePluginDefinitionCandidate,
	type PluginService,
} from '@pluxel/core/internal'
import {
	collectPluginTestDraft,
	projectPluginTestCommitSummary,
	resolvePluginTestTarget,
	type PluginTestDraftAuthority,
	PluginLifecycleAssertionError,
	type PluginTestDependencyOverride,
	type PluginTestDependencyOverrideTarget,
	type PluginTestFailureCommitSummary,
	type PluginConstructor,
	type PluginInitialConfigOptions,
	type PluginInstanceFor,
	type PluginInstances,
	type PluginLifecycleAssertionOperation,
	type PluginTestCommitSummary,
	type PluginTestConfigInput,
	type PluginTestTarget,
	type PluginToken,
	type PluginTestProviderDefault,
	type PluginTestRawConfig,
} from '@pluxel/core/internal/test'
import {
	removeFork,
	createPluginCatalogSnapshot,
	requirePluginHostCoordinator,
	PluginGraphRejectedError,
	PluginRestartUnavailableError,
	PluginStartUnavailableError,
	HostPolicyMutationRejectedError,
	hostGraphPolicyPatch,
	type PluginApplyReport,
	type PluginCatalogEntryInput,
	type PluginHostCoordinator,
	type HostGraphPolicyPatchOperation,
	requireHostPolicyStore,
	type HostPolicyStore,
	type HostConfigStore,
} from '@pluxel/host/internal'
import { type ServiceInternalTestHostOptions } from './options'

import {
	type ServiceCommandsTestDriver,
	type ServiceConfigTestDriver,
	type ServiceHttpTestDriver,
} from './contracts'
import { createServiceTestDriverScope } from './driver-scope'
import { createServiceTestApplication, type ServiceInternalTestRootOptions } from './service-root'

export type ServicePluginStartOptions<TTarget extends PluginTestTarget = PluginTestTarget> =
	PluginInitialConfigOptions<TTarget> &
		Readonly<{
			/** Concrete candidates made available to production dependency resolution. */
			catalog?: readonly PluginConstructor[]
		}>

export type ServicePluginBatchStartOptions = Readonly<{
	/** Concrete candidates made available to production dependency resolution. */
	catalog?: readonly PluginConstructor[]
}>

export interface ServicePluginTestChange {
	start<TTarget extends PluginTestTarget>(
		target: TTarget,
		options?: ServicePluginStartOptions<TTarget>,
	): undefined
	start(targets: readonly PluginTestTarget[], options?: ServicePluginBatchStartOptions): undefined
	stop(target: PluginTestTarget): undefined
	restart(target: PluginTestTarget): undefined
	replaceDefinition(current: PluginConstructor, next: PluginConstructor): undefined
	readonly catalog: {
		add(plugins: PluginConstructor | readonly PluginConstructor[]): undefined
		remove(plugins: PluginConstructor | readonly PluginConstructor[]): undefined
	}
	readonly forks: {
		ensure<TTarget extends PluginSourceForkTarget>(
			target: TTarget,
			options?: PluginInitialConfigOptions<TTarget>,
		): undefined
		remove(target: PluginSourceForkTarget): undefined
	}
	readonly config: {
		seed<TTarget extends PluginTestTarget>(
			target: TTarget,
			value: PluginTestConfigInput<TTarget>,
		): undefined
	}
	readonly dependencies: {
		setDefault(input: PluginTestProviderDefault): undefined
		clearDefault(token: PluginToken): undefined
		setOverride(input: PluginTestDependencyOverride): undefined
		clearOverride(input: PluginTestDependencyOverrideTarget): undefined
	}
}

export interface ServiceTestHost extends AsyncDisposable {
	readonly config: ServiceConfigTestDriver
	readonly http: ServiceHttpTestDriver
	readonly commands: ServiceCommandsTestDriver
	start<TTarget extends PluginTestTarget>(
		target: TTarget,
		options?: ServicePluginStartOptions<TTarget>,
	): Promise<PluginInstanceFor<TTarget>>
	start<const TTargets extends readonly PluginTestTarget[]>(
		targets: TTargets,
		options?: ServicePluginBatchStartOptions,
	): Promise<PluginInstances<TTargets>>
	stop(target: PluginTestTarget): Promise<void>
	restart<TTarget extends PluginTestTarget>(target: TTarget): Promise<PluginInstanceFor<TTarget>>
	replaceDefinition(current: PluginConstructor, next: PluginConstructor): Promise<void>
	commit(build: (change: ServicePluginTestChange) => undefined): Promise<void>
	commitExpectFail(
		build: (change: ServicePluginTestChange) => undefined,
	): Promise<PluginTestFailureCommitSummary>
	require<TTarget extends PluginTestTarget>(target: TTarget): PluginInstanceFor<TTarget>
	isRunning(target: PluginTestTarget): boolean
	close(): Promise<void>
}

export type { ServiceTestHostOptions } from './options'

/** @internal Framework-only host authority; absent from `@pluxel/test`. */
export interface ServiceInternalTestHost extends ServiceTestHost {
	readonly ctx: RootContext
	readonly root: RootContext
	readonly pluginService: PluginService
	readonly configService: ReturnType<typeof requireConfigService>
	readonly coordinator: PluginHostCoordinator<CommitSummary>
	readonly stateStore: HostPolicyStore
	/** Validate target against committed catalog (rejecting stale replacements) without side effects. */
	resolveCommittedTarget(target: PluginTestTarget): PluginNodeAddress
}

type CatalogCommand = Readonly<{
	plugin: PluginConstructor
	candidate: ConcretePluginDefinitionCandidate
}>

type TargetCommand = Readonly<{
	target: PluginTestTarget
	address: PluginNodeAddress
	implementation: PluginConstructor
}>

type ReplacementCommand = Readonly<{
	current: PluginConstructor
	next: PluginConstructor
	definition: PluginDefinitionAddress
	candidate: ConcretePluginDefinitionCandidate
}>

type DefaultCommand =
	| Readonly<{ kind: 'set'; token: PluginToken; provider: PluginConstructor }>
	| Readonly<{ kind: 'clear'; token: PluginToken }>

type OverrideCommand =
	| Readonly<{
			kind: 'set'
			consumer: PluginTestTarget
			token: PluginToken
			provider: PluginTestTarget
	  }>
	| Readonly<{
			kind: 'clear'
			consumer: PluginTestTarget
			token: PluginToken
	  }>

type ServiceDraftPlan = {
	readonly starts: Map<string, TargetCommand>
	readonly stops: Map<string, TargetCommand>
	readonly restarts: Map<string, TargetCommand>
	readonly catalogAdds: Map<string, CatalogCommand>
	readonly catalogRemoves: Map<string, CatalogCommand>
	readonly forkEnsures: Map<string, TargetCommand>
	readonly forkRemoves: Map<string, TargetCommand>
	readonly replacements: Map<string, ReplacementCommand>
	readonly seeds: Map<string, Readonly<{ target: PluginTestTarget; values: PluginTestRawConfig[] }>>
	readonly defaults: Map<string, DefaultCommand>
	readonly overrides: Map<string, OverrideCommand>
	readonly targets: Map<string, PluginTestTarget>
}

type PreparedSeed = Readonly<{
	key: string
	address: PluginNodeAddress
	authority: NonNullable<ConcretePluginDefinitionCandidate['declaration']['config']>
	value: Readonly<Record<string, unknown>>
	candidate: Awaited<ReturnType<HostConfigStore['prepareConfigEdit']>>
}>

type RawCommit = Readonly<{
	summary: PluginTestCommitSummary
	targets: readonly PluginTestTarget[]
}>

const EMPTY_TEST_SUMMARY: PluginTestCommitSummary = Object.freeze({
	lifecycleReport: Object.freeze({ ok: true, issues: Object.freeze([]) }),
})

type ServiceInternalTestHostSetup = ServiceInternalTestRootOptions &
	Readonly<{
		/** Release composed test resources after invocation drain, before bodies and Host services close. */
		beforeClose?: () => void | Promise<void>
	}>

/** @internal Create the same world with explicit root/service authority. */
export async function createServiceInternalTestHost(
	config: ServiceInternalTestHostOptions = {},
	options: ServiceInternalTestHostSetup = {},
): Promise<ServiceInternalTestHost> {
	const world = await createServiceHostWorld(config, options)
	return world.internalHost
}

function createPlan(): ServiceDraftPlan {
	return {
		starts: new Map(),
		stops: new Map(),
		restarts: new Map(),
		catalogAdds: new Map(),
		catalogRemoves: new Map(),
		forkEnsures: new Map(),
		forkRemoves: new Map(),
		replacements: new Map(),
		seeds: new Map(),
		defaults: new Map(),
		overrides: new Map(),
		targets: new Map(),
	}
}

function createChange(
	plan: ServiceDraftPlan,
	authority: PluginTestDraftAuthority,
): ServicePluginTestChange {
	const recordTarget = (target: PluginTestTarget): TargetCommand => {
		authority.assertActive('Plugin target command')
		const resolved = resolvePluginTestTarget(target)
		const key = pluginNodeIndexKey(resolved.address)
		plan.targets.set(key, target)
		return Object.freeze({
			target,
			address: resolved.address,
			implementation: resolved.implementation,
		})
	}

	const addCatalogOne = (plugin: PluginConstructor): void => {
		const candidate = consumePluginDefinitionCandidate(plugin)
		const key = pluginDefinitionIndexKey(candidate.declaration.address)
		if (plan.catalogRemoves.has(key)) throw conflictError('catalog.add/catalog.remove', plugin)
		if (plan.replacements.has(key)) throw conflictError('catalog.add/replaceDefinition', plugin)
		const previous = plan.catalogAdds.get(key)
		if (previous && previous.plugin !== plugin) {
			throw conflictError('catalog.add', plugin, 'two implementations use one definition address')
		}
		plan.catalogAdds.set(key, Object.freeze({ plugin, candidate }))
	}

	const recordSeed = (target: PluginTestTarget, value: PluginTestRawConfig): void => {
		const command = recordTarget(target)
		const key = pluginNodeIndexKey(command.address)
		assertNoReplacementConflict(plan, command.address.definition, 'config.seed')
		const snapshot = snapshotRawConfig(value)
		const current = plan.seeds.get(key)
		if (current) current.values.push(snapshot)
		else plan.seeds.set(key, { target, values: [snapshot] })
	}

	const startOne = (
		target: PluginTestTarget,
		options: ServicePluginStartOptions | undefined,
	): void => {
		const command = recordTarget(target)
		const key = pluginNodeIndexKey(command.address)
		assertNoTargetLifecycleConflict(plan, key, 'start')
		assertNoReplacementConflict(plan, command.address.definition, 'start')
		addCatalogOne(command.implementation)
		if (command.address.variant === 'fork') plan.forkEnsures.set(key, command)
		plan.starts.set(key, command)
		for (const plugin of options?.catalog ?? []) addCatalogOne(plugin)
		if (options?.initialConfig !== undefined) recordSeed(target, options.initialConfig)
	}

	function start<TTarget extends PluginTestTarget>(
		target: TTarget,
		options?: ServicePluginStartOptions<TTarget>,
	): undefined
	function start(
		targets: readonly PluginTestTarget[],
		options?: ServicePluginBatchStartOptions,
	): undefined
	function start(
		input: PluginTestTarget | readonly PluginTestTarget[],
		options?: ServicePluginStartOptions,
	): undefined {
		authority.recordCommand('change.start()')
		if (Array.isArray(input)) {
			if (Object.hasOwn(options ?? {}, 'initialConfig')) {
				throw new TypeError('[pluxel/test] batch start() does not accept initialConfig')
			}
			assertNonEmptyUniqueTargets(input, 'change.start()')
			for (const target of input) startOne(target, options)
		} else {
			startOne(input as PluginTestTarget, options)
		}
		return undefined
	}

	const stop = (target: PluginTestTarget): undefined => {
		authority.recordCommand('change.stop()')
		const command = recordTarget(target)
		const key = pluginNodeIndexKey(command.address)
		assertNoTargetLifecycleConflict(plan, key, 'stop')
		assertNoReplacementConflict(plan, command.address.definition, 'stop')
		plan.stops.set(key, command)
		return undefined
	}

	const restart = (target: PluginTestTarget): undefined => {
		authority.recordCommand('change.restart()')
		const command = recordTarget(target)
		const key = pluginNodeIndexKey(command.address)
		assertNoTargetLifecycleConflict(plan, key, 'restart')
		assertNoReplacementConflict(plan, command.address.definition, 'restart')
		plan.restarts.set(key, command)
		return undefined
	}

	const replaceDefinition = (current: PluginConstructor, next: PluginConstructor): undefined => {
		authority.recordCommand('change.replaceDefinition()')
		const currentResolved = resolvePluginTestTarget(current)
		const candidate = consumePluginDefinitionCandidate(next)
		if (
			!pluginDefinitionAddressEqual(
				currentResolved.address.definition,
				candidate.declaration.address,
			)
		) {
			throw new TypeError(
				'[pluxel/test] replaceDefinition() constructors must have the same canonical definition address',
			)
		}
		const definition = currentResolved.address.definition
		assertDefinitionHasNoCommands(plan, definition, 'replaceDefinition')
		const key = pluginDefinitionIndexKey(definition)
		const previous = plan.replacements.get(key)
		if (previous && (previous.current !== current || previous.next !== next)) {
			throw conflictError('replaceDefinition', current, 'two different replacements')
		}
		plan.replacements.set(key, Object.freeze({ current, next, definition, candidate }))
		plan.targets.set(pluginNodeIndexKey(currentResolved.address), current)
		return undefined
	}

	const catalogAdd = (input: PluginConstructor | readonly PluginConstructor[]): undefined => {
		authority.recordCommand('change.catalog.add()')
		const values = typeof input === 'function' ? [input] : input
		assertNonEmpty(values, 'change.catalog.add()')
		for (const plugin of values) addCatalogOne(plugin)
		return undefined
	}

	const catalogRemove = (input: PluginConstructor | readonly PluginConstructor[]): undefined => {
		authority.recordCommand('change.catalog.remove()')
		const values = typeof input === 'function' ? [input] : input
		assertNonEmpty(values, 'change.catalog.remove()')
		for (const plugin of values) {
			const candidate = consumePluginDefinitionCandidate(plugin)
			const key = pluginDefinitionIndexKey(candidate.declaration.address)
			if (plan.catalogAdds.has(key)) throw conflictError('catalog.add/catalog.remove', plugin)
			assertDefinitionHasNoCommands(plan, candidate.declaration.address, 'catalog.remove')
			plan.catalogRemoves.set(key, Object.freeze({ plugin, candidate }))
		}
		return undefined
	}

	const forkEnsure = <TTarget extends PluginSourceForkTarget>(
		target: TTarget,
		options?: PluginInitialConfigOptions<TTarget>,
	): undefined => {
		authority.recordCommand('change.forks.ensure()')
		const command = recordTarget(target)
		if (command.address.variant !== 'fork') {
			throw new TypeError(
				'[pluxel/test] forks.ensure() requires a fork target from Plugin.fork(forkId)',
			)
		}
		const key = pluginNodeIndexKey(command.address)
		if (plan.forkRemoves.has(key)) throw conflictError('forks.ensure/forks.remove', target)
		assertNoReplacementConflict(plan, command.address.definition, 'forks.ensure')
		plan.forkEnsures.set(key, command)
		const initialConfig = (options as PluginInitialConfigOptions | undefined)?.initialConfig
		if (initialConfig !== undefined) recordSeed(target, initialConfig)
		return undefined
	}

	const forkRemove = (target: PluginSourceForkTarget): undefined => {
		authority.recordCommand('change.forks.remove()')
		const command = recordTarget(target)
		if (command.address.variant !== 'fork') {
			throw new TypeError(
				'[pluxel/test] forks.remove() requires a fork target from Plugin.fork(forkId)',
			)
		}
		const key = pluginNodeIndexKey(command.address)
		if (plan.forkEnsures.has(key)) throw conflictError('forks.ensure/forks.remove', target)
		plan.forkRemoves.set(key, command)
		return undefined
	}

	const seed = <TTarget extends PluginTestTarget>(
		target: TTarget,
		value: PluginTestConfigInput<TTarget>,
	): undefined => {
		authority.recordCommand('change.config.seed()')
		recordSeed(target, value as PluginTestRawConfig)
		return undefined
	}

	const setDefault = (input: PluginTestProviderDefault): undefined => {
		authority.recordCommand('change.dependencies.setDefault()')
		const key = pluginDefinitionIndexKey(input.token.definitionAddress())
		const previous = plan.defaults.get(key)
		if (previous && (previous.kind !== 'set' || previous.provider !== input.provider)) {
			throw conflictError('dependencies.setDefault', input.token)
		}
		plan.defaults.set(key, Object.freeze({ kind: 'set', ...input }))
		const provider = resolvePluginTestTarget(input.provider)
		plan.targets.set(pluginNodeIndexKey(provider.address), input.provider)
		return undefined
	}

	const clearDefault = (token: PluginToken): undefined => {
		authority.recordCommand('change.dependencies.clearDefault()')
		const key = pluginDefinitionIndexKey(token.definitionAddress())
		const previous = plan.defaults.get(key)
		if (previous && previous.kind !== 'clear') {
			throw conflictError('dependencies.setDefault/clearDefault', token)
		}
		plan.defaults.set(key, Object.freeze({ kind: 'clear', token }))
		return undefined
	}

	const overrideKey = (input: PluginTestDependencyOverrideTarget): string => {
		const consumer = resolvePluginTestTarget(input.consumer).address
		return `${pluginNodeIndexKey(consumer)}\0${pluginDefinitionIndexKey(input.token.definitionAddress())}`
	}

	const setOverride = (input: PluginTestDependencyOverride): undefined => {
		authority.recordCommand('change.dependencies.setOverride()')
		const key = overrideKey(input)
		const previous = plan.overrides.get(key)
		if (
			previous &&
			(previous.kind !== 'set' ||
				!sameTarget(previous.consumer, input.consumer) ||
				!sameTarget(previous.provider, input.provider))
		) {
			throw conflictError('dependencies.setOverride', input.consumer)
		}
		plan.overrides.set(key, Object.freeze({ kind: 'set', ...input }))
		for (const target of [input.consumer, input.provider]) {
			const resolved = resolvePluginTestTarget(target)
			plan.targets.set(pluginNodeIndexKey(resolved.address), target)
		}
		return undefined
	}

	const clearOverride = (input: PluginTestDependencyOverrideTarget): undefined => {
		authority.recordCommand('change.dependencies.clearOverride()')
		const key = overrideKey(input)
		const previous = plan.overrides.get(key)
		if (previous && previous.kind !== 'clear') {
			throw conflictError('dependencies.setOverride/clearOverride', input.consumer)
		}
		plan.overrides.set(key, Object.freeze({ kind: 'clear', ...input }))
		const resolved = resolvePluginTestTarget(input.consumer)
		plan.targets.set(pluginNodeIndexKey(resolved.address), input.consumer)
		return undefined
	}

	return Object.freeze({
		start,
		stop,
		restart,
		replaceDefinition,
		catalog: Object.freeze({ add: catalogAdd, remove: catalogRemove }),
		forks: Object.freeze({ ensure: forkEnsure, remove: forkRemove }),
		config: Object.freeze({ seed }),
		dependencies: Object.freeze({
			setDefault,
			clearDefault,
			setOverride,
			clearOverride,
		}),
	})
}

async function createServiceHostWorld(
	config: ServiceInternalTestHostOptions,
	rootOptions: ServiceInternalTestHostSetup = {},
): Promise<Readonly<{ host: ServiceTestHost; internalHost: ServiceInternalTestHost }>> {
	const application = await createServiceTestApplication(config, rootOptions)
	const ctx = application.ctx
	const pluginService = requirePluginService(ctx)
	const configService = requireConfigService(ctx) as HostConfigStore
	const stateStore = requireHostPolicyStore(ctx)
	const coordinator = requirePluginHostCoordinator(ctx)
	const enteredLifecycle = new Set<string>()
	const configuredTargets = new Set<string>()
	let firstCommit = true
	let disposal: Promise<void> | undefined

	const resolveCommittedTarget = (
		target: PluginTestTarget,
		options: { allowAbsent?: boolean } = {},
	): PluginNodeAddress => {
		const resolved = resolvePluginTestTarget(target)
		const entry = coordinator
			.catalogSnapshot()
			.byDefinition.get(pluginDefinitionIndexKey(resolved.address.definition))
		if (!entry) {
			if (options.allowAbsent) return resolved.address
			throw invalidTarget('target', target, 'is not available in the committed Host catalog')
		}
		if (entry.candidate.implementation !== resolved.implementation) throw staleTarget(target)
		if (resolved.address.variant === 'fork' && !forkExists(stateStore, resolved.address)) {
			if (options.allowAbsent) return resolved.address
			throw invalidTarget('target', target, 'fork identity is not present in Host state')
		}
		return resolved.address
	}

	const scope = createServiceTestDriverScope({ ctx, resolveTarget: resolveCommittedTarget })
	const collect = (build: (change: ServicePluginTestChange) => undefined): ServiceDraftPlan =>
		collectPluginTestDraft(build, (authority) => {
			const plan = createPlan()
			return Object.freeze({ change: createChange(plan, authority), plan })
		})

	const commitForkRemoval = async (plan: ServiceDraftPlan): Promise<RawCommit> => {
		const command = [...plan.forkRemoves.values()][0]!
		const address = command.address
		if (address.variant !== 'fork') throw new TypeError('[pluxel/test] invalid fork removal target')
		const result = await removeFork(ctx, address)
		if (result.ok === false) {
			throw Object.assign(
				new Error(`[pluxel/test] forks.remove() failed: ${result.message}`),
				result,
			)
		}
		const summary =
			'report' in result && result.report.core.status === 'committed'
				? projectPluginTestCommitSummary(result.report.core.summary, pluginService)
				: EMPTY_TEST_SUMMARY
		return Object.freeze({ summary, targets: Object.freeze([command.target]) })
	}

	const commitPlan = async (
		plan: ServiceDraftPlan,
		options: { rejectRunningStartCatalogChange?: boolean } = {},
	): Promise<RawCommit> => {
		assertForkRemoveExclusive(plan)
		if (plan.forkRemoves.size > 0) return commitForkRemoval(plan)

		return coordinator.runExclusive('service_test', async (session) => {
			const catalog = buildCatalog(plan, coordinator)
			await configService.prepareDefinitions(
				[...catalog.entries.values()].map(({ candidate }) => candidate.implementation),
			)
			validatePlan(plan, catalog.entries, pluginService, stateStore)
			if (
				options.rejectRunningStartCatalogChange &&
				catalog.snapshot &&
				[...plan.starts.values()].some(({ address }) => pluginService.isRunning(address))
			) {
				throw new Error(
					'[pluxel/test] start() cannot change catalog availability for an already-running target; use host.commit(change => ...) explicitly',
				)
			}
			const seeds = await prepareSeeds(
				plan,
				catalog.entries,
				configService,
				enteredLifecycle,
				configuredTargets,
			)
			for (const seed of seeds) {
				const ticket = configService.stageManagedConfig({
					owner: seed.address,
					authority: seed.authority,
					expectedRevision: configService.getConfigRevision(seed.address),
					value: seed.value,
					managed: seed.candidate.managed,
					candidate: seed.candidate,
				})
				try {
					await configService.flush()
					configService.confirmManagedConfig(ticket)
				} catch (error) {
					configService.discardManagedConfig(ticket)
					throw error
				}
				configuredTargets.add(seed.key)
			}

			const stateOperations = statePatchOperations(plan)
			let report: PluginApplyReport<CommitSummary>
			try {
				report = await session.update({
					...(catalog.snapshot ? { catalog: catalog.snapshot } : {}),
					...(stateOperations.length > 0
						? { graphPolicyPatch: hostGraphPolicyPatch(...stateOperations) }
						: {}),
					...(plan.starts.size > 0 || plan.stops.size > 0
						? {
								lifecycleCommands: [
									...Array.from(plan.starts.values(), ({ address }) => ({
										address,
										desiredState: 'running' as const,
									})),
									...Array.from(plan.stops.values(), ({ address }) => ({
										address,
										desiredState: 'stopped' as const,
									})),
								],
							}
						: {}),
					...(plan.starts.size > 0
						? { retryStartNodes: Array.from(plan.starts.values(), ({ address }) => address) }
						: {}),
					...(plan.restarts.size > 0
						? { restartNodes: Array.from(plan.restarts.values(), ({ address }) => address) }
						: {}),
					reason: 'service_test',
					mode: firstCommit ? 'cold-boot' : 'live',
				})
			} catch (error) {
				if (isPreCommitRejection(error)) {
					await rollbackSeeds(seeds, configService, configuredTargets)
				}
				throw error
			}

			firstCommit = false
			for (const command of plan.starts.values()) {
				enteredLifecycle.add(pluginNodeIndexKey(command.address))
			}
			for (const node of pluginService.readCommittedDependencyAdjacency().nodes) {
				enteredLifecycle.add(pluginNodeIndexKey(node))
			}
			if (report.reconciliation.length > 0 && report.core.status === 'unchanged') {
				throw new PluginGraphRejectedError(report.reconciliation)
			}
			const summary =
				report.core.status === 'committed'
					? projectPluginTestCommitSummary(report.core.summary, pluginService)
					: EMPTY_TEST_SUMMARY
			return Object.freeze({ summary, targets: Object.freeze([...plan.targets.values()]) })
		})
	}

	const assertStrict = (
		operation: PluginLifecycleAssertionOperation,
		commit: RawCommit,
		requiredRunning: readonly PluginTestTarget[] = [],
		requiredStopped: readonly PluginTestTarget[] = [],
	): void => {
		if (
			commit.summary.lifecycleReport.issues.length > 0 ||
			requiredRunning.some((target) => {
				const address = resolveCommittedTarget(target)
				return !pluginService.isRunning(address)
			}) ||
			requiredStopped.some((target) => {
				const address = resolveCommittedTarget(target)
				return pluginService.isRunning(address)
			})
		) {
			throw new PluginLifecycleAssertionError(operation, commit.targets, commit.summary)
		}
	}

	const runBuild = <T>(
		operation: PluginLifecycleAssertionOperation,
		build: (change: ServicePluginTestChange) => undefined,
		finish: (commit: RawCommit) => T,
	): Promise<T> =>
		scope.runMutation(operation, async () => {
			const committed = await commitPlan(collect(build), {
				rejectRunningStartCatalogChange: operation === 'start',
			})
			return finish(committed)
		})

	function start<TTarget extends PluginTestTarget>(
		target: TTarget,
		options?: ServicePluginStartOptions<TTarget>,
	): Promise<PluginInstanceFor<TTarget>>
	function start<const TTargets extends readonly PluginTestTarget[]>(
		targets: TTargets,
		options?: ServicePluginBatchStartOptions,
	): Promise<PluginInstances<TTargets>>
	function start(
		input: PluginTestTarget | readonly PluginTestTarget[],
		options?: ServicePluginStartOptions,
	): Promise<unknown> {
		const batch = Array.isArray(input)
		const targets = Object.freeze(
			batch ? [...input] : [input as PluginTestTarget],
		) as readonly PluginTestTarget[]
		if (batch && Object.hasOwn(options ?? {}, 'initialConfig')) {
			return Promise.reject(
				new TypeError('[pluxel/test] batch start() does not accept initialConfig'),
			)
		}
		const optionsSnapshot = snapshotStartOptions(options)
		return runBuild(
			'start',
			(change) =>
				batch ? change.start(targets, optionsSnapshot) : change.start(targets[0]!, optionsSnapshot),
			(commit) => {
				assertStrict('start', commit, targets)
				const instances = targets.map((target) => readRequired(target))
				return batch ? Object.freeze(instances) : instances[0]
			},
		)
	}

	const stop = (target: PluginTestTarget): Promise<void> =>
		runBuild(
			'stop',
			(change) => change.stop(target),
			(commit) => assertStrict('stop', commit, [], [target]),
		)

	const restart = <TTarget extends PluginTestTarget>(
		target: TTarget,
	): Promise<PluginInstanceFor<TTarget>> =>
		runBuild(
			'restart',
			(change) => change.restart(target),
			(commit) => {
				assertStrict('restart', commit, [target])
				return readRequired(target)
			},
		)

	const replaceDefinition = (current: PluginConstructor, next: PluginConstructor): Promise<void> =>
		runBuild(
			'replaceDefinition',
			(change) => change.replaceDefinition(current, next),
			(commit) => {
				assertStrict('replaceDefinition', commit)
				const definition = next.definitionAddress()
				const replacement = coordinator
					.catalogSnapshot()
					.byDefinition.get(pluginDefinitionIndexKey(definition))
				if (replacement?.candidate.implementation !== next) {
					throw new PluginLifecycleAssertionError('replaceDefinition', [current], commit.summary)
				}
			},
		)

	const commit = (build: (change: ServicePluginTestChange) => undefined): Promise<void> =>
		runBuild('commit', build, (result) => assertStrict('commit', result))

	const commitExpectFail = (
		build: (change: ServicePluginTestChange) => undefined,
	): Promise<PluginTestFailureCommitSummary> =>
		runBuild('commitExpectFail', build, (result) => {
			if (result.summary.lifecycleReport.issues.length === 0) {
				throw new PluginLifecycleAssertionError('commitExpectFail', result.targets, result.summary)
			}
			return result.summary as PluginTestFailureCommitSummary
		})

	const readRequired = <TTarget extends PluginTestTarget>(
		target: TTarget,
	): PluginInstanceFor<TTarget> => {
		const address = resolveCommittedTarget(target)
		const instance = pluginService.getInstance(address)
		if (!instance) throw invalidTarget('require', target, 'is not running')
		return instance as PluginInstanceFor<TTarget>
	}

	const requirePlugin = <TTarget extends PluginTestTarget>(
		target: TTarget,
	): PluginInstanceFor<TTarget> => {
		scope.assertQuery('require()')
		return readRequired(target)
	}

	const isRunning = (target: PluginTestTarget): boolean => {
		scope.assertQuery('isRunning()')
		const resolved = resolvePluginTestTarget(target)
		const entry = coordinator
			.catalogSnapshot()
			.byDefinition.get(pluginDefinitionIndexKey(resolved.address.definition))
		if (!entry) return false
		if (entry.candidate.implementation !== resolved.implementation) throw staleTarget(target)
		if (resolved.address.variant === 'fork' && !forkExists(stateStore, resolved.address)) {
			return false
		}
		return pluginService.isRunning(resolved.address)
	}

	const close = (): Promise<void> => {
		if (disposal) return disposal
		const scopeDisposal = scope.dispose(async () => {
			const errors: unknown[] = []
			try {
				await closeOwnerInvocations(ctx.root)
			} catch (error) {
				errors.push(error)
			}
			try {
				await rootOptions.beforeClose?.()
			} catch (error) {
				errors.push(error)
			}
			if (errors.length === 1) throw errors[0]
			if (errors.length > 0)
				throw new AggregateError(errors, 'Service test resource cleanup failed')
		})
		disposal = (async () => {
			const errors: unknown[] = []
			try {
				await scopeDisposal
			} catch (error) {
				errors.push(error)
			}
			try {
				const current = coordinator.catalogSnapshot()
				if (current.entries.length > 0) {
					const report = await coordinator.update({
						catalog: createPluginCatalogSnapshot(current.revision + 1, []),
						reason: 'service_test_dispose',
						mode: 'live',
					})
					if (report.core.status === 'committed') {
						const summary = projectPluginTestCommitSummary(report.core.summary, pluginService)
						for (const issue of summary.lifecycleReport.issues) {
							errors.push(
								new Error(
									`[pluxel/test] ${issue.kind}/${issue.phase} during Service host disposal for ${issue.plugin.definition.exportName}`,
								),
							)
						}
					}
				}
			} catch (error) {
				errors.push(error)
			}
			try {
				await application.close()
			} catch (error) {
				errors.push(error)
			}
			if (errors.length > 0) {
				throw new AggregateError(errors, '[pluxel/test] Service test host disposal failed')
			}
		})()
		return disposal
	}

	const host: ServiceTestHost = Object.freeze({
		config: scope.config,
		http: scope.http,
		commands: scope.commands,
		start,
		stop,
		restart,
		replaceDefinition,
		commit,
		commitExpectFail,
		require: requirePlugin,
		isRunning,
		close,
		[Symbol.asyncDispose]: close,
	})
	const internalHost: ServiceInternalTestHost = Object.freeze({
		...host,
		ctx,
		root: ctx,
		pluginService,
		configService,
		coordinator,
		stateStore,
		resolveCommittedTarget: (target: PluginTestTarget): PluginNodeAddress => {
			scope.assertQuery('resolveCommittedTarget()')
			return resolveCommittedTarget(target, { allowAbsent: true })
		},
	})
	return Object.freeze({ host, internalHost })
}

function buildCatalog(
	plan: ServiceDraftPlan,
	coordinator: PluginHostCoordinator<CommitSummary>,
): Readonly<{
	entries: ReadonlyMap<string, PluginCatalogEntryInput>
	snapshot?: ReturnType<typeof createPluginCatalogSnapshot>
}> {
	const current = coordinator.catalogSnapshot()
	const entries = new Map<string, PluginCatalogEntryInput>(
		current.entries.map((entry) => [entry.indexKey, { candidate: entry.candidate }]),
	)
	let changed = false
	for (const [key, command] of plan.catalogAdds) {
		const existing = entries.get(key)
		if (existing && existing.candidate.implementation !== command.plugin) {
			throw staleTarget(command.plugin)
		}
		if (!existing) {
			entries.set(key, Object.freeze({ candidate: command.candidate }))
			changed = true
		}
	}
	for (const [key, command] of plan.catalogRemoves) {
		const existing = entries.get(key)
		if (!existing) throw invalidTarget('catalog.remove', command.plugin, 'is not available')
		if (existing.candidate.implementation !== command.plugin) throw staleTarget(command.plugin)
		entries.delete(key)
		changed = true
	}
	for (const [key, replacement] of plan.replacements) {
		const existing = entries.get(key)
		if (!existing) throw invalidTarget('replaceDefinition', replacement.current, 'is not available')
		if (existing.candidate.implementation !== replacement.current) {
			throw staleTarget(replacement.current)
		}
		if (existing.candidate.implementation !== replacement.next) {
			entries.set(key, Object.freeze({ candidate: replacement.candidate }))
			changed = true
		}
	}
	return Object.freeze({
		entries,
		...(changed
			? { snapshot: createPluginCatalogSnapshot(current.revision + 1, entries.values()) }
			: {}),
	})
}

function validatePlan(
	plan: ServiceDraftPlan,
	entries: ReadonlyMap<string, PluginCatalogEntryInput>,
	registry: PluginService,
	state: HostPolicyStore,
): void {
	const assertAvailable = (
		operation: string,
		command: TargetCommand,
		allowPlannedFork = false,
	): void => {
		const entry = entries.get(pluginDefinitionIndexKey(command.address.definition))
		if (!entry) throw invalidTarget(operation, command.target, 'is not available')
		if (entry.candidate.implementation !== command.implementation) throw staleTarget(command.target)
		if (
			command.address.variant === 'fork' &&
			!forkExists(state, command.address) &&
			!(allowPlannedFork && plan.forkEnsures.has(pluginNodeIndexKey(command.address)))
		) {
			throw invalidTarget(operation, command.target, 'fork identity is not present')
		}
	}
	for (const command of plan.starts.values()) assertAvailable('start', command, true)
	for (const command of plan.stops.values()) assertAvailable('stop', command)
	for (const command of plan.restarts.values()) {
		assertAvailable('restart', command)
		if (!registry.isRunning(command.address)) {
			throw invalidTarget('restart', command.target, 'is not running')
		}
	}
	for (const command of plan.forkEnsures.values()) {
		assertAvailable('forks.ensure', command, true)
		const entry = entries.get(pluginDefinitionIndexKey(command.address.definition))!
		if (!entry.candidate.declaration.forkable) {
			throw invalidTarget('forks.ensure', command.target, 'Plugin definition is not forkable')
		}
	}
	for (const seed of plan.seeds.values()) {
		assertAvailable('config.seed', targetCommand(seed.target), true)
	}
	for (const command of plan.defaults.values()) {
		if (command.kind === 'set') {
			assertAvailable('dependencies.setDefault', targetCommand(command.provider))
		}
	}
	for (const command of plan.overrides.values()) {
		assertAvailable('dependencies override', targetCommand(command.consumer), true)
		if (command.kind === 'set') {
			assertAvailable('dependencies.setOverride', targetCommand(command.provider), true)
		}
	}
}

async function prepareSeeds(
	plan: ServiceDraftPlan,
	entries: ReadonlyMap<string, PluginCatalogEntryInput>,
	configService: HostConfigStore,
	enteredLifecycle: ReadonlySet<string>,
	configuredTargets: ReadonlySet<string>,
): Promise<readonly PreparedSeed[]> {
	const prepared: PreparedSeed[] = []
	for (const [key, seed] of plan.seeds) {
		const resolved = resolvePluginTestTarget(seed.target)
		if (
			enteredLifecycle.has(key) ||
			configuredTargets.has(key) ||
			configService.getConfigRevision(resolved.address) !== 0 ||
			Object.keys(configService.getRawConfig(resolved.address)).length > 0
		) {
			throw new Error(
				'[pluxel/test] initialConfig/config.seed is only available before a Plugin node first enters lifecycle; use host.config.patch() later',
			)
		}
		const candidate = entries.get(pluginDefinitionIndexKey(resolved.address.definition))?.candidate
		const authority = candidate?.declaration.config
		if (!authority) {
			throw new Error('[pluxel/test] initialConfig/config.seed requires a Plugin config schema')
		}
		let normalized: Readonly<Record<string, unknown>> | undefined
		let preparedInput: PreparedSeed['candidate'] | undefined
		for (const value of seed.values) {
			preparedInput = await configService.prepareConfigEdit(resolved.address, authority, {
				managed: value,
			})
			const validation = await configService.validateEffective(
				resolved.address,
				authority,
				preparedInput.effective,
			)
			if (validation.ok === false) {
				throw Object.assign(new Error('[pluxel/test] initial Plugin config validation failed'), {
					code: 'validation_failed',
					errors: validation.errors,
				})
			}
			if (normalized && !configValuesEqual(normalized, validation.output)) {
				throw conflictError('initialConfig/config.seed', seed.target, 'different normalized values')
			}
			normalized = validation.output
		}
		prepared.push(
			Object.freeze({
				key,
				address: resolved.address,
				authority,
				value: normalized!,
				candidate: preparedInput!,
			}),
		)
	}
	return Object.freeze(prepared)
}

function statePatchOperations(plan: ServiceDraftPlan): HostGraphPolicyPatchOperation[] {
	const operations: HostGraphPolicyPatchOperation[] = []
	for (const command of plan.forkEnsures.values()) {
		if (command.address.variant !== 'fork') continue
		operations.push({
			type: 'ensure-fork',
			node: command.address,
		})
	}
	for (const command of plan.defaults.values()) {
		operations.push({
			type: 'set-provider-default',
			token: command.token.definitionAddress(),
			provider: command.kind === 'set' ? resolvePluginTestTarget(command.provider).address : null,
		})
	}
	for (const command of plan.overrides.values()) {
		operations.push({
			type: 'set-dependency-override',
			consumer: resolvePluginTestTarget(command.consumer).address,
			token: command.token.definitionAddress(),
			provider: command.kind === 'set' ? resolvePluginTestTarget(command.provider).address : null,
		})
	}
	return operations
}

function assertForkRemoveExclusive(plan: ServiceDraftPlan): void {
	if (plan.forkRemoves.size === 0) return
	const otherCount =
		plan.starts.size +
		plan.stops.size +
		plan.restarts.size +
		plan.catalogAdds.size +
		plan.catalogRemoves.size +
		plan.forkEnsures.size +
		plan.replacements.size +
		plan.seeds.size +
		plan.defaults.size +
		plan.overrides.size
	if (plan.forkRemoves.size !== 1 || otherCount !== 0) {
		throw new TypeError(
			'[pluxel/test] change.forks.remove() must be the only command in its commit callback',
		)
	}
}

async function rollbackSeeds(
	seeds: readonly PreparedSeed[],
	configService: HostConfigStore,
	configuredTargets: Set<string>,
): Promise<void> {
	for (const seed of seeds) {
		configService.confirmConfigRemoval(seed.address)
		configuredTargets.delete(seed.key)
	}
	await configService.flush()
}

function isPreCommitRejection(error: unknown): boolean {
	return (
		error instanceof PluginGraphRejectedError ||
		error instanceof HostPolicyMutationRejectedError ||
		error instanceof PluginStartUnavailableError ||
		error instanceof PluginRestartUnavailableError
	)
}

function forkExists(
	store: HostPolicyStore,
	address: Extract<PluginNodeAddress, { variant: 'fork' }>,
): boolean {
	const key = pluginDefinitionIndexKey(address.definition)
	return store
		.snapshot()
		.forks.some(
			(entry) =>
				entry.variant === 'fork' &&
				pluginDefinitionIndexKey(entry.definition) === key &&
				entry.forkId === address.forkId,
		)
}

function targetCommand(target: PluginTestTarget): TargetCommand {
	const resolved = resolvePluginTestTarget(target)
	return Object.freeze({
		target,
		address: resolved.address,
		implementation: resolved.implementation,
	})
}

function assertNoTargetLifecycleConflict(
	plan: ServiceDraftPlan,
	key: string,
	operation: 'start' | 'stop' | 'restart',
): void {
	for (const [name, values] of [
		['start', plan.starts],
		['stop', plan.stops],
		['restart', plan.restarts],
	] as const) {
		if (name !== operation && values.has(key)) {
			throw new Error(`[pluxel/test] Conflicting ${operation}/${name} commands for one target`)
		}
	}
}

function assertNoReplacementConflict(
	plan: ServiceDraftPlan,
	definition: PluginDefinitionAddress,
	operation: string,
): void {
	if (plan.replacements.has(pluginDefinitionIndexKey(definition))) {
		throw new Error(`[pluxel/test] Conflicting ${operation}/replaceDefinition commands`)
	}
}

function assertDefinitionHasNoCommands(
	plan: ServiceDraftPlan,
	definition: PluginDefinitionAddress,
	operation: string,
): void {
	const definitionKey = pluginDefinitionIndexKey(definition)
	if (plan.catalogAdds.has(definitionKey) || plan.catalogRemoves.has(definitionKey)) {
		throw new Error(`[pluxel/test] Conflicting ${operation}/catalog command`)
	}
	for (const commands of [
		plan.starts,
		plan.stops,
		plan.restarts,
		plan.forkEnsures,
		plan.forkRemoves,
		plan.seeds,
	]) {
		for (const value of commands.values()) {
			const target = value.target
			if (
				pluginDefinitionIndexKey(resolvePluginTestTarget(target).address.definition) ===
				definitionKey
			) {
				throw new Error(`[pluxel/test] Conflicting ${operation}/target command`)
			}
		}
	}
}

function assertNonEmpty<T>(values: readonly T[], operation: string): void {
	if (values.length === 0) {
		throw new TypeError(`[pluxel/test] ${operation} requires a non-empty array`)
	}
}

function assertNonEmptyUniqueTargets(
	targets: readonly PluginTestTarget[],
	operation: string,
): void {
	assertNonEmpty(targets, operation)
	const keys = new Set<string>()
	for (const target of targets) {
		const key = pluginNodeIndexKey(resolvePluginTestTarget(target).address)
		if (keys.has(key)) {
			throw new TypeError(`[pluxel/test] ${operation} contains a duplicate target`)
		}
		keys.add(key)
	}
}

function snapshotStartOptions(
	options: ServicePluginStartOptions | undefined,
): ServicePluginStartOptions | undefined {
	if (!options) return undefined
	return Object.freeze({
		...(options.catalog ? { catalog: Object.freeze([...options.catalog]) } : {}),
		...(options.initialConfig === undefined
			? {}
			: { initialConfig: snapshotRawConfig(options.initialConfig) }),
	})
}

function snapshotRawConfig(value: PluginTestRawConfig): PluginTestRawConfig {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('[pluxel/test] Config record must be a plain object')
	}
	return clonePortable(value, new Set(), '$') as PluginTestRawConfig
}

function clonePortable(value: unknown, ancestors: Set<object>, path: string): unknown {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
	if (typeof value === 'number' && Number.isFinite(value)) return value
	if (!value || typeof value !== 'object') {
		throw new TypeError(`[pluxel/test] Config value at ${path} is not portable data`)
	}
	if (ancestors.has(value)) {
		throw new TypeError(`[pluxel/test] Config value at ${path} has a cycle`)
	}
	ancestors.add(value)
	try {
		if (Array.isArray(value)) {
			return Object.freeze(
				value.map((item, index) => clonePortable(item, ancestors, `${path}[${index}]`)),
			)
		}
		const prototype = Object.getPrototypeOf(value)
		if (prototype !== Object.prototype && prototype !== null) {
			throw new TypeError(`[pluxel/test] Config value at ${path} must be a plain object`)
		}
		const out: Record<string, unknown> = {}
		for (const key of Object.keys(value)) {
			out[key] = clonePortable((value as Record<string, unknown>)[key], ancestors, `${path}.${key}`)
		}
		return Object.freeze(out)
	} finally {
		ancestors.delete(value)
	}
}

function configValuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true
	if (Array.isArray(left) && Array.isArray(right)) {
		return (
			left.length === right.length &&
			left.every((value, index) => configValuesEqual(value, right[index]))
		)
	}
	if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
	const leftRecord = left as Record<string, unknown>
	const rightRecord = right as Record<string, unknown>
	const leftKeys = Object.keys(leftRecord).sort()
	const rightKeys = Object.keys(rightRecord).sort()
	return (
		leftKeys.length === rightKeys.length &&
		leftKeys.every(
			(key, index) =>
				key === rightKeys[index] && configValuesEqual(leftRecord[key], rightRecord[key]),
		)
	)
}

function sameTarget(left: PluginTestTarget, right: PluginTestTarget): boolean {
	const leftResolved = resolvePluginTestTarget(left)
	const rightResolved = resolvePluginTestTarget(right)
	return (
		leftResolved.implementation === rightResolved.implementation &&
		pluginNodeIndexKey(leftResolved.address) === pluginNodeIndexKey(rightResolved.address)
	)
}

function invalidTarget(operation: string, target: unknown, detail: string): Error {
	return new Error(`[pluxel/test] ${operation} target ${targetLabel(target)} ${detail}`)
}

function staleTarget(target: unknown): Error {
	return new Error(
		`[pluxel/test] Stale Plugin target ${targetLabel(target)}; pass the current replacement class or fork() target`,
	)
}

function conflictError(
	operation: string,
	target: unknown,
	detail = 'contradictory commands',
): Error {
	return new Error(`[pluxel/test] Conflicting ${operation} for ${targetLabel(target)}: ${detail}`)
}

function targetLabel(target: unknown): string {
	if (typeof target === 'function') return target.name || '<anonymous>'
	if (
		target &&
		typeof target === 'object' &&
		typeof (target as { nodeAddress?: unknown }).nodeAddress === 'function'
	) {
		try {
			const address = (target as { nodeAddress(): PluginNodeAddress }).nodeAddress()
			return `${address.definition.exportName}${address.variant === 'fork' ? `#${address.forkId}` : ''}`
		} catch {
			return '<target>'
		}
	}
	if (target && typeof target === 'object' && 'definition' in target && 'variant' in target) {
		const address = target as PluginNodeAddress
		return `${address.definition.exportName}${address.variant === 'fork' ? `#${address.forkId}` : ''}`
	}
	return '<target>'
}
