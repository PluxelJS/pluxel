import type { Context as PluxelContext, PluginContext } from '../../context/Context'
import { pinOwnerContext } from '../../context/owner-view'
import { createGenerationContext } from '../../context/context-factory'
import type { ResolvedCoreExecutionConfig } from '../../context/plugin-execution'
import type { GraphBuildError } from '../../internal/di'
import { createErr, createOk } from 'option-t/plain_result'
import { requireConfigService } from '../../internal/config-service'
import {
	assignValidatedPluginConfig,
	type BasePlugin,
	getPluginGenerationContext,
	type PluginCleanup,
} from '../composition/BasePlugin'
import { createCallerGenerationView } from '../composition/caller-view'
import type { PluginToken } from '../types'
import { computeInitPlan, type InitPlan, startPluginsTopo, stopPluginsTopo } from './commit'
import {
	pluginDefinitionAddressOf,
	type ConcretePluginDefinitionCandidate,
	type PluginRef,
} from './definition'
import {
	comparePluginNodeAddress,
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	isPluginDefinitionSlot,
	isPluginNodeSlot,
	type PluginDefinitionAddress,
	type PluginDefinitionSlot,
	type PluginNodeAddress,
	type PluginNodeSlot,
	type PluginSlotRegistry,
} from './identity'
import {
	PluginDefinitions,
	PluginGenerationConstructionError,
	requirePluginGenerationInfo,
	type PluginGraph,
	type PluginGraphDelta,
	type PluginRuntime,
	type PreparedDefinitionBuild,
} from './PluginDefinitions'
import {
	createCommitExecutionPlan,
	createPluginCommitChanges,
	createRuntimeUpdateSummary,
	EMPTY_PLUGIN_COMMIT_CHANGES,
	type CommitExecutionPlan,
	type CommitSummary,
} from './plugin-service/CommitPlan'
import { InstanceWatcherRegistry } from './plugin-service/InstanceWatcherRegistry'
import { PluginAttachments, type AttachmentFailure } from './plugin-service/PluginAttachments'
import type { PluginAttachmentContext } from '../composition/OptionalPluginBindings'
import { LifecycleManager } from './plugin-service/LifecycleManager'
import {
	EMPTY_CORE_PLUGIN_LIFECYCLE_HOOKS,
	freezeCorePluginLifecycleHooks,
	type CoreCommitPublication,
	type CorePluginLifecycleHooks,
	type CorePluginLifecycleOperation,
} from './plugin-service/HostLifecycle'
import {
	collectPluginLifecycleNotStarted,
	createLifecycleReport,
	EMPTY_LIFECYCLE_REPORT,
	errorMessage,
	finalizeLifecycleReport,
	observeLifecycleReport,
	PLUGIN_LIFECYCLE_ISSUE_KIND,
	recordLifecycleIssue,
	serializeLifecycleError,
	type MutableLifecycleReport,
} from './plugin-service/LifecycleReport'
import {
	PluginRuntimeUpdateTransaction,
	type CascadeOptions,
	type PreparedRuntimeUpdateCommitOptions,
	type PreparedRuntimeUpdate,
	type RuntimeUpdateCommitMeta,
	type RuntimeUpdateController,
	type RuntimeUpdateOptions,
	type RuntimeUpdateTransaction,
} from './plugin-service/RuntimeUpdateTransaction'

export type {
	CommitSummary,
	PluginCommitChanges,
	PluginReplacement,
	RuntimeUpdateCommitSummary,
} from './plugin-service/CommitPlan'

type RuntimeUpdateCommitResult =
	| { ok: true; val: { graph: PluginGraph; delta: PluginGraphDelta } }
	| { ok: false; err: unknown }

type RuntimeUpdateCheckpoint = {
	pendingStart: Set<PluginNodeSlot>
	pendingRestart: Set<PluginNodeSlot>
}

export type CommittedPluginDependencyEdge = Readonly<{
	consumer: PluginNodeAddress
	provider: PluginNodeAddress
}>

export type CommittedPluginDependencyAdjacency = Readonly<{
	nodes: readonly PluginNodeAddress[]
	required: readonly CommittedPluginDependencyEdge[]
	optional: readonly CommittedPluginDependencyEdge[]
}>

const RUNTIME_UPDATE_ALREADY_ACTIVE_MESSAGE =
	'Cannot begin a Core Plugin update while another update is active'
const RUNTIME_UPDATE_PENDING_DRAFT_MESSAGE =
	'Cannot begin a Core Plugin update while a registry draft is pending'
const STALE_PREPARED_UPDATE_MESSAGE = 'Prepared Core Plugin update is stale'

function ensureError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error), { cause: error })
}

function compareCommittedDependencyEdges(
	left: CommittedPluginDependencyEdge,
	right: CommittedPluginDependencyEdge,
): number {
	return (
		comparePluginNodeAddress(left.consumer, right.consumer) ||
		comparePluginNodeAddress(left.provider, right.provider)
	)
}

/** @internal Stable package-private signal for a rejected Core Plugin graph update. */
export class CorePluginGraphVerificationError extends Error {
	override readonly name = 'CorePluginGraphVerificationError'
	readonly code = 'graph_verification_failed'
	override readonly cause: GraphBuildError
	readonly issues: GraphBuildError['issues']

	constructor(cause: GraphBuildError, slots?: PluginSlotRegistry) {
		const detail = cause.format((key) => {
			if (slots && isPluginNodeSlot(key)) return formatPluginNodeReference(slots.nodeAddress(key))
			if (slots && isPluginDefinitionSlot(key))
				return formatPluginDefinitionReference(slots.definitionAddress(key))
			return undefined
		})
		super(`Core Plugin graph verification failed:\n${detail}`, { cause })
		this.cause = cause
		this.issues = cause.issues
		Object.setPrototypeOf(this, CorePluginGraphVerificationError.prototype)
	}
}

export class PluginService {
	private readonly definitions: PluginDefinitions
	private readonly committedAdjacency = new WeakMap<
		PluginGraph,
		CommittedPluginDependencyAdjacency
	>()
	private _commitLock: Promise<unknown> = Promise.resolve()
	private _lastCommit?: CommitSummary
	private _activeGraph?: PluginGraph
	private _activeRuntime?: PluginRuntime
	private readonly commitListeners = new Set<(summary: CommitSummary) => void>()
	private _pendingStart = new Set<PluginNodeSlot>()
	private _pendingRestart = new Set<PluginNodeSlot>()
	private activeRuntimeUpdate?: RuntimeUpdateTransaction<RuntimeUpdateCommitResult>
	private readonly runtimeUpdateCheckpoints = new WeakMap<
		RuntimeUpdateTransaction<RuntimeUpdateCommitResult>,
		RuntimeUpdateCheckpoint
	>()
	private commitRevision = 0
	private order = 0
	private attachments?: PluginAttachments
	private attachmentReport?: MutableLifecycleReport
	private readonly lifecycleManager: LifecycleManager
	private readonly watcherRegistry: InstanceWatcherRegistry
	private readonly lifecycleHooks: CorePluginLifecycleHooks
	private hostInvariantFailed = false
	private hostInvariantFailure: unknown
	private publishingHostCommit = false

