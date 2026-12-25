import { DeploymentFile } from './deployment-document'
import { installVaultInventory, type HostVaultInventory } from './vault-inventory'
import {
	privateVaultInputs,
	resolveApplicationBindings,
	validateInputBindingCandidates,
	type ReadInputFile,
} from './input-bindings'
import { captureEnv } from './input-refs'
import { readHostCatalogProvenance } from './catalog-provenance'
import { readHostPluginStatusOverview, type HostPluginStatusOverview } from './status'
import {
	ensureFork,
	removeFork,
	type HostForkEnsureOptions,
	type HostForkEnsureResult,
	type HostForkRemoveOptions,
	type HostForkRemoveResult,
} from './forks'
import {
	pluginConfigGet,
	pluginConfigValidate,
	pluginConfigPatch,
	pluginConfigApply,
	accessOwnPluginConfig,
	pluginConfigReset,
	readHostConfigState,
	previewPending,
	reloadSavedConfig,
	refreshUnlockedConfig,
	type HostDeployment,
	type HostPluginConfig,
	type HostPluginConfigResult,
} from './config'
import {
	formatPluginNodeReference,
	type HostRuntime,
	type PluginConstructor,
	type PluginNodeAddress,
	type PluginForkNodeTarget,
	type PluginDefinitionAddress,
	type PluginNodeTarget,
	type RootContext,
} from '@pluxel/core'
import { PluginLoweringError } from '@pluxel/core/toolchain'
import {
	installPluginConfigAccess,
	closeOwnerInvocations,
	createCoreContextHostWithFacilities,
	createCorePluginExecutionBinding,
	consumePluginDefinitionCandidate,
	prepareCoreContext,
	requireConfigService,
	requirePluginService,
	requireVaultHost,
	resolveNodeTarget,
} from '@pluxel/core/internal'
import { planHostServices, prepareHostServices, createHostServiceLifecycle } from './services'
import {
	attachPluginCatalogProvenance,
	createPluginCatalogSnapshot,
	pluginCatalogEntry,
	type PluginCatalogSnapshot,
} from './catalog'
import type { PluginApplyReport, HostOperationOptions } from './coordinator'
import {
	installHostPolicyStore,
	requireHostPolicyStore,
	installPluginHostCoordinator,
	requirePluginHostCoordinator,
} from './install'
import { HostPolicyStore } from './state-store'
import { resolveHostStoreStorage } from './document-storage'
import { HostConfigStore } from './config-store'
import { assertDataObject } from './config-records'
import { createHostPolicy, type HostPolicy } from './policy-management'
import type { PluginSource } from './sources'
import {
	HOST_DECLARATION_FIELDS,
	snapshotHostDeclarations,
	type HostDeclarations,
	type HostOptions,
	type ResolvedHostOptions,
	type SnapshotCoreFacilities,
} from './node-declarations'

export type { HostOptions } from './node-declarations'

/** Complete configuration returned by an application factory for one fresh Host. */
export type HostApplication<Startup = import('./node-application').HostStartupContext> =
	HostDeclarations &
		Readonly<{
			/** Discover implementations into the same catalog as the directly selected constructors. */
			sources?: readonly PluginSource[]
			prepare?: (input: { host: PluginHost; startup: Startup }) => void | Promise<void>
			/** Production startup decision after graph settlement. Omitted requires every intended node to be running. */
			acceptStartup?: (
				input: import('./application-start').HostApplicationStartup<Startup>,
			) => boolean | Promise<boolean>
			/** Publish the production entry point after startup is accepted. Register resources with host.ctx.effects. */
			launch?: (input: { host: PluginHost; startup: Startup }) => void | Promise<void>
		}>

