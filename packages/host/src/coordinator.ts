import {
	formatPluginNodeReference,
	pluginNodeIndexKey,
	type CommitSummary,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	CorePluginGraphVerificationError,
	type ConcretePluginDefinitionCandidate,
} from '@pluxel/core/internal'
import {
	HostGraphPolicyRevisionConflictError,
	type HostGraphPolicySnapshot,
	type HostGraphPolicyVersion,
	type HostPolicyInput,
	type HostPolicyField,
} from './policy'
import {
	emptyPluginCatalogSnapshot,
	extendPluginDefinitionRoleHistory,
	type PluginDefinitionRoleHistory,
	type PluginCatalogSnapshot,
} from './catalog'
import { availablePluginCatalogEntry, indexHostGraphPolicy } from './state-helpers'
import { type HostGraphPolicyPatch } from './state'
import { HostPolicyRevisionConflictError } from './state-store'
import { changedPolicyFields } from './policy-equality'
import type { HostPersistenceResult } from './persistence'
import { DeploymentEditError } from './document-storage'
import { validateHostPolicyChange } from './mutation'
import {
	catalogTransitionRejections,
	emptyAppliedPluginGraphSnapshot,
	reconcilePluginGraph,
	selectPluginGraph,
	type AppliedPluginGraphSnapshot,
	type CorePluginOperation,
	type PluginSessionIntent,
	type PluginReconciliationIssue,
	type HostPluginDesiredControl,
	type HostPluginSessionEntry,
} from './reconcile'

/** Cancellation is checked when queued work begins; admitted transactions complete normally. */
export type HostOperationOptions = Readonly<{
	signal?: AbortSignal
	expectedManagedRevision?: string
}>

export interface CorePluginPreparedUpdate<TSummary = unknown> {
	commit(options: { onGraphCommitted: () => void }): Promise<TSummary>
	rollback(): void
}

export interface CorePluginUpdateDraft<TSummary = unknown> {
	materializeNode(address: PluginNodeAddress, candidate: ConcretePluginDefinitionCandidate): void
	dematerializeNode(address: PluginNodeAddress): void
	restartNode(address: PluginNodeAddress): void
	replaceDefinition(
		address: PluginDefinitionAddress,
		candidate: ConcretePluginDefinitionCandidate,
	): void
	setProviderDefault(token: PluginDefinitionAddress, provider: PluginNodeAddress | null): void
	setDependencyOverride(
		consumer: PluginNodeAddress,
		token: PluginDefinitionAddress,
		provider: PluginNodeAddress | null,
	): void
	prepare(): Promise<CorePluginPreparedUpdate<TSummary>> | CorePluginPreparedUpdate<TSummary>
	rollback(): void
}

export interface CorePluginGraphDriver<TSummary = unknown> {
	beginUpdate(options: { reason: string }): CorePluginUpdateDraft<TSummary>
	readCommittedDependencyAdjacency(): CorePluginDependencyAdjacency
	isRunning(address: PluginNodeAddress): boolean
}

export type CorePluginDependencyAdjacencyEdge = Readonly<{
	consumer: PluginNodeAddress
	provider: PluginNodeAddress
}>

export type CorePluginDependencyAdjacency = Readonly<{
	nodes: readonly PluginNodeAddress[]
	required: readonly CorePluginDependencyAdjacencyEdge[]
	optional: readonly CorePluginDependencyAdjacencyEdge[]
}>

export interface HostPolicyCoordinatorStore {
	readonly ready: Promise<void>
	readonly declaredNodes?: ReadonlyMap<string, PluginNodeAddress>
	readonly definitionCategories?: ReadonlyMap<string, string>
	versionedSnapshot(): HostGraphPolicyVersion
	managedSnapshot(): HostPolicyInput
	effectiveSnapshot(saved: HostPolicyInput): HostGraphPolicySnapshot
	prepareAction(
		catalog: PluginCatalogSnapshot,
		patch: HostGraphPolicyPatch | undefined,
	): HostPolicyInput
	assertManagedRevision(expected: string | undefined): void
	persistence(changed: boolean): HostPersistenceResult
	commitVersioned(expectedRevision: number, next: HostPolicyInput): Promise<HostGraphPolicyVersion>
	stageExternalPolicy?(
		expectedRevision: number,
		next: HostPolicyInput,
	): () => HostGraphPolicyVersion
}