	private readonly runtimeUpdateController: RuntimeUpdateController<RuntimeUpdateCommitResult> = {
		materializeNode: (address, candidate) => this.materializeNode(address, candidate),
		dematerializeNode: (address, options) => this.dematerializeNode(address, options),
		// Intermediate draft bindings must never decide which running consumers restart.
		restartNode: (address) => {
			this._pendingRestart.add(this.definitions.restartNode(address))
		},
		replaceDefinition: (address, candidate) =>
			this.definitions.replaceDefinition(address, candidate),
		setProviderDefault: (token, provider) => this.definitions.setProviderDefault(token, provider),
		setDependencyOverride: (consumer, requirement, provider) =>
			this.definitions.setDependencyOverride(consumer, requirement, provider),
		prepareDraft: (tx, meta) => this.prepareRuntimeUpdate(tx, meta),
		rollbackDraft: (tx) => this.rollbackRuntimeUpdate(tx),
	}

	constructor(
		public readonly ctx: PluxelContext,
		private readonly execution: ResolvedCoreExecutionConfig,
		lifecycleHooks: CorePluginLifecycleHooks = EMPTY_CORE_PLUGIN_LIFECYCLE_HOOKS,
	) {
		pinOwnerContext(this, ctx)
		this.lifecycleHooks = freezeCorePluginLifecycleHooks(lifecycleHooks)
		this.definitions = new PluginDefinitions(() => this.createPluginContext())
		this.lifecycleManager = new LifecycleManager(this.ctx, this.definitions.slots, execution)
		this.watcherRegistry = new InstanceWatcherRegistry(
			(graph, address) => this.resolveGraphKey(graph, address),
			(node) => this.getRunningRuntimeInstance(node),
			(error) => this.ctx.logger.error('Plugin instance watcher error', { error }),
		)
	}

	get graph(): PluginGraph {
		return this.definitions.lastGraph
	}

	get lastCommit(): CommitSummary | undefined {
		return this._lastCommit
	}

	beginUpdate(
		options: RuntimeUpdateOptions = {},
	): RuntimeUpdateTransaction<RuntimeUpdateCommitResult> {
		if (this.hostInvariantFailed) {
			throw new Error('Cannot update a Core Plugin root after host commit publication failed', {
				cause: this.hostInvariantFailure,
			})
		}
		if (this.activeRuntimeUpdate) throw new Error(RUNTIME_UPDATE_ALREADY_ACTIVE_MESSAGE)
		if (this.definitions.hasPendingChanges()) throw new Error(RUNTIME_UPDATE_PENDING_DRAFT_MESSAGE)
		const tx = new PluginRuntimeUpdateTransaction(this.runtimeUpdateController, options)
		this.runtimeUpdateCheckpoints.set(tx, {
			pendingStart: new Set(this._pendingStart),
			pendingRestart: new Set(this._pendingRestart),
		})
		this.activeRuntimeUpdate = tx
		return tx
	}

	isMaterialized(input: PluginNodeAddress): boolean {
		return this.definitions.resolveCommittedNode(input) !== undefined
	}

	isRunning(input: PluginNodeAddress | PluginNodeSlot | PluginToken): boolean {
		const node = this.resolveGraphKey(this._activeGraph ?? this.graph, input)
		return Boolean(node && this.lifecycleManager.isRunning(this.getRuntimeInstance(node)))
	}

	getInstance<T extends PluginToken>(input: T): InstanceType<T> | undefined
	getInstance(input: PluginNodeAddress | PluginNodeSlot): BasePlugin | undefined
	getInstance(input: PluginNodeAddress | PluginNodeSlot | PluginToken): BasePlugin | undefined {
		const node = this.resolveGraphKey(this._activeGraph ?? this.graph, input)
		return this.getRunningRuntimeInstance(node)
	}

	resolvedDependencies(input: PluginNodeAddress): readonly PluginNodeAddress[] {
		const graph = this._activeGraph ?? this.graph
		const node = this.resolveGraphKey(graph, input)
		if (!node) return Object.freeze([])
		const slot = graph.slotOf(node)
		if (slot === undefined) return Object.freeze([])
		return Object.freeze(
			graph
				.depSlotsOf(slot)
				.map((dependency) => graph.keyOf(dependency))
				.filter(isPluginNodeSlot)
				.map((dependency) => this.definitions.slots.nodeAddress(dependency)),
		)
	}

	/**
	 * @internal Read the address-level adjacency of the last committed graph.
	 *
	 * This deliberately has no address input: iteration starts from existing graph slots and only
	 * projects their canonical addresses, so an observation cannot intern or materialize an absent
	 * Plugin. The node set includes isolated nodes, and each edge list is collected on first read.
	 */
	readCommittedDependencyAdjacency(): CommittedPluginDependencyAdjacency {
		const graph = this.graph
		const cached = this.committedAdjacency.get(graph)
		if (cached) return cached
		const addresses = new Map<number, PluginNodeAddress>()
		for (let slot = 0; slot < graph.slotCount(); slot++) {
			const declaration = graph.declarationAtSlot(slot)
			if (!declaration) continue
			if (!isPluginNodeSlot(declaration.key) || !declaration.meta)
				throw new Error('[pluxel/core] Committed Plugin graph contains a non-Plugin node')
			addresses.set(slot, declaration.meta.address)
		}
		const projectEdges = (kind: 'required' | 'optional') => {
			const edges: CommittedPluginDependencyEdge[] = []
			for (const [slot, provider] of addresses) {
				const dependents =
					kind === 'required' ? graph.dependentSlotsOf(slot) : graph.optionalDependentSlotsOf(slot)
				for (const dependent of dependents) {
					const consumer = addresses.get(dependent)
					if (!consumer)
						throw new Error(
							`[pluxel/core] Committed ${kind} Plugin dependency has no consumer node`,
						)
					edges.push(Object.freeze({ consumer, provider }))
				}
			}
			return Object.freeze(edges.sort(compareCommittedDependencyEdges))
		}
		let required: readonly CommittedPluginDependencyEdge[] | undefined
		let optional: readonly CommittedPluginDependencyEdge[] | undefined
		const adjacency = Object.freeze({
			nodes: Object.freeze([...addresses.values()].sort(comparePluginNodeAddress)),
			get required() {
				return (required ??= projectEdges('required'))
			},
			get optional() {
				return (optional ??= projectEdges('optional'))
			},
		})
		this.committedAdjacency.set(graph, adjacency)
		return adjacency
	}

	resolvePluginNode(
		input: PluginNodeAddress | PluginNodeSlot | PluginToken,
	): PluginNodeSlot | undefined {
		return this.resolveGraphKey(this._activeGraph ?? this.graph, input)
	}