export interface PluginHost extends AsyncDisposable {
	readonly vaultInventory?: HostVaultInventory
	readonly ctx: RootContext
	readonly deployment: HostDeployment
	readonly config: HostPluginConfig
	readonly policy: HostPolicy
	/** A snapshot of availability, running intent and lifecycle outcomes from one committed graph. */
	status(options?: Pick<HostOperationOptions, 'signal'>): Promise<HostPluginStatusOverview>
	readonly forks: {
		ensure<TTarget extends PluginForkNodeTarget = PluginForkNodeTarget>(
			fork: TTarget,
			options?: NoInfer<HostForkEnsureOptions<TTarget>>,
		): Promise<HostForkEnsureResult>
		remove(
			fork: PluginForkNodeTarget,
			options?: HostForkRemoveOptions,
		): Promise<HostForkRemoveResult>
	}
	/** Idempotently publishes the initial catalog and reconciles startup policy. */
	start(options?: Pick<HostOperationOptions, 'signal'>): Promise<PluginApplyReport>
	catalog(): PluginCatalogSnapshot
	/** Replaces the complete definition catalog, preserving running intent for retained addresses. */
	updateCatalog(
		plugins: readonly PluginConstructor[],
		options?: Readonly<{
			/** Publish prepared references synchronously before startup. The graph stays committed if publication throws. */
			onGraphCommitted?: () => undefined
			signal?: AbortSignal
		}>,
	): Promise<PluginApplyReport>
	startNode(
		target: PluginNodeTarget,
		options?: Pick<HostOperationOptions, 'signal'>,
	): Promise<PluginApplyReport>
	stopNode(
		target: PluginNodeTarget,
		options?: Pick<HostOperationOptions, 'signal'>,
	): Promise<PluginApplyReport>
	restartNode(
		target: PluginNodeTarget,
		options?: Pick<HostOperationOptions, 'signal'>,
	): Promise<PluginApplyReport>
	/** Stops admission, drains accepted graph operations, stops generations, and disposes the root. */
	close(): Promise<void>
}

/** Validate a fixed service composition and prepare it with the entry point's Core facilities. */
export async function createHostFromOptions(
	options: HostOptions,
	snapshotFacilities: SnapshotCoreFacilities,
	readFile?: ReadInputFile,
	runtime?: HostRuntime,
): Promise<PluginHost> {
	assertDataObject(options, 'createHost options', [...HOST_DECLARATION_FIELDS, 'env'])
	const declaration = snapshotHostDeclarations(options)
	const bound = await resolveApplicationBindings(
		{
			...declaration.options,
			...(runtime ? { runtime } : {}),
			coreConfig: snapshotFacilities(options.coreConfig),
		},
		declaration.bindings,
		captureEnv(options.env),
		readFile,
	)
	return createResolvedHost(bound)
}

/** @internal Prepare the already captured declaration and its selected catalog. */
export async function createResolvedHost(
	options: ResolvedHostOptions,
	applicationEntry?: string,
	hasPlatformDeadline?: () => boolean,
): Promise<PluginHost> {
	const { config, declaredNodes } = options
	const fixed = [...options.plugins]
	const initialCatalog = catalog(1, fixed)
	assertDeclaredForks(initialCatalog, declaredNodes)
	const services = planHostServices(options.services ?? [])
	const executionBinding = createCorePluginExecutionBinding(
		options.nodeStartTimeoutMs,
		hasPlatformDeadline,
	)
	let deployment: DeploymentFile | undefined
	let configStorageOptions: ConstructorParameters<typeof HostConfigStore>[2] | undefined
	const context = createCoreContextHostWithFacilities(
		{
			name: options.name,
			...(options.runtime ? { runtime: options.runtime } : {}),
			...(options.prebuild ? { prebuild: options.prebuild } : {}),
			...(options.rawPrebuild ? { rawPrebuild: options.rawPrebuild } : {}),
			executionBinding,
			services: services.flatMap((service) => service.provides),
			createLifecycleHooks: (root) => createHostServiceLifecycle(root, services),
			createConfigService(root) {
				if (!configStorageOptions)
					throw new Error('[host] document storage factories must not read Host config')
				return new HostConfigStore(root, config, configStorageOptions, deployment)
			},
		},
		options.coreConfig,
	)
	await validateInputBindingCandidates(fixed, options)
	const ctx = context.createRoot()
	try {
		configStorageOptions = resolveHostStoreStorage(options.document, ctx)
		deployment = configStorageOptions.storage
			? new DeploymentFile(configStorageOptions.storage)
			: undefined
		const state = new HostPolicyStore(
			ctx,
			options.policy,
			configStorageOptions,
			declaredNodes,
			deployment,
			options.definitionCategories,
		)
		installHostPolicyStore(ctx, state)
		await Promise.all([state.ready, requireConfigService(ctx).ready])
		executionBinding.bind(state.executionSnapshot())
		await prepareCoreContext(ctx)
		installPluginHostCoordinator(ctx, { state })
		const vaultInputs = privateVaultInputs(config)
		if (vaultInputs.length > 0) requireVaultHost(ctx).installBindings(vaultInputs)
		const vaultInventory =
			options.vaultInventory &&
			installVaultInventory(ctx, options.vaultInventory, configStorageOptions)
		installPluginConfigAccess(ctx, (scope, change, revision) =>
			accessOwnPluginConfig(ctx, scope, change, revision),
		)
		await prepareHostServices(ctx, services, fixed, applicationEntry)
		return await createPreparedHost(declaredNodes, initialCatalog, ctx, vaultInventory)
	} catch (error) {
		const failures: unknown[] = [error]
		try {
			await closeOwnerInvocations(ctx)
		} catch (cleanupError) {
			failures.push(cleanupError)
		}
		try {
			await ctx.effects.dispose()
		} catch (cleanupError) {
			failures.push(cleanupError)
		}
		if (failures.length > 1) {
			throw new AggregateError(failures, '[host] preparation and cleanup failed', { cause: error })
		}
		throw error
	}
}