export type PluginApplyReport<TSummary = CommitSummary> = Readonly<{
	catalogRevision: number
	policyRevision: number
	persistence: HostPersistenceResult
	writtenFields: readonly HostPolicyField[]
	reconciliation: readonly PluginReconciliationIssue[]
	core: Readonly<{ status: 'unchanged' }> | Readonly<{ status: 'committed'; summary: TSummary }>
}>

export class PluginGraphRejectedError extends Error {
	override readonly name = 'PluginGraphRejectedError'
	public readonly code = 'graph_rejected' as const

	constructor(
		public readonly issues: readonly PluginReconciliationIssue[],
		cause?: unknown,
	) {
		super('[host:reconciliation] update would invalidate committed Plugin graph policy', {
			cause,
		})
	}
}

export class HostPolicyPersistenceError extends Error {
	override readonly name = 'HostPolicyPersistenceError'
	public readonly code = 'persistence_failed' as const
	public readonly state = 'unknown' as const

	constructor(cause: unknown) {
		super('[host:reconciliation] failed to persist desired runtime state', { cause })
	}
}

export class PluginRestartUnavailableError extends Error {
	override readonly name = 'PluginRestartUnavailableError'
	public readonly code = 'restart_unavailable' as const
	public readonly state = 'unchanged' as const

	constructor(public readonly address: PluginNodeAddress) {
		super(
			`[host:reconciliation] cannot restart an unmaterialized Plugin node: ${formatPluginNodeReference(address)}`,
		)
	}
}

export class PluginStartUnavailableError extends Error {
	override readonly name = 'PluginStartUnavailableError'
	public readonly code = 'start_unavailable' as const
	public readonly state = 'unchanged' as const

	constructor(public readonly address: PluginNodeAddress) {
		super(
			`[host:reconciliation] cannot start an unavailable Plugin node: ${formatPluginNodeReference(address)}`,
		)
	}
}

export type HostPluginGraphUpdate = Readonly<{
	/** Activates prevalidated route resources synchronously after catalog acceptance, before new-generation startup. */
	onGraphCommitted?: () => void
	reason?: string
	catalog?: PluginCatalogSnapshot
	graphPolicyPatch?: HostGraphPolicyPatch
	/** Complete sparse managed candidate, prepared within the coordinator queue. */
	policyInput?: HostPolicyInput
	/** The input was read from the external document and will publish at the graph commit point. */
	assertExternalDocumentCurrent?: () => Promise<void>
	expectedManagedRevision?: string
	/** Cold boot has no last-known-good catalog and therefore projects structural issues as blocked. */
	mode?: 'cold-boot' | 'live'
	sessionPatch?: readonly Readonly<{
		address: PluginNodeAddress
		intent: PluginSessionIntent
	}>[]
	lifecycleCommands?: readonly Readonly<{
		address: PluginNodeAddress
		desiredState: 'running' | 'stopped'
	}>[]
	retryStartNodes?: readonly PluginNodeAddress[]
	restartNodes?: readonly PluginNodeAddress[]
}>

export interface HostPluginGraphExclusiveSession<TSummary = unknown> {
	state(): HostPluginGraphCommittedState
	isRunning(address: PluginNodeAddress): boolean
	validateGraphPolicyPatch(patch: HostGraphPolicyPatch, expectedManagedRevision?: string): void
	report(): PluginApplyReport<TSummary>
	update(update: HostPluginGraphUpdate): Promise<PluginApplyReport<TSummary>>
}

/** Immutable Host facts. Reading them never walks the running Core graph. */
export type HostPluginGraphCommittedState = Readonly<{
	catalog: PluginCatalogSnapshot
	definitionRoles: PluginDefinitionRoleHistory
	declaredNodes?: ReadonlyMap<string, PluginNodeAddress>
	definitionCategories?: ReadonlyMap<string, string>
	graphPolicy: HostGraphPolicyVersion
	reconciliation: readonly PluginReconciliationIssue[]
	sessionIntents: ReadonlyMap<string, HostPluginSessionEntry>
	desiredControl: ReadonlyMap<string, HostPluginDesiredControl>
	applied: AppliedPluginGraphSnapshot
}>

/** Host facts are immutable. Core queries are valid only inside the synchronous read. */
export type HostPluginGraphCommittedView = HostPluginGraphCommittedState &
	Readonly<Pick<CorePluginGraphDriver, 'isRunning' | 'readCommittedDependencyAdjacency'>>

type QueuedRuntimePluginGraphUpdate = HostPluginGraphUpdate & Readonly<{ reason: string }>

