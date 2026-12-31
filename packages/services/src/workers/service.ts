import { type Context as CoreContext } from '@pluxel/core'
import { availableParallelism, cpus } from 'node:os'
import { fileURLToPath } from 'node:url'
import { pinOwnerContext } from '../internal/owner-view'
import type { NodeModuleDeclaration } from '../node/declaration'
import { NodeModules } from '../node/token'
import { WorkerThreadPool } from './pool'
import {
	WorkerTaskError,
	type WorkerInputPreparation,
	type WorkerPreparedRunOptions,
	type WorkerRunOptions,
	type WorkersOptions,
	type WorkerTaskDeclaration,
} from './declaration'

const DEFAULT_MAX_QUEUED_TASKS = 128
const DEFAULT_MAX_QUEUED_TASKS_PER_PLUGIN = 32
const DEFAULT_IDLE_TIMEOUT_MS = 30_000

type ResolvedWorkersConfig = Readonly<{
	maxThreads: number
	maxQueuedTasks: number
	maxQueuedTasksPerPlugin: number
	idleTimeoutMs: number
	worker?: WorkersOptions['worker']
}>

type TaskRoute = {
	url?: URL
	ready: Promise<void>
	failure?: Readonly<{ cause: unknown }>
}

type OwnerLease = {
	readonly owner: CoreContext
	readonly controller: AbortController
	readonly accepted: Set<Promise<unknown>>
	readonly settling: Set<Promise<void>>
	readonly queue: Set<ScheduledTask>
	queued: number
	active: boolean
	ready: boolean
}

type ScheduledTask = {
	readonly owner: OwnerLease
	filename?: string
	input?: unknown
	transferList?: ArrayBuffer[]
	prepare?: WorkerInputPreparation<unknown>
	inputOwnership?: 'snapshot' | 'borrowed'
	readonly signal: AbortSignal
	readonly settlement: 'result' | 'execution'
	readonly disposeSignal: () => void
	readonly resolve: (value: unknown) => void
	readonly reject: (reason: unknown) => void
	abortListener?: () => void
	state: 'resolving' | 'queued' | 'running' | 'settled'
}

type RootState = {
	readonly config: ResolvedWorkersConfig
	readonly owners: Map<CoreContext, OwnerLease>
	readonly readyOwners: Set<OwnerLease>
	pool?: WorkerThreadPool
	activeTasks: number
	queuedTasks: number
	lastOwner?: OwnerLease
	shuttingDown: boolean
}

type WorkerInputSnapshot = Readonly<{
	input: unknown
	transferList?: ArrayBuffer[]
}>

type PreparedWorkerInput = Readonly<{
	prepare: WorkerInputPreparation<unknown>
	inputOwnership: 'snapshot' | 'borrowed'
}>

const rootWorkerServices = new WeakMap<CoreContext, WorkerTaskService>()

/** @internal White-box test accessor for the root worker pool state. */
export function readWorkerTaskServiceForTest(root: CoreContext): WorkerTaskService | undefined {
	return rootWorkerServices.get(root)
}

export class WorkerTaskService {
	private readonly routes = new WeakMap<object, TaskRoute>()
	private state?: RootState
	private readonly shared: RootState

	constructor(
		public readonly ctx: CoreContext,
		config: WorkersOptions | undefined,
		shared?: RootState,
	) {
		pinOwnerContext(this, ctx)
		if (!shared) {
			this.state = {
				config: resolveWorkersConfig(config),
				owners: new Map(),
				readyOwners: new Set(),
				activeTasks: 0,
				queuedTasks: 0,
				shuttingDown: false,
			}
			rootWorkerServices.set(ctx, this)
			ctx.effects.defer(() => this.shutdownRoot(), {
				tag: 'WorkerTasks',
				phase: 'shutdown',
			})
		}
		this.shared = shared ?? this.state!
	}

	forOwner(owner: CoreContext): WorkerTaskService {
		return owner === this.ctx ? this : new WorkerTaskService(owner, undefined, this.shared)
	}