async function createPreparedHost(
	declaredNodes: readonly PluginNodeAddress[],
	initialCatalog: PluginCatalogSnapshot,
	ctx: RootContext,
	vaultInventory?: HostVaultInventory,
): Promise<PluginHost> {
	const coordinator = requirePluginHostCoordinator(ctx)
	const store = requireConfigService(ctx) as HostConfigStore
	// File observers can run before start(). Share its validated catalog until publication.
	let startupCatalog: PluginCatalogSnapshot | undefined = initialCatalog
	const catalogSnapshot = () => {
		const current = coordinator.catalogSnapshot()
		return current.revision === 0 && startupCatalog ? startupCatalog : current
	}
	refreshUnlockedConfig(ctx, store)
	await reloadSavedConfig(ctx, catalogSnapshot, 'initial')
	await store.observe(() => reloadSavedConfig(ctx, catalogSnapshot))

	const policy = createHostPolicy(ctx, requireHostPolicyStore(ctx), catalogSnapshot)
	let start: Promise<PluginApplyReport> | undefined
	let started = false
	let closing: Promise<void> | undefined
	let revision = initialCatalog.revision
	let catalogTail = Promise.resolve()
	const assertOpen = (): void => {
		if (closing) throw new Error('[host] host is closed')
	}
	const assertStarted = (action: string): void => {
		assertOpen()
		if (!started) throw new Error(`[host] cannot ${action} before host.start() completes`)
	}
	const startHost = (
		options?: Pick<HostOperationOptions, 'signal'>,
	): Promise<PluginApplyReport> => {
		assertOpen()
		if (options?.signal?.aborted) return Promise.reject(options.signal.reason)
		if (!start) {
			const ready = Promise.withResolvers<PluginApplyReport>()
			start = ready.promise
			try {
				const accepted = attachPluginCatalogProvenance(startupCatalog!, ({ implementation }) =>
					readHostCatalogProvenance(ctx, implementation),
				)
				void coordinator.reconcileStartup(accepted).then((report) => {
					startupCatalog = undefined
					started = true
					return ready.resolve(report)
				}, ready.reject)
			} catch (error) {
				ready.reject(error)
			}
		}
		return untilAbort(start, options?.signal)
	}
	const updateCatalog: PluginHost['updateCatalog'] = async (plugins, options = {}) => {
		assertStarted('update the catalog')
		assertDataObject(options, 'updateCatalog options', ['onGraphCommitted', 'signal'])
		const { onGraphCommitted, signal } = options
		if (onGraphCommitted !== undefined && typeof onGraphCommitted !== 'function')
			throw new TypeError('[host] updateCatalog options.onGraphCommitted must be a function')
		signal?.throwIfAborted()
		const next = [...plugins]
		const operation = async () => {
			assertOpen()
			signal?.throwIfAborted()
			await store.prepareDefinitions(next)
			signal?.throwIfAborted()
			const nextCatalog = catalog(++revision, next, ctx)
			assertDeclaredForks(nextCatalog, declaredNodes)
			const report = await coordinator.update(
				{
					catalog: nextCatalog,
					reason: 'catalog-update',
					onGraphCommitted: onGraphCommitted
						? () => {
								if (onGraphCommitted() !== undefined)
									throw new TypeError('[host] updateCatalog onGraphCommitted must return undefined')
							}
						: undefined,
				},
				signal ? { signal } : undefined,
			)
			return report
		}
		const task = catalogTail.then(operation)
		catalogTail = task.then(
			(): void => undefined,
			(): void => undefined,
		)
		return task
	}

	const close = (): Promise<void> => {
		return (closing ??= (async () => {
			const rootDrain = closeOwnerInvocations(ctx)
			const failures: unknown[] = []
			try {
				store.stopObserving()
			} catch (error) {
				failures.push(error)
			}
			try {
				await start
			} catch {
				/* Startup is reported to its original caller. */
			}
			startupCatalog = undefined
			try {
				await catalogTail
			} catch (error) {
				failures.push(error)
			}
			try {
				await rootDrain
			} catch (error) {
				failures.push(error)
			}
			let providerDefaults: readonly PluginDefinitionAddress[] = []
			try {
				// Pin the final applied policy after queued updates, then close admission immediately.
				const [defaults] = await Promise.all([
					coordinator.readCommitted(({ applied }) =>
						[...applied.providerDefaults.values()].map(({ token }) => token),
					),
					coordinator.dispose(),
				])
				providerDefaults = defaults
			} catch (error) {
				failures.push(error)
			}
			try {
				const registry = requirePluginService(ctx)
				const nodes = registry.readCommittedDependencyAdjacency().nodes
				if (nodes.length > 0) {
					const update = registry.beginUpdate({ reason: 'host-close' })
					for (const token of providerDefaults) update.setProviderDefault(token, null)
					for (const node of nodes) update.dematerializeNode(node, { cascadeDependents: false })
					const result = await update.commit()
					if (result.ok === false) failures.push(result.err)
					for (const issue of registry.lastCommit?.lifecycleReport.issues ?? [])
						failures.push(issue.error ?? new Error(issue.message))
				}
			} catch (error) {
				failures.push(error)
			}
			try {
				await ctx.effects.dispose()
			} catch (error) {
				failures.push(error)
			}
			if (failures.length > 0) throw new AggregateError(failures, '[host] shutdown failed')
		})())
	}

	return Object.freeze({
		vaultInventory,
		ctx,
		start: startHost,
		async status(readOptions?: Pick<HostOperationOptions, 'signal'>) {
			assertOpen()
			readOptions?.signal?.throwIfAborted()
			return readHostPluginStatusOverview(ctx, undefined, readOptions, catalogSnapshot)
		},
		forks: Object.freeze({
			async ensure<TTarget extends PluginForkNodeTarget = PluginForkNodeTarget>(
				fork: TTarget,
				forkOptions?: NoInfer<HostForkEnsureOptions<TTarget>>,
			) {
				assertStarted('ensure a plugin fork')
				forkOptions?.signal?.throwIfAborted()
				return ensureFork(ctx, fork, forkOptions)
			},
			async remove(fork: PluginForkNodeTarget, mutation?: HostForkRemoveOptions) {
				assertStarted('remove a plugin fork')
				mutation?.signal?.throwIfAborted()
				return removeFork(ctx, fork, mutation)
			},
		}),
		policy: Object.freeze({
			async get(readOptions) {
				assertOpen()
				readOptions?.signal?.throwIfAborted()
				return policy.get(readOptions)
			},
			async validate(values, readOptions) {
				assertOpen()
				readOptions?.signal?.throwIfAborted()
				return policy.validate(values, readOptions)
			},
			async patch(values, mutation) {
				assertStarted('patch host policy')
				mutation?.signal?.throwIfAborted()
				return policy.patch(values, mutation)
			},
			async reset(keys, mutation) {
				assertStarted('reset host policy')
				mutation?.signal?.throwIfAborted()
				return policy.reset(keys, mutation)
			},
			async setAutoStart(input, mutation) {
				assertStarted('update autoStart policy')
				mutation?.signal?.throwIfAborted()
				return policy.setAutoStart(input, mutation)
			},
			async setProviderDefault(input, mutation) {
				assertStarted('update providerDefault policy')
				mutation?.signal?.throwIfAborted()
				return policy.setProviderDefault(input, mutation)
			},
			async setDependencyOverride(input, mutation) {
				assertStarted('update dependencyOverride policy')
				mutation?.signal?.throwIfAborted()
				return policy.setDependencyOverride(input, mutation)
			},
		} satisfies HostPolicy),
		deployment: Object.freeze({
			status(owner) {
				assertOpen()
				return readHostConfigState(ctx, owner)
			},
			async previewPending(readOptions) {
				assertOpen()
				readOptions?.signal?.throwIfAborted()
				return previewPending(ctx, readOptions)
			},
			async reload(reloadOptions) {
				assertStarted('reload deployment')
				reloadOptions?.signal?.throwIfAborted()
				return reloadSavedConfig(ctx, () => coordinator.catalogSnapshot(), 'adopt', reloadOptions)
			},
		} satisfies HostDeployment),
		config: Object.freeze({
			async apply(owner, desiredRevision, applyOptions) {
				assertStarted('apply plugin config')
				applyOptions?.signal?.throwIfAborted()
				return (await pluginConfigApply(
					ctx,
					resolveNodeTarget(owner).address,
					desiredRevision,
					applyOptions,
				)) as HostPluginConfigResult<PluginApplyReport, any>
			},
			async get(owner, readOptions) {
				assertOpen()
				readOptions?.signal?.throwIfAborted()
				return (await pluginConfigGet(
					ctx,
					resolveNodeTarget(owner).address,
					readOptions,
					undefined,
					false,
					catalogSnapshot,
				)) as HostPluginConfigResult<PluginApplyReport, any>
			},
			async validate(owner, patch, readOptions) {
				assertOpen()
				readOptions?.signal?.throwIfAborted()
				return (await pluginConfigValidate(
					ctx,
					resolveNodeTarget(owner).address,
					patch,
					readOptions,
					undefined,
					catalogSnapshot,
				)) as HostPluginConfigResult<PluginApplyReport, any>
			},
			async patch(owner, patch, mutation) {
				assertStarted('patch plugin config')
				mutation?.signal?.throwIfAborted()
				return (await pluginConfigPatch(
					ctx,
					resolveNodeTarget(owner).address,
					patch,
					mutation,
				)) as HostPluginConfigResult<PluginApplyReport, any>
			},
			async reset(owner, keys, mutation) {
				assertStarted('reset plugin config')
				mutation?.signal?.throwIfAborted()
				return (await pluginConfigReset(
					ctx,
					resolveNodeTarget(owner).address,
					keys,
					mutation,
				)) as HostPluginConfigResult<PluginApplyReport, any>
			},
		} satisfies HostPluginConfig),
		catalog() {
			assertOpen()
			return coordinator.catalogSnapshot()
		},
		updateCatalog,
		async startNode(target: PluginNodeTarget, opOptions?: Pick<HostOperationOptions, 'signal'>) {
			assertStarted('start a plugin node')
			opOptions?.signal?.throwIfAborted()
			return coordinator.startNode(resolveNodeTarget(target).address, 'plugin-start', opOptions)
		},
		async stopNode(target: PluginNodeTarget, opOptions?: Pick<HostOperationOptions, 'signal'>) {
			assertStarted('stop a plugin node')
			opOptions?.signal?.throwIfAborted()
			return coordinator.stopNode(resolveNodeTarget(target).address, 'plugin-stop', opOptions)
		},
		async restartNode(target: PluginNodeTarget, opOptions?: Pick<HostOperationOptions, 'signal'>) {
			assertStarted('restart a plugin node')
			opOptions?.signal?.throwIfAborted()
			return coordinator.restartNode(resolveNodeTarget(target).address, 'plugin-restart', opOptions)
		},
		close,
		[Symbol.asyncDispose]: close,
	})
}