	internNodeAddress(address: PluginNodeAddress): PluginNodeSlot {
		return this.definitions.internNode(address)
	}

	internDefinitionAddress(address: PluginDefinitionAddress): PluginDefinitionSlot {
		return this.definitions.internDefinition(address)
	}

	definitionAddressOf(slot: PluginDefinitionSlot): PluginDefinitionAddress {
		return this.definitions.slots.definitionAddress(slot)
	}

	nodeAddressOf(slot: PluginNodeSlot): PluginNodeAddress {
		return this.definitions.slots.nodeAddress(slot)
	}

	resolvePluginRef<T>(ref: PluginRef<T>, consumer: PluxelContext): T | undefined {
		const target = this.definitions.lookupDefinition(ref.definition)
		const info = consumer.pluginInfo
		const requests =
			info && this.definitions.committedNodeRecord(info.nodeSlot)?.definition.dependencyRequests
		if (
			!target ||
			!requests?.some((request) => request.mode === 'optional' && request.definition === target)
		)
			throw new TypeError('[pluxel/core] optional() requires a lowered declaration in init()')
		const provider = this.optionalProvider(target)
		return provider ? (createCallerGenerationView(provider, consumer) as T) : undefined
	}

	registerAttachment<T>(
		owner: PluxelContext,
		partPath: readonly string[],
		ref: PluginRef<T>,
		site: number,
		setup: (provider: T, ctx: PluginAttachmentContext) => PluginCleanup,
	): void {
		this.attachments ??= new PluginAttachments(this.execution, () => {
			const report = this.attachmentReport
			return (failure) => this.reportAttachmentFailure(report, failure)
		})
		this.attachments.add(owner, partPath, ref.definition, site, (provider, ctx) =>
			setup(provider as T, ctx),
		)
	}

	private reportAttachmentFailure(
		report: MutableLifecycleReport | undefined,
		failure: AttachmentFailure,
	): void {
		const plugin = this.definitions.slots.lookupNode(failure.consumer)
		const { partPath, site, target, phase, error } = failure
		const message = `attachTo(${formatPluginNodeReference({ definition: target, variant: 'default' })}) at ${partPath.join('.') || 'Plugin'}@${site} ${phase}: ${errorMessage(error)}`
		if (plugin && report) {
			recordLifecycleIssue(report, {
				plugin,
				phase: 'attachment',
				kind: phase === 'setup' ? 'attachment_setup_failed' : 'attachment_cleanup_failed',
				message,
				error: { ...serializeLifecycleError(error), partPath, attachment: { target, site } },
			})
		} else this.ctx.logger.error(message, { error })
	}

	private optionalProvider(definition: PluginDefinitionSlot | undefined): BasePlugin | undefined {
		const graph = this._activeGraph ?? this.graph
		if (!definition) return undefined
		const node = this.definitions.slots.defaultNode(definition)
		return graph.has(node) ? this.getRunningRuntimeInstance(node) : undefined
	}

	/** @internal Resolve an author constructor token without making it a graph key. */
	resolveAuthorDependency<T extends BasePlugin>(
		token: PluginToken,
		consumer: PluxelContext,
	): T | undefined {
		const definition = this.definitions.lookupDefinition(pluginDefinitionAddressOf(token))
		if (!definition) return undefined
		const graph = this._activeGraph ?? this.graph
		const resolved = graph.resolve(definition)
		if (!isPluginNodeSlot(resolved)) return undefined
		const provider = this.getRunningRuntimeInstance(resolved)
		return provider ? (createCallerGenerationView(provider, consumer) as T) : undefined
	}

	watchInstance(
		input: PluginNodeAddress | PluginNodeSlot | PluginToken,
		callback: (instance: BasePlugin | undefined) => void,
	): () => void {
		return isPluginNodeSlot(input)
			? this.watcherRegistry.watch(this._activeGraph ?? this.graph, input, callback)
			: typeof input === 'function'
				? this.watcherRegistry.watch(this._activeGraph ?? this.graph, input, callback)
				: this.watcherRegistry.watch(this._activeGraph ?? this.graph, input, callback)
	}

	subscribeCommitted(listener: (summary: CommitSummary) => void): () => void {
		this.commitListeners.add(listener)
		return () => this.commitListeners.delete(listener)
	}

	afterCurrentCommit<T>(run: () => T | Promise<T>): Promise<T> {
		return this._commitLock.then(run)
	}

	resetDraft(): void {
		if (this.activeRuntimeUpdate) this.activeRuntimeUpdate.rollback()
		else this.definitions.resetDraft()
	}

	private materializeNode(
		address: PluginNodeAddress,
		candidate: ConcretePluginDefinitionCandidate,
	): void {
		const node = this.definitions.materializeNode(address, candidate)
		this._pendingStart.add(node)
	}

	private dematerializeNode(address: PluginNodeAddress, options?: CascadeOptions): void {
		const node = this.definitions.resolvePlanningNode(address)
		if (!node) return
		if (options?.cascadeDependents === false) return this.dematerializeSlot(node)
		for (const target of this.definitions.collectPlanningCascadeTargets(node)) {
			this.dematerializeSlot(target)
		}
	}

	private dematerializeSlot(node: PluginNodeSlot): void {
		this.definitions.dematerializeNode(node)
		this._pendingStart.delete(node)
		this._pendingRestart.delete(node)
	}

	private prepareRuntimeUpdate(
		tx: RuntimeUpdateTransaction<RuntimeUpdateCommitResult>,
		meta: RuntimeUpdateCommitMeta,
	): PreparedRuntimeUpdate<RuntimeUpdateCommitResult> {
		if (this.activeRuntimeUpdate !== tx) throw new Error(STALE_PREPARED_UPDATE_MESSAGE)
		const action = this.definitions.build()
		if (!action.ok) throw new CorePluginGraphVerificationError(action.err, this.definitions.slots)
		const expectedRevision = this.commitRevision
		let state: 'prepared' | 'committing' | 'closed' = 'prepared'
		return {
			reason: meta.reason,
			commit: (options?: PreparedRuntimeUpdateCommitOptions) => {
				if (state !== 'prepared') throw new Error('Prepared Core Plugin update is closed')
				state = 'committing'
				return this.enqueuePreparedCommit(action.val, meta, tx, expectedRevision, options).finally(
					() => {
						state = 'closed'
					},
				)
			},
			rollback: () => {
				if (state !== 'prepared') return
				state = 'closed'
				this.rollbackRuntimeUpdate(tx)
			},
		}
	}