	/** Run a cloneable task within the host's shared worker-thread budget. */
	run<Input, Output>(
		declaration: WorkerTaskDeclaration<Input, Output>,
		input: Input,
		options: WorkerRunOptions = {},
	): Promise<Output> {
		if (!declaration || typeof declaration !== 'object') {
			return Promise.reject(
				new WorkerTaskError('task_unavailable', 'workers.run() requires a worker task declaration'),
			)
		}
		if (!options || typeof options !== 'object') {
			return Promise.reject(
				new WorkerTaskError('invalid_input', 'workers.run() options must be an object'),
			)
		}
		if (
			options.settlement !== undefined &&
			options.settlement !== 'result' &&
			options.settlement !== 'execution'
		) {
			return Promise.reject(
				new WorkerTaskError('invalid_input', 'Worker settlement must be result or execution'),
			)
		}
		if (
			options.inputOwnership !== undefined &&
			options.inputOwnership !== 'snapshot' &&
			options.inputOwnership !== 'borrowed'
		) {
			return Promise.reject(
				new WorkerTaskError(
					'invalid_input',
					'workers.run() inputOwnership must be snapshot or borrowed',
				),
			)
		}
		if (options.inputOwnership === 'borrowed' && options.transfer !== undefined) {
			return Promise.reject(
				new WorkerTaskError(
					'invalid_input',
					'workers.run() borrowed input cannot also transfer buffers',
				),
			)
		}
		let lease: OwnerLease
		let route: TaskRoute
		let state: RootState
		try {
			lease = this.ownerLease()
			state = this.rootState()
			if (options.signal?.aborted) throw abortReason(options.signal)
			route = this.taskRoute(declaration)
			if (route.failure) throw taskUnavailable(route.failure.cause)
			const mustWait = route.url === undefined || state.activeTasks >= state.config.maxThreads
			if (mustWait) this.assertQueueCapacity(state, lease)
		} catch (cause) {
			return Promise.reject(cause)
		}

		let snapshot: WorkerInputSnapshot
		try {
			snapshot = snapshotWorkerInput(input, options.transfer, options.inputOwnership ?? 'snapshot')
		} catch (cause) {
			return Promise.reject(invalidWorkerInput(cause))
		}
		const task = this.submit(
			state,
			lease,
			route,
			snapshot,
			options.signal,
			options.settlement ?? 'result',
		)
		lease.accepted.add(task)
		void task.then(
			() => lease.accepted.delete(task),
			() => lease.accepted.delete(task),
		)
		return task as Promise<Output>
	}

	/** Reserve bounded capacity before running cooperative host-side input preparation. */
	runPrepared<Input, Output>(
		declaration: WorkerTaskDeclaration<Input, Output>,
		prepare: WorkerInputPreparation<Input>,
		options: WorkerPreparedRunOptions = {},
	): Promise<Output> {
		if (!declaration || typeof declaration !== 'object') {
			return Promise.reject(
				new WorkerTaskError(
					'task_unavailable',
					'workers.runPrepared() requires a worker task declaration',
				),
			)
		}
		if (typeof prepare !== 'function') {
			return Promise.reject(
				new WorkerTaskError(
					'invalid_input',
					'workers.runPrepared() requires an input preparation function',
				),
			)
		}
		if (!options || typeof options !== 'object') {
			return Promise.reject(
				new WorkerTaskError('invalid_input', 'workers.runPrepared() options must be an object'),
			)
		}
		if (
			options.settlement !== undefined &&
			options.settlement !== 'result' &&
			options.settlement !== 'execution'
		) {
			return Promise.reject(
				new WorkerTaskError('invalid_input', 'Worker settlement must be result or execution'),
			)
		}
		if (
			options.inputOwnership !== undefined &&
			options.inputOwnership !== 'snapshot' &&
			options.inputOwnership !== 'borrowed'
		) {
			return Promise.reject(
				new WorkerTaskError(
					'invalid_input',
					'workers.runPrepared() inputOwnership must be snapshot or borrowed',
				),
			)
		}
		if ('transfer' in options) {
			return Promise.reject(
				new WorkerTaskError(
					'invalid_input',
					'workers.runPrepared() does not support transfer buffers',
				),
			)
		}

		let lease: OwnerLease
		let route: TaskRoute
		let state: RootState
		try {
			lease = this.ownerLease()
			state = this.rootState()
			if (options.signal?.aborted) throw abortReason(options.signal)
			route = this.taskRoute(declaration)
			if (route.failure) throw taskUnavailable(route.failure.cause)
			const mustWait = route.url === undefined || state.activeTasks >= state.config.maxThreads
			if (mustWait) this.assertQueueCapacity(state, lease)
		} catch (cause) {
			return Promise.reject(cause)
		}

		const source: PreparedWorkerInput = Object.freeze({
			prepare: prepare as WorkerInputPreparation<unknown>,
			inputOwnership: options.inputOwnership ?? 'snapshot',
		})
		const task = this.submit(
			state,
			lease,
			route,
			source,
			options.signal,
			options.settlement ?? 'result',
		)
		lease.accepted.add(task)
		void task.then(
			() => lease.accepted.delete(task),
			() => lease.accepted.delete(task),
		)
		return task as Promise<Output>
	}