function captureGraphUpdate(
	update: HostPluginGraphUpdate,
	reason: string,
): QueuedRuntimePluginGraphUpdate {
	return Object.freeze({
		...update,
		reason: update.reason ?? reason,
		...(update.sessionPatch ? { sessionPatch: Object.freeze([...update.sessionPatch]) } : {}),
		...(update.lifecycleCommands
			? { lifecycleCommands: Object.freeze([...update.lifecycleCommands]) }
			: {}),
		...(update.retryStartNodes
			? { retryStartNodes: Object.freeze([...update.retryStartNodes]) }
			: {}),
		...(update.restartNodes ? { restartNodes: Object.freeze([...update.restartNodes]) } : {}),
	})
}

/** @internal One lifecycle command shape, shared by direct and guarded Host operations. */
export function pluginLifecycleUpdate(
	action: 'start' | 'stop' | 'restart',
	address: PluginNodeAddress,
	reason: string,
): QueuedRuntimePluginGraphUpdate {
	return {
		reason,
		mode: 'live',
		...(action === 'restart'
			? { restartNodes: Object.freeze([address]) }
			: {
					lifecycleCommands: Object.freeze([
						{
							address,
							desiredState: action === 'start' ? ('running' as const) : ('stopped' as const),
						},
					]),
				}),
		...(action === 'start' ? { retryStartNodes: Object.freeze([address]) } : {}),
	}
}

/**
 * The single graph-affecting mutation queue for one host.
 *
 * Routes submit immutable catalog snapshots; control-plane code submits address-only state
 * patches. No route-specific fork/provider policy is accepted by this boundary.
 */
export class PluginHostCoordinator<TSummary = unknown> {
	private catalog: PluginCatalogSnapshot = emptyPluginCatalogSnapshot()
	private definitionRoles: PluginDefinitionRoleHistory = new Map()
	private applied: AppliedPluginGraphSnapshot = emptyAppliedPluginGraphSnapshot()
	private reconciliation: readonly PluginReconciliationIssue[] = Object.freeze([])
	private sessionIntents: ReadonlyMap<string, HostPluginSessionEntry> = new Map()
	private desiredControl: ReadonlyMap<string, HostPluginDesiredControl> = new Map()
	private tail: Promise<void> = Promise.resolve()
	private pendingMutations = 0
	private disposed = false

	constructor(
		private readonly policyStore: HostPolicyCoordinatorStore,
		private readonly core: CorePluginGraphDriver<TSummary>,
	) {}

	catalogSnapshot(): PluginCatalogSnapshot {
		return this.catalog
	}

	/**
	 * Atomically reconcile one host-owned desired-state change. This is the composition boundary
	 * used when a caller must publish a catalog revision, a graph policy patch, and explicit
	 * restarts as one prepared Core transaction.
	 */
	update(
		update: HostPluginGraphUpdate,
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		return this.enqueue(
			captureGraphUpdate(
				options?.expectedManagedRevision === undefined
					? update
					: { ...update, expectedManagedRevision: options.expectedManagedRevision },
				'runtime-graph-update',
			),
			options,
		)
	}

	reconcileStartup(
		catalog: PluginCatalogSnapshot,
		reason = 'startup',
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		return this.enqueue({ reason, catalog, mode: 'cold-boot' }, options)
	}

	updateCatalog(
		catalog: PluginCatalogSnapshot,
		reason = 'catalog-update',
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		return this.enqueue({ reason, catalog, mode: 'live' }, options)
	}

	updateGraphPolicy(
		graphPolicyPatch: HostGraphPolicyPatch,
		reason = 'runtime-state-update',
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		return this.enqueue(
			{
				reason,
				graphPolicyPatch,
				mode: 'live',
				expectedManagedRevision: options?.expectedManagedRevision,
			},
			options,
		)
	}

	reconcile(
		reason = 'reconcile',
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		return this.enqueue({ reason, mode: 'live' }, options)
	}

	restartNode(
		address: PluginNodeAddress,
		reason = 'plugin-restart',
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		return this.enqueue(pluginLifecycleUpdate('restart', address, reason), options)
	}

	startNode(
		address: PluginNodeAddress,
		reason = 'plugin-start',
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		return this.enqueue(pluginLifecycleUpdate('start', address, reason), options)
	}

	stopNode(
		address: PluginNodeAddress,
		reason = 'plugin-stop',
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		return this.enqueue(pluginLifecycleUpdate('stop', address, reason), options)
	}