	private enqueuePreparedCommit(
		action: PreparedDefinitionBuild,
		meta: RuntimeUpdateCommitMeta,
		tx: RuntimeUpdateTransaction<RuntimeUpdateCommitResult>,
		expectedRevision: number,
		options?: PreparedRuntimeUpdateCommitOptions,
	): Promise<RuntimeUpdateCommitResult> {
		const next = this._commitLock.then(async () => {
			if (this.commitRevision !== expectedRevision || this.activeRuntimeUpdate !== tx) {
				throw new Error(STALE_PREPARED_UPDATE_MESSAGE)
			}
			let pointOfNoReturn = false
			let graphCommitted = false
			const confirmGraph = () => {
				if (graphCommitted) return
				action.confirm()
				this.commitRevision += 1
				graphCommitted = true
				options?.onGraphCommitted?.()
			}
			try {
				const result = await this.executePreparedCommit(
					action,
					meta,
					() => {
						pointOfNoReturn = true
					},
					confirmGraph,
				)
				this.completeRuntimeUpdate(tx)
				return result
			} catch (caughtError) {
				let resultError = caughtError
				if (!pointOfNoReturn) {
					this.rollbackRuntimeUpdate(tx)
				} else {
					// Teardown has begun, so structural rollback is no longer valid. Force the
					// already-prepared graph to become fact, then leave every non-running node
					// eligible for a later reconciliation retry.
					try {
						confirmGraph()
					} catch (confirmError) {
						resultError = new AggregateError(
							[caughtError, confirmError],
							'Core Plugin update failed after teardown and graph confirmation also failed',
						)
					}
					this.definitions.resetDraft()
					this.recoverPendingStarts()
					this.completeRuntimeUpdate(tx)
				}
				return createErr(resultError)
			} finally {
				;(tx as PluginRuntimeUpdateTransaction<RuntimeUpdateCommitResult>).markCommitted()
			}
		})
		this._commitLock = next.catch((): undefined => undefined)
		return next.catch((error) => createErr(error))
	}

	private rollbackRuntimeUpdate(tx: RuntimeUpdateTransaction<RuntimeUpdateCommitResult>): void {
		if (this.activeRuntimeUpdate !== tx) return
		const checkpoint = this.runtimeUpdateCheckpoints.get(tx)
		this.definitions.resetDraft()
		if (checkpoint) {
			this._pendingStart = new Set(checkpoint.pendingStart)
			this._pendingRestart = new Set(checkpoint.pendingRestart)
		}
		this.completeRuntimeUpdate(tx)
	}

	private completeRuntimeUpdate(tx: RuntimeUpdateTransaction<RuntimeUpdateCommitResult>): void {
		this.runtimeUpdateCheckpoints.delete(tx)
		if (this.activeRuntimeUpdate === tx) this.activeRuntimeUpdate = undefined
	}

	private createPluginContext(): PluxelContext {
		return createGenerationContext(this.ctx.root, `${this.order++}`)
	}

	private resolveGraphKey(
		graph: PluginGraph | undefined,
		input: PluginNodeAddress | PluginNodeSlot | PluginToken,
	): PluginNodeSlot | undefined {
		if (typeof input === 'function') {
			const definition = this.definitions.lookupDefinition(pluginDefinitionAddressOf(input))
			if (!definition) return undefined
			const resolved = graph?.resolve(definition)
			if (isPluginNodeSlot(resolved)) return resolved
			return undefined
		}
		const node = isPluginNodeSlot(input) ? input : this.definitions.slots.lookupNode(input)
		if (!node) return undefined
		return !graph || graph.has(node) ? node : undefined
	}

	private createLifecycleOperation(meta: RuntimeUpdateCommitMeta): CorePluginLifecycleOperation {
		return Object.freeze({
			revision: this.commitRevision + 1,
			reason: meta.reason,
		})
	}

	private captureRunningGenerationContexts(
		runtime: PluginRuntime,
		nodes: Iterable<PluginNodeSlot>,
		out: Set<PluginContext>,
	): void {
		for (const node of nodes) {
			const instance = runtime.peekByKey<BasePlugin>(node)
			if (!instance || !this.lifecycleManager.isRunning(instance)) continue
			out.add(getPluginGenerationContext(instance) as PluginContext)
		}
	}

	private stableNodeOrder(graph: PluginGraph, nodes: Iterable<PluginNodeSlot>): PluginNodeSlot[] {
		const unique = new Set<PluginNodeSlot>()
		for (const node of nodes) {
			if (graph.has(node)) unique.add(node)
		}
		return [...unique].sort((left, right) =>
			comparePluginNodeAddress(this.nodeAddressOf(left), this.nodeAddressOf(right)),
		)
	}

	private stableStartOrder(graph: PluginGraph, nodes: Iterable<PluginNodeSlot>): PluginNodeSlot[] {
		const orderedNodes = this.stableNodeOrder(graph, nodes)
		if (orderedNodes.length <= 1) return orderedNodes
		const included = new Set(orderedNodes)
		const remaining = new Map<PluginNodeSlot, number>()
		const dependents = new Map<PluginNodeSlot, PluginNodeSlot[]>()
		for (const node of orderedNodes) {
			remaining.set(node, 0)
			dependents.set(node, [])
		}
		for (const node of orderedNodes) {
			const slot = graph.slotOf(node)
			if (slot === undefined) continue
			for (const dependencySlot of graph.orderDepSlotsOf(slot)) {
				const dependency = graph.keyOf(dependencySlot)
				if (!isPluginNodeSlot(dependency) || !included.has(dependency)) continue
				remaining.set(node, remaining.get(node)! + 1)
				dependents.get(dependency)!.push(node)
			}
		}

		const compare = (left: PluginNodeSlot, right: PluginNodeSlot) =>
			comparePluginNodeAddress(this.nodeAddressOf(left), this.nodeAddressOf(right))
		let frontier = orderedNodes.filter((node) => remaining.get(node) === 0)
		const out: PluginNodeSlot[] = []
		while (frontier.length > 0) {
			const next: PluginNodeSlot[] = []
			for (const node of frontier) {
				out.push(node)
				for (const dependent of dependents.get(node)!) {
					const count = remaining.get(dependent)! - 1
					remaining.set(dependent, count)
					if (count === 0) next.push(dependent)
				}
			}
			frontier = next.sort(compare)
		}
		if (out.length < orderedNodes.length) {
			for (const node of orderedNodes) if (remaining.get(node)! > 0) out.push(node)
		}
		return out
	}

	private collectStartedGenerationContexts(
		runtime: PluginRuntime,
		ordered: readonly PluginNodeSlot[],
		failed: ReadonlySet<PluginNodeSlot>,
	): readonly PluginContext[] {
		const started: PluginContext[] = []
		for (const node of ordered) {
			if (failed.has(node)) continue
			const instance = runtime.peekByKey<BasePlugin>(node)
			if (!instance || !this.lifecycleManager.isRunning(instance)) continue
			started.push(getPluginGenerationContext(instance) as PluginContext)
		}
		return Object.freeze(started)
	}

	private stableContextOrder(contexts: ReadonlySet<PluginContext>): readonly PluginContext[] {
		return Object.freeze(
			[...contexts].sort((left, right) =>
				comparePluginNodeAddress(left.pluginInfo.nodeAddress, right.pluginInfo.nodeAddress),
			),
		)
	}