	private taskRoute<Input, Output>(declaration: WorkerTaskDeclaration<Input, Output>): TaskRoute {
		const key = declaration as object
		const existing = this.routes.get(key)
		if (existing) return existing
		const route = {} as TaskRoute
		route.ready = this.ctx
			.service(NodeModules)
			.use(declaration as unknown as NodeModuleDeclaration, (url) => void (route.url = url))
			.catch((cause: unknown) => {
				route.failure = Object.freeze({ cause })
			})
		this.routes.set(key, route)
		return route
	}

	private ownerLease(): OwnerLease {
		const state = this.rootState()
		if (state.shuttingDown) {
			throw new WorkerTaskError('not_running', 'Worker task service is shutting down')
		}
		const owner = this.ctx.caller ?? this.ctx
		const existing = state.owners.get(owner)
		if (existing) {
			if (!existing.active) {
				throw new WorkerTaskError('not_running', 'Worker task owner has stopped')
			}
			return existing
		}
		const lease: OwnerLease = {
			owner,
			controller: new AbortController(),
			accepted: new Set(),
			settling: new Set(),
			queue: new Set(),
			queued: 0,
			active: true,
			ready: false,
		}
		state.owners.set(owner, lease)
		try {
			owner.effects.defer(() => this.closeOwner(state, lease), {
				tag: 'WorkerTaskOwner',
				phase: 'shutdown',
			})
		} catch (cause) {
			state.owners.delete(owner)
			lease.active = false
			throw new WorkerTaskError('not_running', 'Worker task owner is stopping', { cause })
		}
		return lease
	}

	private assertQueueCapacity(state: RootState, owner: OwnerLease): void {
		const availableExecutionSlots = Math.max(0, state.config.maxThreads - state.activeTasks)
		if (state.queuedTasks >= state.config.maxQueuedTasks + availableExecutionSlots) {
			throw new WorkerTaskError(
				'queue_full',
				`Worker task queue reached its ${state.config.maxQueuedTasks} task limit`,
			)
		}
		if (owner.queued >= state.config.maxQueuedTasksPerPlugin + availableExecutionSlots) {
			throw new WorkerTaskError(
				'owner_queue_full',
				`Plugin worker queue reached its ${state.config.maxQueuedTasksPerPlugin} task limit`,
			)
		}
	}

	private submit(
		state: RootState,
		owner: OwnerLease,
		route: TaskRoute,
		source: WorkerInputSnapshot | PreparedWorkerInput,
		signal: AbortSignal | undefined,
		settlement: 'result' | 'execution',
	): Promise<unknown> {
		if (!owner.active || state.shuttingDown) {
			return Promise.reject(new WorkerTaskError('not_running', 'Worker task owner has stopped'))
		}

		const linked = linkAbortSignals([owner.controller.signal, signal])
		if (linked.signal.aborted) {
			linked.dispose()
			return Promise.reject(abortReason(linked.signal))
		}
		return new Promise<unknown>((resolve, reject) => {
			const task: ScheduledTask = {
				owner,
				...('prepare' in source
					? { prepare: source.prepare, inputOwnership: source.inputOwnership }
					: {
							input: source.input,
							...(source.transferList === undefined ? {} : { transferList: source.transferList }),
						}),
				signal: linked.signal,
				settlement,
				disposeSignal: linked.dispose,
				resolve,
				reject,
				state: route.url === undefined ? 'resolving' : 'queued',
			}
			task.abortListener = () => this.cancelWaiting(state, task)
			linked.signal.addEventListener('abort', task.abortListener, { once: true })
			owner.queued++
			state.queuedTasks++
			if (route.url) {
				task.filename = fileURLToPath(route.url)
				owner.queue.add(task)
				this.enqueueReadyOwner(state, owner)
				this.drain(state)
				return
			}
			void route.ready.then((): undefined => {
				if (route.failure) {
					this.failResolvingTask(state, task, taskUnavailable(route.failure.cause))
					return undefined
				}
				this.activateResolvedTask(state, task, route)
				return undefined
			})
		})
	}