	/**
	 * Runs one synchronous read after all previously queued graph transactions have settled.
	 * The callback participates in the same queue so a later mutation cannot interleave while
	 * process-local Core and Runtime facts are being projected.
	 */
	readCommitted<T>(
		read: (view: HostPluginGraphCommittedView) => T,
		options?: HostOperationOptions,
	): Promise<T> {
		if (this.disposed) {
			return Promise.reject(new Error('[host:reconciliation] coordinator is disposed'))
		}
		const signal = options?.signal
		const execute = this.tail.then(async () => {
			await this.policyStore.ready
			signal?.throwIfAborted()
			return this.withCommittedView(read)
		})
		this.tail = execute.then(
			(): void => undefined,
			(): void => undefined,
		)
		return execute
	}

	/** A borrowed generation must never wait behind a mutation which may be draining it. */
	canReadImmediately(): boolean {
		if (this.disposed) throw new Error('[host:reconciliation] coordinator is disposed')
		return this.pendingMutations === 0
	}

	readCommittedIfIdle<T>(read: (view: HostPluginGraphCommittedView) => T): T | undefined {
		if (!this.canReadImmediately()) return undefined
		return this.withCommittedView(read)
	}

	get isDisposed(): boolean {
		return this.disposed
	}

	private currentState(): HostPluginGraphCommittedState {
		return Object.freeze({
			catalog: this.catalog,
			definitionRoles: this.definitionRoles,
			declaredNodes: this.policyStore.declaredNodes,
			definitionCategories: this.policyStore.definitionCategories,
			graphPolicy: this.policyStore.versionedSnapshot(),
			reconciliation: this.reconciliation,
			sessionIntents: this.sessionIntents,
			desiredControl: this.desiredControl,
			applied: this.applied,
		})
	}

	private withCommittedView<T>(read: (view: HostPluginGraphCommittedView) => T): T {
		let driver: CorePluginGraphDriver | undefined = this.core
		const core = () => {
			if (!driver) throw new Error('[host:reconciliation] committed read has ended')
			return driver
		}
		try {
			const view: HostPluginGraphCommittedView = Object.freeze({
				...this.currentState(),
				isRunning: (address: PluginNodeAddress) => core().isRunning(address),
				readCommittedDependencyAdjacency: () => core().readCommittedDependencyAdjacency(),
			})
			return requireSynchronousRead(read(view))
		} finally {
			driver = undefined
		}
	}

	/** @internal Bounded multi-resource sequence on this host's graph mutation queue. */
	runExclusive<T>(
		reason: string,
		run: (session: HostPluginGraphExclusiveSession<TSummary>) => Promise<T>,
		options?: HostOperationOptions,
	): Promise<T> {
		if (this.disposed) {
			return Promise.reject(new Error('[host:reconciliation] coordinator is disposed'))
		}
		const signal = options?.signal
		return this.enqueueMutation(async () => {
			await this.policyStore.ready
			signal?.throwIfAborted()
			let active = true
			const assertActive = () => {
				if (!active) throw new Error('[host:reconciliation] exclusive session has ended')
			}
			const session: HostPluginGraphExclusiveSession<TSummary> = Object.freeze({
				state: () => {
					assertActive()
					return this.currentState()
				},
				isRunning: (address: PluginNodeAddress) => {
					assertActive()
					return this.core.isRunning(address)
				},
				validateGraphPolicyPatch: (
					patch: HostGraphPolicyPatch,
					expectedManagedRevision?: string,
				) => {
					assertActive()
					this.policyStore.assertManagedRevision(expectedManagedRevision)
					this.policyStore.prepareAction(this.catalog, patch)
				},
				report: () => {
					assertActive()
					return this.currentReport()
				},
				update: (update: HostPluginGraphUpdate) => {
					assertActive()
					return this.applyUpdate(captureGraphUpdate(update, reason))
				},
			})
			try {
				return await run(session)
			} finally {
				active = false
			}
		})
	}

	dispose(): Promise<void> {
		this.disposed = true
		return this.tail
	}

	private enqueue(
		update: QueuedRuntimePluginGraphUpdate,
		options?: HostOperationOptions,
	): Promise<PluginApplyReport<TSummary>> {
		if (this.disposed) {
			return Promise.reject(new Error('[host:reconciliation] coordinator is disposed'))
		}
		const signal = options?.signal
		return this.enqueueMutation(() => {
			signal?.throwIfAborted()
			return this.applyUpdate(update)
		})
	}

	private enqueueMutation<T>(run: () => Promise<T>): Promise<T> {
		this.pendingMutations++
		const operation = this.tail.then(run)
		const settled = () => {
			this.pendingMutations--
		}
		this.tail = operation.then(settled, settled)
		return operation
	}