	private collectRequiredFailureClosure(
		graph: PluginGraph,
		roots: readonly PluginNodeSlot[],
	): Readonly<{
		nodes: Set<PluginNodeSlot>
		blockedBy: Map<PluginNodeSlot, PluginNodeSlot>
	}> {
		const nodes = new Set<PluginNodeSlot>()
		const blockedBy = new Map<PluginNodeSlot, PluginNodeSlot>()
		const queue: Array<Readonly<{ node: PluginNodeSlot; root: PluginNodeSlot }>> = []
		for (const root of roots) {
			if (nodes.has(root)) continue
			nodes.add(root)
			queue.push({ node: root, root })
		}
		for (let cursor = 0; cursor < queue.length; cursor++) {
			const current = queue[cursor]!
			const slot = graph.slotOf(current.node)
			if (slot === undefined) continue
			for (const dependentSlot of graph.dependentSlotsOf(slot)) {
				const dependent = graph.keyOf(dependentSlot)
				if (!isPluginNodeSlot(dependent) || nodes.has(dependent)) continue
				nodes.add(dependent)
				blockedBy.set(dependent, current.root)
				queue.push({ node: dependent, root: current.root })
			}
		}
		return { nodes, blockedBy }
	}

	private async settleHostGenerations(args: {
		operation: CorePluginLifecycleOperation
		graph: PluginGraph
		runtime: PluginRuntime
		plan: CommitExecutionPlan
		failed: Set<PluginNodeSlot>
		report: MutableLifecycleReport
		stopped: Set<PluginContext>
	}): Promise<void> {
		const settle = this.lifecycleHooks.settleGenerations
		if (!settle) return
		const { operation, graph, runtime, plan, failed, report, stopped } = args
		const settled = new Set<PluginContext>()

		while (true) {
			const candidates: PluginContext[] = []
			const nodeByContext = new Map<PluginContext, PluginNodeSlot>()
			for (const node of this.stableStartOrder(graph, plan.toStart)) {
				if (failed.has(node)) continue
				const instance = runtime.peekByKey<BasePlugin>(node)
				if (!instance || !this.lifecycleManager.isRunning(instance)) continue
				const ctx = getPluginGenerationContext(instance) as PluginContext
				if (settled.has(ctx)) continue
				settled.add(ctx)
				candidates.push(ctx)
				nodeByContext.set(ctx, node)
			}
			if (candidates.length === 0) return

			let returned: unknown
			try {
				returned = await settle(
					Object.freeze({
						operation,
						started: Object.freeze(candidates),
						stopped: this.stableContextOrder(stopped),
					}),
				)
			} catch (error) {
				this.poisonHost(error)
			}
			if (returned === undefined) continue
			if (!Array.isArray(returned)) {
				this.poisonHost(
					new TypeError('[pluxel/core] settleGenerations must return an array of rejections'),
				)
			}
			if (returned.length === 0) continue

			const rejectionByNode = new Map<PluginNodeSlot, unknown>()
			for (const rejection of returned) {
				if (!rejection || typeof rejection !== 'object') {
					this.poisonHost(
						new TypeError('[pluxel/core] settleGenerations returned an invalid rejection'),
					)
				}
				const node = nodeByContext.get(rejection.ctx)
				if (!node || rejectionByNode.has(node)) {
					this.poisonHost(
						new TypeError(
							'[pluxel/core] settleGenerations must reject each current candidate at most once',
						),
					)
				}
				rejectionByNode.set(node, rejection.error)
			}

			const rejected = this.stableStartOrder(graph, rejectionByNode.keys())
			const rejectedSet = new Set(rejected)
			for (const node of rejected) {
				const error = ensureError(rejectionByNode.get(node))
				recordLifecycleIssue(report, {
					plugin: node,
					phase: 'start',
					kind: PLUGIN_LIFECYCLE_ISSUE_KIND.StartFailed,
					message: error.message,
					error: serializeLifecycleError(error),
				})
			}

			const requiredFailure = this.collectRequiredFailureClosure(graph, rejected)
			const requiredClosure = requiredFailure.nodes
			const requiredInOrder = this.stableStartOrder(graph, requiredClosure)
			for (const node of requiredInOrder) {
				if (rejectedSet.has(node) || failed.has(node)) continue
				const blockedBy = requiredFailure.blockedBy.get(node)!
				recordLifecycleIssue(report, {
					plugin: node,
					phase: 'dependency',
					kind: PLUGIN_LIFECYCLE_ISSUE_KIND.DependencyBlocked,
					blockedBy,
					message: `Plugin ${this.label(node)} was withdrawn because dependency ${this.label(blockedBy)} failed host settlement.`,
				})
			}
			for (const node of requiredClosure) failed.add(node)
			for (const node of requiredClosure) {
				plan.toStop.add(node)
				plan.toStart.add(node)
			}

			// Observe the live chain before tearing anything down. An optional consumer
			// beyond an already failed intermediary never saw the rejected instance.
			const restart = new Set(rejected.map((node) => graph.slotOf(node)!))
			await this.withdrawRunningChain(graph, restart, plan, report, stopped)
			for (const node of requiredClosure) restart.delete(graph.slotOf(node)!)
			await this.startSlotSet(runtime, graph, restart, report, operation, failed)
		}
	}

	private poisonHost(error: unknown): never {
		this.hostInvariantFailed = true
		this.hostInvariantFailure = error
		throw error
	}

	private async prepareHostCommit(publication: CoreCommitPublication): Promise<void> {
		const prepare = this.lifecycleHooks.prepareCommit
		if (!prepare) return
		try {
			await prepare(publication)
		} catch (error) {
			this.poisonHost(error)
		}
	}

	private publishHostCommit(publication: CoreCommitPublication): void {
		const publish = this.lifecycleHooks.publishCommit
		if (!publish) return
		if (this.publishingHostCommit) {
			this.poisonHost(new Error('[pluxel/core] Host commit publication cannot be reentrant'))
		}
		this.publishingHostCommit = true
		try {
			const result: unknown = publish(publication)
			if (result !== undefined) {
				if (
					result !== null &&
					(typeof result === 'object' || typeof result === 'function') &&
					typeof (result as { then?: unknown }).then === 'function'
				) {
					void Promise.resolve(result).catch((): undefined => undefined)
				}
				throw new TypeError(
					'[pluxel/core] Host commit publication must be synchronous and return undefined',
				)
			}
		} catch (error) {
			this.poisonHost(error)
		} finally {
			this.publishingHostCommit = false
		}
	}

	private activeRuntime(): PluginRuntime {
		return this._activeRuntime ?? this.definitions.runtime
	}

	private getRuntimeInstance(node: PluginNodeSlot | undefined): BasePlugin | undefined {
		return node ? (this.activeRuntime().peekByKey(node) as BasePlugin | undefined) : undefined
	}