	private activateResolvedTask(state: RootState, task: ScheduledTask, route: TaskRoute): void {
		if (task.state !== 'resolving') return
		if (!route.url) {
			this.failResolvingTask(
				state,
				task,
				new WorkerTaskError(
					'task_unavailable',
					'Worker task artifact resolver completed without a module URL',
				),
			)
			return
		}
		task.filename = fileURLToPath(route.url)
		task.state = 'queued'
		task.owner.queue.add(task)
		this.enqueueReadyOwner(state, task.owner)
		this.drain(state)
	}

	private failResolvingTask(state: RootState, task: ScheduledTask, error: unknown): void {
		if (task.state !== 'resolving') return
		task.owner.queued--
		state.queuedTasks--
		this.settle(task, error)
		this.drain(state)
	}

	private drain(state: RootState): void {
		while (
			!state.shuttingDown &&
			state.activeTasks < state.config.maxThreads &&
			state.queuedTasks > 0
		) {
			const owner = this.nextReadyOwner(state)
			if (!owner) return
			const task = this.dequeueTask(owner)
			if (!task || task.state !== 'queued') {
				continue
			}
			owner.queued--
			state.queuedTasks--
			if (owner.queue.size > 0) this.enqueueReadyOwner(state, owner)
			this.dispatch(state, task)
		}
	}

	private nextReadyOwner(state: RootState): OwnerLease | undefined {
		while (state.readyOwners.size > 0) {
			let owner = firstSetValue(state.readyOwners)!
			this.removeReadyOwner(state, owner)
			if (
				owner === state.lastOwner &&
				state.readyOwners.size > 0 &&
				owner.active &&
				owner.queue.size > 0
			) {
				this.enqueueReadyOwner(state, owner)
				owner = firstSetValue(state.readyOwners)!
				this.removeReadyOwner(state, owner)
			}
			if (owner.active && owner.queue.size > 0) return owner
		}
		return undefined
	}

	private dispatch(state: RootState, task: ScheduledTask): void {
		task.state = 'running'
		state.activeTasks++
		state.lastOwner = task.owner
		if (task.prepare) {
			void this.prepareAndRun(state, task)
			return
		}
		this.runInPool(state, task)
	}

	private async prepareAndRun(state: RootState, task: ScheduledTask): Promise<void> {
		const prepare = task.prepare!
		const inputOwnership = task.inputOwnership!
		let prepared: unknown
		try {
			prepared = await prepare(task.signal)
			if (task.signal.aborted) throw abortReason(task.signal)
		} catch (cause) {
			this.failRunning(state, task, task.signal.aborted ? abortReason(task.signal) : cause)
			return
		}
		let snapshot: WorkerInputSnapshot
		try {
			snapshot = snapshotWorkerInput(prepared, undefined, inputOwnership)
		} catch (cause) {
			this.failRunning(state, task, invalidWorkerInput(cause))
			return
		}
		task.prepare = undefined
		task.inputOwnership = undefined
		task.input = snapshot.input
		this.runInPool(state, task)
	}

	private runInPool(state: RootState, task: ScheduledTask): void {
		let execution: ReturnType<WorkerThreadPool['run']>
		try {
			const pool = (state.pool ??= createPool(state.config))
			execution = pool.run(task.filename!, task.input, task.transferList, task.signal)
			task.input = undefined
			task.transferList = undefined
			task.filename = undefined
		} catch (cause) {
			this.settle(task, workerExecutionError(cause))
			state.activeTasks--
			this.drain(state)
			return
		}
		// Attach both handlers immediately: abort can reject the result before resource exit.
		const outcome = execution.result.then(
			(value) => ({ ok: true as const, value }),
			(cause: unknown) => ({ ok: false as const, cause }),
		)
		const publication =
			task.settlement === 'execution'
				? Promise.all([outcome, execution.settled]).then(([result]) => result)
				: outcome
		void publication.then(
			(result): undefined => {
				if (result.ok === true) this.settle(task, undefined, result.value)
				else
					this.settle(
						task,
						task.signal.aborted ? abortReason(task.signal) : workerExecutionError(result.cause),
					)
				return undefined
			},
			(cause: unknown): void => this.settle(task, workerSettlementError(task, cause)),
		)
		let resourceSettlement!: Promise<void>
		resourceSettlement = execution.settled
			.then(
				(): void => undefined,
				(cause: unknown): never => {
					this.settle(task, workerSettlementError(task, cause))
					throw cause
				},
			)
			.finally(() => {
				task.owner.settling.delete(resourceSettlement)
				state.activeTasks--
				this.drain(state)
			})
		task.owner.settling.add(resourceSettlement)
		void resourceSettlement.catch((): undefined => undefined)
	}