	private currentReport(): PluginApplyReport<TSummary> {
		const state = this.policyStore.versionedSnapshot()
		return Object.freeze({
			catalogRevision: this.catalog.revision,
			policyRevision: state.revision,
			persistence: Object.freeze({ status: 'unchanged' as const }),
			writtenFields: Object.freeze([]),
			reconciliation: this.reconciliation,
			core: Object.freeze({ status: 'unchanged' as const }),
		})
	}

	private async applyUpdate(
		update: QueuedRuntimePluginGraphUpdate,
	): Promise<PluginApplyReport<TSummary>> {
		await this.policyStore.ready
		if (
			!update.catalog &&
			!update.graphPolicyPatch &&
			update.policyInput === undefined &&
			!update.sessionPatch &&
			!update.lifecycleCommands &&
			!update.retryStartNodes &&
			!update.assertExternalDocumentCurrent &&
			update.restartNodes !== undefined
		) {
			return this.applyRestartOnly(
				update.reason,
				update.restartNodes,
				update.expectedManagedRevision,
				update.onGraphCommitted,
			)
		}
		for (;;) {
			const committedCatalog = this.catalog
			const proposedCatalog = update.catalog ?? committedCatalog
			this.assertCatalogRevision(committedCatalog, proposedCatalog)
			// Prepare the complete role-history replacement before persistence, Core prepare, and PONR.
			// Failed proposals never poison the host-lifetime tombstones.
			const preparedDefinitionRoles = update.catalog
				? extendPluginDefinitionRoleHistory(
						this.definitionRoles,
						proposedCatalog.declarations.values(),
					)
				: this.definitionRoles
			const pinnedState = this.policyStore.versionedSnapshot()
			if (update.graphPolicyPatch && update.policyInput !== undefined)
				throw new TypeError('[host] Policy actions and managed replacement cannot be combined')
			this.policyStore.assertManagedRevision(update.expectedManagedRevision)
			const pinnedSavedState = this.policyStore.managedSnapshot()
			const nextSavedState =
				update.policyInput ??
				this.policyStore.prepareAction(proposedCatalog, update.graphPolicyPatch)
			const prospectiveState = this.policyStore.effectiveSnapshot(nextSavedState)
			if (update.policyInput !== undefined)
				validateHostPolicyChange(proposedCatalog, pinnedState.snapshot, prospectiveState)
			assertLifecycleCommandAdmission(proposedCatalog, prospectiveState, update.lifecycleCommands)
			const baseSession =
				update.mode === 'cold-boot'
					? new Map<string, HostPluginSessionEntry>()
					: this.sessionIntents
			const rebasedSession =
				update.mode === 'cold-boot'
					? baseSession
					: update.policyInput !== undefined ||
						  update.graphPolicyPatch?.operations.some(
								(operation) => operation.type === 'set-auto-start',
						  )
						? rebaseSessionForPolicyPatch(
								baseSession,
								this.applied.nodes,
								pinnedState.snapshot,
								prospectiveState,
							)
						: baseSession
			const commandedSession = applyCanonicalLifecycleCommands(
				applySessionPatch(rebasedSession, update.sessionPatch),
				proposedCatalog,
				prospectiveState,
				update.lifecycleCommands,
			)
			const prospectiveSession = cleanupRemovedSessionIntents(
				commandedSession,
				update.graphPolicyPatch,
				pinnedState.snapshot,
				prospectiveState,
			)
			const plan = reconcilePluginGraph({
				catalog: proposedCatalog,
				graphPolicy: prospectiveState,
				policyRevision: pinnedState.revision,
				sessionIntents: prospectiveSession,
				applied: this.applied,
			})
			if (update.mode !== 'cold-boot' && update.catalog) {
				const rejected = catalogTransitionRejections({
					previous: committedCatalog,
					next: proposedCatalog,
					plan,
				})
				if (rejected.length > 0) throw new PluginGraphRejectedError(rejected)
			}

			if (!this.revisionsMatch(committedCatalog, pinnedState)) continue
			const operations: CorePluginOperation[] = [...plan.coreOperations]
			for (const address of update.retryStartNodes ?? []) {
				const key = pluginNodeIndexKey(address)
				if (
					!plan.applied.nodes.has(key) ||
					this.core.isRunning(address) ||
					!this.applied.nodes.has(key)
				) {
					continue
				}
				operations.push({ type: 'restart-node', address })
			}
			for (const address of update.restartNodes ?? []) {
				if (!plan.applied.nodes.has(pluginNodeIndexKey(address)) || !this.core.isRunning(address)) {
					throw new PluginRestartUnavailableError(address)
				}
				operations.push({ type: 'restart-node', address })
			}
			const writtenFields = changedPolicyFields(pinnedSavedState, nextSavedState)
			const prepared = await this.prepareCore(update.reason, operations)
			if (!this.revisionsMatch(committedCatalog, pinnedState)) {
				prepared?.rollback()
				continue
			}

			let committedState = pinnedState
			let publishExternalPolicy: (() => HostGraphPolicyVersion) | undefined
			if (writtenFields.length > 0) {
				try {
					if (update.assertExternalDocumentCurrent) {
						if (!this.policyStore.stageExternalPolicy)
							throw new Error('[host] Host policy store does not support external policy adoption')
						publishExternalPolicy = this.policyStore.stageExternalPolicy(
							pinnedState.revision,
							nextSavedState,
						)
					} else {
						committedState = await this.policyStore.commitVersioned(
							pinnedState.revision,
							nextSavedState,
						)
					}
				} catch (error) {
					prepared?.rollback()
					if (error instanceof HostGraphPolicyRevisionConflictError) continue
					if (
						error instanceof HostPolicyRevisionConflictError ||
						error instanceof DeploymentEditError
					)
						throw error
					throw new HostPolicyPersistenceError(error)
				}
			}

			if (
				this.catalog !== committedCatalog ||
				this.policyStore.versionedSnapshot().revision !== committedState.revision
			) {
				prepared?.rollback()
				continue
			}
			if (update.assertExternalDocumentCurrent) {
				try {
					await update.assertExternalDocumentCurrent()
				} catch (error) {
					prepared?.rollback()
					throw error
				}
			}

			let core: PluginApplyReport<TSummary>['core']
			let graphPublished = false
			const publishGraph = (): void => {
				if (graphPublished) return
				graphPublished = true
				if (publishExternalPolicy) committedState = publishExternalPolicy()
				this.catalog = proposedCatalog
				this.definitionRoles = preparedDefinitionRoles
				this.sessionIntents = prospectiveSession
				this.desiredControl = plan.desiredControl
				this.applied = plan.applied
				this.reconciliation = plan.blocked
				update.onGraphCommitted?.()
			}
			if (prepared) {
				// Core invokes this callback synchronously immediately after graph confirmation and
				// after old-generation teardown and before new-generation startup. Readers cannot observe new Core graph
				// state with an old route catalog.
				const summary = await prepared.commit({ onGraphCommitted: publishGraph })
				publishGraph()
				core = Object.freeze({ status: 'committed' as const, summary })
			} else {
				publishGraph()
				core = Object.freeze({ status: 'unchanged' as const })
			}
			return Object.freeze({
				catalogRevision: proposedCatalog.revision,
				policyRevision: committedState.revision,
				persistence: this.policyStore.persistence(writtenFields.length > 0),
				writtenFields,
				reconciliation: plan.blocked,
				core,
			})
		}
	}