	private getRunningRuntimeInstance(node: PluginNodeSlot | undefined): BasePlugin | undefined {
		const instance = this.getRuntimeInstance(node)
		return instance && this.lifecycleManager.isRunning(instance) ? instance : undefined
	}

	private async injectConfig(plugin: BasePlugin): Promise<number | null> {
		const info = requirePluginGenerationInfo(plugin.ctx)
		if (!info.config) return null
		const configService = requireConfigService(plugin.ctx)
		const value = await configService.ensureValidated(
			plugin.ctx.pluginInfo.nodeAddress,
			info.config,
			{ missingObjectDefault: {} },
		)
		assignValidatedPluginConfig(plugin, info.config, value)
		return configService.getConfigRevision(plugin.ctx.pluginInfo.nodeAddress)
	}

	private async stopPlugin(node: PluginNodeSlot, report: MutableLifecycleReport): Promise<void> {
		const plugin = this.getRuntimeInstance(node)
		if (!plugin) return
		const configOwner = requirePluginGenerationInfo(plugin.ctx).config
			? plugin.ctx.pluginInfo.nodeAddress
			: undefined
		try {
			const snapshot = await this.lifecycleManager.stopLifecycle(node, plugin)
			const context = snapshot?.context as { failedStep?: string; err?: unknown } | undefined
			if (context?.failedStep !== 'drain') return
			recordLifecycleIssue(report, {
				plugin: node,
				phase: 'drain',
				kind: PLUGIN_LIFECYCLE_ISSUE_KIND.DrainFailed,
				message: context.err
					? errorMessage(context.err)
					: `Plugin ${this.label(node)} failed to drain`,
				error: context.err ? serializeLifecycleError(context.err) : undefined,
			})
		} catch (error) {
			recordLifecycleIssue(report, {
				plugin: node,
				phase: 'drain',
				kind: PLUGIN_LIFECYCLE_ISSUE_KIND.DrainFailed,
				message: errorMessage(error),
				error: serializeLifecycleError(error),
			})
		} finally {
			if (configOwner) requireConfigService(this.ctx).clearConfigApplied(configOwner)
		}
	}

	private async applyTeardown(
		graph: PluginGraph | undefined,
		toStop: Set<number>,
		report: MutableLifecycleReport,
	): Promise<void> {
		if (!graph || toStop.size === 0) return
		await stopPluginsTopo(
			(slot) => graph.orderDependentSlotsOf(slot),
			toStop,
			async (slot) => {
				const node = graph.keyOf(slot)
				if (isPluginNodeSlot(node)) await this.stopPlugin(node, report)
			},
			{ concurrency: this.execution.stopConcurrency },
		)
	}

	private async instantiateAndStart(
		runtime: PluginRuntime,
		node: PluginNodeSlot,
		report: MutableLifecycleReport,
		operation: CorePluginLifecycleOperation,
	): Promise<boolean> {
		const instance = await this.resolveGeneration(runtime, node, report)
		if (!instance) return false
		const configRevision = await this.injectPluginConfig(runtime, node, instance, report)
		if (configRevision === undefined) return false
		const started = await this.startGeneration(runtime, node, instance, report, operation)
		if (started && configRevision !== null) {
			requireConfigService(this.ctx).markConfigApplied(this.nodeAddressOf(node), configRevision)
		}
		return started
	}

	private recordDrainFailure(
		report: MutableLifecycleReport,
		node: PluginNodeSlot,
		error: unknown,
	): void {
		recordLifecycleIssue(report, {
			plugin: node,
			phase: 'drain',
			kind: PLUGIN_LIFECYCLE_ISSUE_KIND.DrainFailed,
			message: errorMessage(error),
			error: serializeLifecycleError(error),
		})
	}

	private async drainFailedGeneration(
		node: PluginNodeSlot,
		instance: BasePlugin,
		report: MutableLifecycleReport,
	): Promise<void> {
		try {
			const drainError = await this.lifecycleManager.drainUnstartedGeneration(node, instance)
			if (drainError !== undefined) this.recordDrainFailure(report, node, drainError)
		} catch (error) {
			this.recordDrainFailure(report, node, error)
		}
	}

	private async resolveGeneration(
		runtime: PluginRuntime,
		node: PluginNodeSlot,
		report: MutableLifecycleReport,
	): Promise<BasePlugin | undefined> {
		try {
			return runtime.ensureByKey(node) as BasePlugin
		} catch (error) {
			let constructionCleanupError: unknown
			if (error instanceof PluginGenerationConstructionError) {
				try {
					await error.cleanup
				} catch (cleanupError) {
					constructionCleanupError = cleanupError
				}
			}
			const err = ensureError(
				error instanceof PluginGenerationConstructionError ? error.cause : error,
			)
			recordLifecycleIssue(report, {
				plugin: node,
				phase: 'resolve',
				kind: PLUGIN_LIFECYCLE_ISSUE_KIND.ResolveFailed,
				message: err.message,
				error: serializeLifecycleError(err),
			})
			if (constructionCleanupError !== undefined) {
				this.recordDrainFailure(report, node, constructionCleanupError)
			}
			return undefined
		}
	}

	private async injectPluginConfig(
		runtime: PluginRuntime,
		node: PluginNodeSlot,
		instance: BasePlugin,
		report: MutableLifecycleReport,
	): Promise<number | null | undefined> {
		try {
			return await this.injectConfig(instance)
		} catch (error) {
			const err = ensureError(error)
			recordLifecycleIssue(report, {
				plugin: node,
				phase: 'config',
				kind: PLUGIN_LIFECYCLE_ISSUE_KIND.ConfigFailed,
				message: err.message,
				error: serializeLifecycleError(err),
			})
			await this.drainFailedGeneration(node, instance, report)
			runtime.delete(node)
			return undefined
		}
	}

	private async startGeneration(
		runtime: PluginRuntime,
		node: PluginNodeSlot,
		instance: BasePlugin,
		report: MutableLifecycleReport,
		operation: CorePluginLifecycleOperation,
	): Promise<boolean> {
		try {
			const startTimeoutMs =
				this.execution.readNodeStartTimeout?.(instance.ctx.pluginInfo.nodeAddress) ??
				requirePluginGenerationInfo(instance.ctx).startTimeoutMs ??
				this.execution.startTimeoutMs
			const result = await this.lifecycleManager.startLifecycle(node, instance, {
				timeoutMs: startTimeoutMs,
				finalizeGeneration: this.lifecycleHooks.finalizeGeneration
					? (signal) =>
							this.lifecycleHooks.finalizeGeneration!({
								operation,
								ctx: getPluginGenerationContext(instance) as PluginContext,
								signal,
							})
					: undefined,
				onLateError: (error, phase) =>
					recordLifecycleIssue(report, {
						plugin: node,
						phase,
						kind:
							phase === 'drain'
								? PLUGIN_LIFECYCLE_ISSUE_KIND.DrainFailed
								: PLUGIN_LIFECYCLE_ISSUE_KIND.StartFailed,
						message: errorMessage(error),
						error: serializeLifecycleError(error),
					}),
			})
			if (result.ok === true) return true
			recordLifecycleIssue(report, {
				plugin: node,
				phase: 'start',
				kind: PLUGIN_LIFECYCLE_ISSUE_KIND.StartFailed,
				message: errorMessage(result.startError),
				error: serializeLifecycleError(result.startError),
			})
			if (result.drainError !== undefined) {
				this.recordDrainFailure(report, node, result.drainError)
			}
		} catch (error) {
			recordLifecycleIssue(report, {
				plugin: node,
				phase: 'start',
				kind: PLUGIN_LIFECYCLE_ISSUE_KIND.StartFailed,
				message: errorMessage(error),
				error: serializeLifecycleError(error),
			})
			await this.drainFailedGeneration(node, instance, report)
		}
		runtime.delete(node)
		return false
	}