	private failRunning(state: RootState, task: ScheduledTask, error: unknown): void {
		state.activeTasks--
		this.settle(task, error)
		this.drain(state)
	}

	private cancelWaiting(state: RootState, task: ScheduledTask): void {
		if (task.state !== 'resolving' && task.state !== 'queued') return
		if (task.state === 'queued') task.owner.queue.delete(task)
		task.owner.queued--
		state.queuedTasks--
		if (task.owner.queue.size === 0) this.removeReadyOwner(state, task.owner)
		this.settle(task, abortReason(task.signal))
		this.drain(state)
	}

	private removeReadyOwner(state: RootState, owner: OwnerLease): void {
		if (!owner.ready) return
		state.readyOwners.delete(owner)
		owner.ready = false
	}

	private enqueueReadyOwner(state: RootState, owner: OwnerLease): void {
		if (owner.ready || !owner.active || owner.queue.size === 0) return
		owner.ready = true
		state.readyOwners.add(owner)
	}

	private dequeueTask(owner: OwnerLease): ScheduledTask | undefined {
		const task = firstSetValue(owner.queue)
		if (!task) return undefined
		owner.queue.delete(task)
		return task
	}

	private settle(task: ScheduledTask, error?: unknown, value?: unknown): void {
		if (task.state === 'settled') return
		task.state = 'settled'
		if (task.abortListener) task.signal.removeEventListener('abort', task.abortListener)
		task.disposeSignal()
		task.input = undefined
		task.transferList = undefined
		task.prepare = undefined
		task.inputOwnership = undefined
		task.filename = undefined
		if (error === undefined) task.resolve(value)
		else task.reject(error)
	}

	private async closeOwner(state: RootState, lease: OwnerLease): Promise<void> {
		if (!lease.active) return
		lease.active = false
		lease.controller.abort(
			new WorkerTaskError('not_running', 'Worker task owner stopped before work completed'),
		)
		this.removeReadyOwner(state, lease)
		lease.queue.clear()
		await Promise.allSettled(lease.accepted)
		await Promise.allSettled(lease.settling)
		state.owners.delete(lease.owner)
	}

	private rootState(): RootState {
		return this.shared
	}

	private async shutdownRoot(): Promise<void> {
		const state = this.state
		if (!state || state.shuttingDown) return
		state.shuttingDown = true
		for (const lease of state.owners.values()) {
			if (!lease.active) continue
			lease.active = false
			lease.controller.abort(
				new WorkerTaskError('not_running', 'Worker task root is shutting down'),
			)
		}
		const accepted: Promise<unknown>[] = []
		const settling: Promise<void>[] = []
		for (const lease of state.owners.values()) {
			for (const task of lease.accepted) accepted.push(task)
			for (const task of lease.settling) settling.push(task)
		}
		await Promise.allSettled(accepted)
		await Promise.allSettled(settling)
		state.owners.clear()
		state.readyOwners.clear()
		await state.pool?.destroy()
		state.pool = undefined
	}
}

function firstSetValue<T>(values: ReadonlySet<T>): T | undefined {
	return values.values().next().value
}

function createPool(config: ResolvedWorkersConfig): WorkerThreadPool {
	return new WorkerThreadPool({
		maxThreads: config.maxThreads,
		idleTimeoutMs: config.idleTimeoutMs,
		worker: config.worker,
	})
}