	private async applyRestartOnly(
		reason: string,
		restartNodes: readonly PluginNodeAddress[],
		expectedManagedRevision?: string,
		onGraphCommitted?: () => void,
	): Promise<PluginApplyReport<TSummary>> {
		for (;;) {
			const committedCatalog = this.catalog
			const pinnedState = this.policyStore.versionedSnapshot()
			this.policyStore.assertManagedRevision(expectedManagedRevision)
			const operations: CorePluginOperation[] = []
			const seen = new Set<string>()
			for (const address of restartNodes) {
				const key = pluginNodeIndexKey(address)
				if (seen.has(key)) continue
				seen.add(key)
				if (!this.applied.nodes.has(key) || !this.core.isRunning(address)) {
					throw new PluginRestartUnavailableError(address)
				}
				operations.push({ type: 'restart-node', address })
			}

			const prepared = await this.prepareCore(reason, operations)
			if (!this.revisionsMatch(committedCatalog, pinnedState)) {
				prepared?.rollback()
				continue
			}

			if (!prepared) {
				onGraphCommitted?.()
				return Object.freeze({
					catalogRevision: committedCatalog.revision,
					policyRevision: pinnedState.revision,
					persistence: Object.freeze({ status: 'unchanged' as const }),
					writtenFields: Object.freeze([]),
					reconciliation: this.reconciliation,
					core: Object.freeze({ status: 'unchanged' as const }),
				})
			}
			const summary = await prepared.commit({
				onGraphCommitted: onGraphCommitted ?? NOOP_GRAPH_COMMIT,
			})
			return Object.freeze({
				catalogRevision: committedCatalog.revision,
				policyRevision: pinnedState.revision,
				persistence: Object.freeze({ status: 'unchanged' as const }),
				writtenFields: Object.freeze([]),
				reconciliation: this.reconciliation,
				core: Object.freeze({ status: 'committed' as const, summary }),
			})
		}
	}