	private startPlugins(
		runtime: PluginRuntime,
		graph: PluginGraph,
		plan: InitPlan<number>,
		report: MutableLifecycleReport,
		operation: CorePluginLifecycleOperation,
		previousFailures: ReadonlySet<PluginNodeSlot>,
	): Promise<Set<number>> {
		for (const slot of plan.leftovers) {
			const node = graph.keyOf(slot)
			if (!isPluginNodeSlot(node)) continue
			recordLifecycleIssue(report, {
				plugin: node,
				phase: 'dependency',
				kind: PLUGIN_LIFECYCLE_ISSUE_KIND.DependencyBlocked,
				message: `Plugin ${this.label(node)} could not be scheduled because its dependency graph is cyclic.`,
			})
		}
		return startPluginsTopo(
			plan,
			(slot) => {
				const node = graph.keyOf(slot)
				return isPluginNodeSlot(node)
					? this.instantiateAndStart(runtime, node, report, operation)
					: Promise.resolve(false)
			},
			{
				concurrency: this.execution.startConcurrency,
				previousFailures:
					previousFailures.size > 0
						? Array.from(previousFailures, (node) => graph.slotOf(node)!)
						: undefined,
				blocks: (slot, dependency) => graph.depSlotsOf(slot).includes(dependency),
				onDependencyBlocked: (slot, dependency) => {
					const node = graph.keyOf(slot)
					const blockedBy = graph.keyOf(dependency)
					if (!isPluginNodeSlot(node) || !isPluginNodeSlot(blockedBy)) return
					recordLifecycleIssue(report, {
						plugin: node,
						phase: 'dependency',
						kind: PLUGIN_LIFECYCLE_ISSUE_KIND.DependencyBlocked,
						blockedBy,
						message: `Plugin ${this.label(node)} was not started because dependency ${this.label(blockedBy)} failed.`,
					})
				},
			},
		)
	}

	private async startSlotSet(
		runtime: PluginRuntime,
		graph: PluginGraph,
		slots: Set<number>,
		report: MutableLifecycleReport,
		operation: CorePluginLifecycleOperation,
		failed = new Set<PluginNodeSlot>(),
	): Promise<Set<PluginNodeSlot>> {
		if (slots.size === 0) return failed
		const plan = computeInitPlan(slots, (slot) => graph.orderDepSlotsOf(slot))
		for (const slot of await this.startPlugins(runtime, graph, plan, report, operation, failed)) {
			const node = graph.keyOf(slot)
			if (isPluginNodeSlot(node)) failed.add(node)
		}
		return failed
	}

	/** Walk the live binding chain only. An unavailable intermediate has no consumers to detach. */
	private includeRunningDependents(graph: PluginGraph, slots: Set<number>): void {
		for (const slot of slots) {
			const node = graph.keyOf(slot)
			if (!isPluginNodeSlot(node) || !this.getRunningRuntimeInstance(node)) continue
			for (const dependent of graph.orderDependentSlotsOf(slot)) {
				if (slots.has(dependent)) continue
				const key = graph.keyOf(dependent)
				if (isPluginNodeSlot(key) && this.getRunningRuntimeInstance(key)) slots.add(dependent)
			}
		}
	}

	private async withdrawRunningChain(
		graph: PluginGraph,
		slots: Set<number>,
		plan: CommitExecutionPlan,
		report: MutableLifecycleReport,
		stopped: Set<PluginContext>,
	): Promise<void> {
		this.includeRunningDependents(graph, slots)
		for (const slot of slots) {
			const node = graph.keyOf(slot) as PluginNodeSlot
			plan.toStop.add(node)
			plan.toStart.add(node)
			stopped.add(
				getPluginGenerationContext(this.getRunningRuntimeInstance(node)!) as PluginContext,
			)
		}
		await this.applyTeardown(graph, slots, report)
		const runtime = this.activeRuntime()
		for (const slot of slots) runtime.delete(graph.keyOf(slot)!)
	}

	private async startPlannedGenerations(
		plan: CommitExecutionPlan,
		graph: PluginGraph,
		runtime: PluginRuntime,
		report: MutableLifecycleReport,
		operation: CorePluginLifecycleOperation,
		stopped: Set<PluginContext>,
	): Promise<Set<PluginNodeSlot>> {
		const failed = new Set<PluginNodeSlot>()
		let pending = plan.toStartSlots
		while (pending.size > 0) {
			// Only a retained optional consumer can still be live below a pending provider.
			// Hold its downstream starts until we know whether that consumer will be replaced.
			const observers = new Set<number>()
			for (const slot of pending) {
				for (const dependent of graph.optionalDependentSlotsOf(slot)) {
					const node = graph.keyOf(dependent)
					if (isPluginNodeSlot(node) && this.getRunningRuntimeInstance(node)) {
						observers.add(dependent)
					}
				}
			}
			if (observers.size === 0) {
				await this.startSlotSet(runtime, graph, pending, report, operation, failed)
				break
			}

			const ready = new Set(pending)
			const next = new Set<number>()
			const downstream = new Set(observers)
			for (const slot of downstream) {
				if (ready.delete(slot)) next.add(slot)
				for (const dependent of graph.orderDependentSlotsOf(slot)) downstream.add(dependent)
			}
			await this.startSlotSet(runtime, graph, ready, report, operation, failed)

			// An absent provider that failed again must not restart an observer.
			const restart = new Set<number>()
			for (const slot of observers) {
				for (const dependency of graph.optionalDepSlotsOf(slot)) {
					const node = graph.keyOf(dependency)
					if (ready.has(dependency) && isPluginNodeSlot(node) && !failed.has(node)) {
						restart.add(slot)
						break
					}
				}
			}
			await this.withdrawRunningChain(graph, restart, plan, report, stopped)
			for (const slot of restart) next.add(slot)
			pending = next
		}
		if (failed.size > 0) runtime.deleteMany(failed)
		return failed
	}