function untilAbort<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return task
	if (signal.aborted) return Promise.reject(signal.reason)
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason)
		signal.addEventListener('abort', abort, { once: true })
		task.then(
			(value): undefined => {
				signal.removeEventListener('abort', abort)
				resolve(value)
				return undefined
			},
			(error): undefined => {
				signal.removeEventListener('abort', abort)
				reject(error)
				return undefined
			},
		)
	})
}

function assertDeclaredForks(
	snapshot: PluginCatalogSnapshot,
	nodes: readonly PluginNodeAddress[],
): void {
	for (const node of nodes) {
		if (node.variant !== 'fork') continue
		const entry = pluginCatalogEntry(snapshot, node.definition)
		if (entry && !entry.candidate.declaration.forkable)
			throw new TypeError(`[host] ${formatPluginNodeReference(node)} requires a forkable Plugin`)
	}
}

function catalog(
	revision: number,
	plugins: readonly PluginConstructor[],
	ctx?: RootContext,
): PluginCatalogSnapshot {
	return createPluginCatalogSnapshot(
		revision,
		plugins.map((plugin, index) => {
			if (typeof plugin !== 'function')
				throw new PluginLoweringError(
					'plugin_declaration_invalid',
					`[host] plugins[${index}] must be a Plugin constructor; supply implementations through plugins or application sources`,
				)
			return {
				candidate: consumePluginDefinitionCandidate(plugin),
				provenance: ctx ? readHostCatalogProvenance(ctx, plugin) : undefined,
			}
		}),
	)
}