	private async prepareCore(
		reason: string,
		operations: readonly CorePluginOperation[],
	): Promise<CorePluginPreparedUpdate<TSummary> | undefined> {
		if (operations.length === 0) return undefined
		const draft = this.core.beginUpdate({ reason })
		try {
			for (const operation of operations) applyCoreOperation(draft, operation)
			return await draft.prepare()
		} catch (error) {
			draft.rollback()
			if (error instanceof CorePluginGraphVerificationError) {
				throw new PluginGraphRejectedError(Object.freeze([]), error)
			}
			throw error
		}
	}

	private revisionsMatch(catalog: PluginCatalogSnapshot, state: HostGraphPolicyVersion): boolean {
		return (
			this.catalog === catalog &&
			this.catalog.revision === catalog.revision &&
			this.policyStore.versionedSnapshot().revision === state.revision
		)
	}

	private assertCatalogRevision(current: PluginCatalogSnapshot, next: PluginCatalogSnapshot): void {
		if (next === current) return
		if (next.revision > current.revision) return
		throw new Error(
			`[host:reconciliation] catalog revision must advance beyond ${current.revision}`,
		)
	}
}

const NOOP_GRAPH_COMMIT = (): void => undefined

function assertLifecycleCommandAdmission(
	catalog: PluginCatalogSnapshot,
	state: HostGraphPolicySnapshot,
	commands:
		| readonly Readonly<{
				address: PluginNodeAddress
				desiredState: 'running' | 'stopped'
		  }>[]
		| undefined,
): void {
	if (!commands || commands.length === 0) return
	for (const command of commands) {
		if (command.desiredState === 'stopped') continue
		if (availablePluginCatalogEntry(catalog, state, command.address)) continue
		throw new PluginStartUnavailableError(command.address)
	}
}

function applySessionPatch(
	current: ReadonlyMap<string, HostPluginSessionEntry>,
	patch:
		| readonly Readonly<{ address: PluginNodeAddress; intent: PluginSessionIntent }>[]
		| undefined,
): ReadonlyMap<string, HostPluginSessionEntry> {
	if (!patch || patch.length === 0) return current
	const next = new Map(current)
	for (const operation of patch) {
		const key = pluginNodeIndexKey(operation.address)
		if (operation.intent === 'inherit') next.delete(key)
		else next.set(key, Object.freeze({ address: operation.address, intent: operation.intent }))
	}
	return next
}

function applyCanonicalLifecycleCommands(
	current: ReadonlyMap<string, HostPluginSessionEntry>,
	catalog: PluginCatalogSnapshot,
	state: HostGraphPolicySnapshot,
	commands:
		| readonly Readonly<{
				address: PluginNodeAddress
				desiredState: 'running' | 'stopped'
		  }>[]
		| undefined,
): ReadonlyMap<string, HostPluginSessionEntry> {
	if (!commands || commands.length === 0) return current
	const next = new Map(current)
	const targets = new Map<
		string,
		Readonly<{ address: PluginNodeAddress; desiredState: 'running' | 'stopped' }>
	>()
	for (const command of commands) {
		targets.set(pluginNodeIndexKey(command.address), command)
	}
	const stoppedTargets: Array<[string, PluginNodeAddress]> = []
	const startedTargets: Array<[string, PluginNodeAddress]> = []
	for (const [key, command] of targets) {
		if (command.desiredState === 'stopped') {
			next.set(key, Object.freeze({ address: command.address, intent: 'stop' as const }))
			stoppedTargets.push([key, command.address])
		} else {
			startedTargets.push([key, command.address])
		}
	}
	// Evaluate explicit starts against the post-stop base before inserting sibling starts
	// so starting [Provider, Consumer] preserves both explicit run intents independently of order.
	if (startedTargets.length > 0) {
		const base = new Map(next)
		for (const [key, address] of startedTargets) {
			const withoutKey = base.has(key)
				? new Map([...base].filter(([candidate]) => candidate !== key))
				: base
			const inherited = selectPluginGraph({
				declarations: catalog.declarations,
				graphPolicy: state,
				sessionIntents: withoutKey,
			})
			if (inherited.desiredControl.has(key)) next.delete(key)
			else next.set(key, Object.freeze({ address, intent: 'run' as const }))
		}
	}
	// Canonicalize explicit stops against the final batch intents so multi-stop batches
	// drop redundant stop intents independently of command order.
	for (const [key, address] of stoppedTargets) {
		next.delete(key)
		const inherited = selectPluginGraph({
			declarations: catalog.declarations,
			graphPolicy: state,
			sessionIntents: next,
		})
		if (!inherited.desiredControl.has(key)) continue
		next.set(key, Object.freeze({ address, intent: 'stop' as const }))
	}
	return next
}