	private async executePreparedCommit(
		action: PreparedDefinitionBuild,
		meta: RuntimeUpdateCommitMeta,
		onPointOfNoReturn: () => void,
		confirmGraph: () => void,
	): Promise<RuntimeUpdateCommitResult> {
		const oldGraph = this.graph
		const oldRuntime = this.definitions.runtime
		const { delta, graph, runtime } = action
		const operation = this.createLifecycleOperation(meta)
		this._activeGraph = graph
		this._activeRuntime = runtime
		try {
			const plan = this.buildCommitPlan(oldGraph, graph, delta)
			this.includeRunningDependents(oldGraph, plan.toStopSlots)
			for (const slot of plan.toStopSlots) {
				const node = oldGraph.keyOf(slot) as PluginNodeSlot
				if (plan.toStop.has(node)) continue
				plan.toStop.add(node)
				const nextSlot = graph.slotOf(node)
				if (nextSlot !== undefined) {
					plan.toStart.add(node)
					plan.toStartSlots.add(nextSlot)
				}
			}
			if (plan.toStop.size === 0 && plan.toStart.size === 0) {
				onPointOfNoReturn()
				confirmGraph()
				this.replacePendingStarts([])
				if (this.lifecycleHooks.prepareCommit || this.lifecycleHooks.publishCommit) {
					const publication: CoreCommitPublication = Object.freeze({
						operation,
						started: Object.freeze([]),
						stopped: Object.freeze([]),
						failed: Object.freeze([]),
					})
					await this.prepareHostCommit(publication)
					this.publishHostCommit(publication)
				}
				this.publishCommitSummary(this.graph, {
					runtimeUpdate: createRuntimeUpdateSummary(meta),
					pluginChanges: EMPTY_PLUGIN_COMMIT_CHANGES,
					lifecycleReport: EMPTY_LIFECYCLE_REPORT,
				})
				return createOk({ graph: this.graph, delta })
			}

			const report = createLifecycleReport()
			this.attachmentReport = report
			const stopped = new Set<PluginContext>()
			this.captureRunningGenerationContexts(oldRuntime, plan.toStop, stopped)
			onPointOfNoReturn()
			await this.applyTeardown(oldGraph, plan.toStopSlots, report)
			// Point of no return: every structural check completed in prepare().
			confirmGraph()
			runtime.deleteMany(plan.toStop)
			runtime.deleteMany(plan.toStart)
			const failed = await this.startPlannedGenerations(
				plan,
				graph,
				runtime,
				report,
				operation,
				stopped,
			)
			await this.settleHostGenerations({
				operation,
				graph,
				runtime,
				plan,
				failed,
				report,
				stopped,
			})

			const pluginChanges = createPluginCommitChanges(plan, failed)
			this.replacePendingStarts(failed)
			let publication: CoreCommitPublication | undefined
			if (this.lifecycleHooks.prepareCommit || this.lifecycleHooks.publishCommit) {
				const ordered = this.stableStartOrder(graph, plan.toStart)
				publication = Object.freeze({
					operation,
					started: this.collectStartedGenerationContexts(runtime, ordered, failed),
					stopped: this.stableContextOrder(stopped),
					failed: Object.freeze(ordered.filter((node) => failed.has(node))),
				})
				await this.prepareHostCommit(publication)
			}
			if (this.attachments) {
				await this.attachments.settle(
					Array.from(plan.toStart, (slot) => this.nodeAddressOf(slot)),
					(address) => this.optionalProvider(this.definitions.lookupDefinition(address)),
					(owner) => {
						const instance = owner.pluginInfo && this.getInstance(owner.pluginInfo.nodeAddress)
						return !!instance && getPluginGenerationContext(instance) === owner
					},
				)
			}
			if (publication) this.publishHostCommit(publication)
			const lifecycleReport = finalizeLifecycleReport(report)
			const summary = this.publishCommitSummary(this.graph, {
				runtimeUpdate: createRuntimeUpdateSummary(meta),
				pluginChanges,
				lifecycleReport,
			})
			this.observeLateLifecycleIssues(report, summary)
			return createOk({ graph: this.graph, delta })
		} finally {
			this.attachmentReport = undefined
			this._activeGraph = undefined
			this._activeRuntime = undefined
		}
	}

	private buildCommitPlan(
		oldGraph: PluginGraph,
		graph: PluginGraph,
		delta: PluginGraphDelta,
	): CommitExecutionPlan {
		const restartRequested = new Set(this._pendingRestart)
		this._pendingRestart.clear()
		return createCommitExecutionPlan({
			oldGraph,
			graph,
			delta,
			restartRequested,
			pendingStart: this._pendingStart,
		})
	}

	private publishCommitSummary(graph: PluginGraph, summary: CommitSummary): CommitSummary {
		const publicSummary: CommitSummary = Object.freeze({
			pluginChanges: summary.pluginChanges,
			runtimeUpdate: summary.runtimeUpdate,
			lifecycleReport: summary.lifecycleReport,
		})
		this._lastCommit = publicSummary
		this.watcherRegistry.publish(graph)
		for (const listener of this.commitListeners) {
			try {
				listener(publicSummary)
			} catch (error) {
				this.ctx.logger.error('Plugin commit listener failed', { error })
			}
		}
		return publicSummary
	}

	private observeLateLifecycleIssues(
		report: MutableLifecycleReport,
		initialSummary: CommitSummary,
	): void {
		let latestSummary = initialSummary
		observeLifecycleReport(report, () => {
			const previous = latestSummary
			const successor: CommitSummary = Object.freeze({
				pluginChanges: previous.pluginChanges,
				runtimeUpdate: previous.runtimeUpdate,
				lifecycleReport: finalizeLifecycleReport(report),
			})
			latestSummary = successor
			if (this._lastCommit === previous) this._lastCommit = successor
			for (const listener of this.commitListeners) {
				try {
					listener(successor)
				} catch (error) {
					this.ctx.logger.error('Plugin commit listener failed', { error })
				}
			}
		})
	}

	private replacePendingStarts(nodes: Iterable<PluginNodeSlot>): void {
		this._pendingStart.clear()
		for (const node of nodes) this._pendingStart.add(node)
	}

	private recoverPendingStarts(): void {
		this._pendingRestart.clear()
		this._pendingStart.clear()
		for (const node of this.graph.keys()) {
			if (isPluginNodeSlot(node) && !this.getRunningRuntimeInstance(node)) {
				this._pendingStart.add(node)
			}
		}
	}

	private label(node: PluginNodeSlot): string {
		return formatPluginNodeReference(this.nodeAddressOf(node))
	}
}

export function createPluginsFailedToStartError(failed: readonly PluginNodeSlot[]): Error {
	return new Error(
		`Some plugins failed to start: ${failed.map((node) => node.definition.exportName).join(', ')}`,
	)
}

export function assertCommitStarted(summary: CommitSummary): void {
	const failed = collectPluginLifecycleNotStarted(summary.lifecycleReport)
	if (failed.length > 0) throw createPluginsFailedToStartError(failed)
}