function snapshotWorkerInput(
	input: unknown,
	transfer: readonly ArrayBuffer[] | undefined,
	inputOwnership: 'snapshot' | 'borrowed',
): WorkerInputSnapshot {
	if (inputOwnership === 'borrowed') return Object.freeze({ input })
	if (transfer === undefined) return Object.freeze({ input: structuredClone(input) })
	if (!Array.isArray(transfer)) throw new TypeError('workers.run() transfer must be an array')
	const transferList = [...transfer]
	const unique = new Set<ArrayBuffer>()
	for (const buffer of transferList) {
		if (!(buffer instanceof ArrayBuffer)) {
			throw new TypeError('workers.run() transfer accepts only ArrayBuffer values')
		}
		if (unique.has(buffer)) {
			throw new TypeError('workers.run() transfer must not contain duplicate ArrayBuffers')
		}
		unique.add(buffer)
	}
	if (transferList.length === 0) return Object.freeze({ input: structuredClone(input) })
	const snapshot = structuredClone(
		{ input, transferList },
		{ transfer: transferList },
	) as Readonly<{ input: unknown; transferList: ArrayBuffer[] }>
	return Object.freeze({ input: snapshot.input, transferList: snapshot.transferList })
}

function invalidWorkerInput(cause: unknown): WorkerTaskError {
	return new WorkerTaskError(
		'invalid_input',
		'Worker task input must be compatible with structured clone and its transfer list',
		{ cause },
	)
}

function taskUnavailable(cause: unknown): WorkerTaskError {
	return cause instanceof WorkerTaskError
		? cause
		: new WorkerTaskError('task_unavailable', 'Worker task artifact is unavailable', { cause })
}

function workerSettlementError(task: ScheduledTask, cause: unknown): WorkerTaskError {
	return task.settlement === 'execution'
		? new WorkerTaskError(
				'execution_unsettled',
				'Worker exit could not be confirmed; retain resources used by this execution',
				{ cause },
			)
		: workerExecutionError(cause)
}

function workerExecutionError(cause: unknown): WorkerTaskError {
	return isDataCloneError(cause)
		? invalidWorkerInput(cause)
		: new WorkerTaskError('task_failed', 'Worker task failed', { cause })
}

function isDataCloneError(cause: unknown): boolean {
	return cause instanceof DOMException
		? cause.name === 'DataCloneError'
		: Boolean(
				cause &&
				typeof cause === 'object' &&
				(cause as { name?: unknown }).name === 'DataCloneError',
			)
}

function resolveWorkersConfig(input: WorkersOptions | undefined): ResolvedWorkersConfig {
	const parallelism =
		(typeof availableParallelism === 'function' ? availableParallelism() : cpus().length) || 1
	const defaults = Math.max(1, Math.min(4, parallelism - 1 || 1))
	return Object.freeze({
		worker: input?.worker,
		maxThreads: boundedInteger(input?.maxThreads, defaults, 1, 256, 'maxThreads'),
		maxQueuedTasks: boundedInteger(
			input?.maxQueuedTasks,
			DEFAULT_MAX_QUEUED_TASKS,
			1,
			1_000_000,
			'maxQueuedTasks',
		),
		maxQueuedTasksPerPlugin: boundedInteger(
			input?.maxQueuedTasksPerPlugin,
			DEFAULT_MAX_QUEUED_TASKS_PER_PLUGIN,
			1,
			1_000_000,
			'maxQueuedTasksPerPlugin',
		),
		idleTimeoutMs: boundedInteger(
			input?.idleTimeoutMs,
			DEFAULT_IDLE_TIMEOUT_MS,
			0,
			3_600_000,
			'idleTimeoutMs',
		),
	})
}

function boundedInteger(
	value: number | undefined,
	fallback: number,
	minimum: number,
	maximum: number,
	name: string,
): number {
	const resolved = value ?? fallback
	if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
		throw new RangeError(
			`[pluxel/runtime] workers.${name} must be an integer from ${minimum} through ${maximum}`,
		)
	}
	return resolved
}

function linkAbortSignals(signals: readonly (AbortSignal | undefined)[]): Readonly<{
	signal: AbortSignal
	dispose(): void
}> {
	const controller = new AbortController()
	const listeners: Array<Readonly<{ signal: AbortSignal; listener: () => void }>> = []
	for (const signal of signals) {
		if (!signal) continue
		if (signal.aborted) {
			controller.abort(signal.reason)
			break
		}
		const listener = () => controller.abort(signal.reason)
		signal.addEventListener('abort', listener, { once: true })
		listeners.push({ signal, listener })
	}
	return {
		signal: controller.signal,
		dispose() {
			for (const { signal, listener } of listeners) signal.removeEventListener('abort', listener)
		},
	}
}

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error
		? signal.reason
		: new DOMException('Worker task aborted', 'AbortError')
}