/** Keeps the already-requested process state stable while durable cold-boot policy changes. */
function rebaseSessionForPolicyPatch(
	current: ReadonlyMap<string, HostPluginSessionEntry>,
	appliedNodes: ReadonlyMap<string, unknown>,
	before: HostGraphPolicySnapshot,
	after: HostGraphPolicySnapshot,
): ReadonlyMap<string, HostPluginSessionEntry> {
	const beforeByKey = new Map(
		before.autoStart.map((address) => [pluginNodeIndexKey(address), address]),
	)
	const afterByKey = new Map(
		after.autoStart.map((address) => [pluginNodeIndexKey(address), address]),
	)
	const changed = new Set([...beforeByKey.keys(), ...afterByKey.keys()])
	const next = new Map(current)
	let didChange = false
	for (const key of changed) {
		const wasAutoStart = beforeByKey.has(key)
		const autoStart = afterByKey.has(key)
		if (wasAutoStart === autoStart) continue
		didChange = true
		const keepRunning = appliedNodes.has(key) || current.get(key)?.intent === 'run'
		if (keepRunning === autoStart) {
			next.delete(key)
			continue
		}
		const address = afterByKey.get(key) ?? beforeByKey.get(key)
		if (!address) throw new Error('[host:reconciliation] changed auto-start node is missing')
		next.set(
			key,
			Object.freeze({
				address,
				intent: keepRunning ? ('run' as const) : ('stop' as const),
			}),
		)
	}
	return didChange ? next : current
}

function cleanupRemovedSessionIntents(
	current: ReadonlyMap<string, HostPluginSessionEntry>,
	patch: HostGraphPolicyPatch | undefined,
	before: HostGraphPolicySnapshot,
	after: HostGraphPolicySnapshot,
): ReadonlyMap<string, HostPluginSessionEntry> {
	if (current.size === 0) return current
	const removed =
		before.forks === after.forks
			? []
			: before.forks.filter(
					(node) => !indexHostGraphPolicy(after).forkNodeKeys.has(pluginNodeIndexKey(node)),
				)
	if (
		removed.length === 0 &&
		!patch?.operations.some(
			(operation) => operation.type === 'remove-node-policy' || operation.type === 'remove-fork',
		)
	) {
		return current
	}
	const next = new Map(current)
	for (const node of removed) next.delete(pluginNodeIndexKey(node))
	for (const operation of patch?.operations ?? []) {
		if (operation.type === 'remove-node-policy' || operation.type === 'remove-fork') {
			next.delete(pluginNodeIndexKey(operation.node))
		}
	}
	return next
}

function requireSynchronousRead<T>(value: T): T {
	if (
		value !== null &&
		(typeof value === 'object' || typeof value === 'function') &&
		typeof (value as { then?: unknown }).then === 'function'
	) {
		void Promise.resolve(value).catch((): undefined => undefined)
		throw new TypeError('[host:reconciliation] readCommitted callback must return synchronously')
	}
	return value
}

function applyCoreOperation<TSummary>(
	draft: CorePluginUpdateDraft<TSummary>,
	operation: CorePluginOperation,
): void {
	switch (operation.type) {
		case 'materialize-node':
			draft.materializeNode(operation.address, operation.candidate)
			return
		case 'dematerialize-node':
			draft.dematerializeNode(operation.address)
			return
		case 'restart-node':
			draft.restartNode(operation.address)
			return
		case 'replace-definition':
			draft.replaceDefinition(operation.address, operation.candidate)
			return
		case 'set-provider-default':
			draft.setProviderDefault(operation.token, operation.provider)
			return
		case 'set-dependency-override':
			draft.setDependencyOverride(operation.consumer, operation.token, operation.provider)
	}
}
