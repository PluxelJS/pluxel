import type { WorkerOptions } from 'node:worker_threads'
import { createNodeModuleDeclaration, type NodeModuleInput } from '../node/declaration'

export type WorkerTaskInput = NodeModuleInput

declare const workerTaskBrand: unique symbol

/** A separately-built Node worker entry whose default export handles one cloneable input value. */
export type WorkerTaskDeclaration<Input = unknown, Output = unknown> = Readonly<{
	[workerTaskBrand]: (input: Input) => Output
}>

/** The default export contract implemented by a declared worker entry. */
export type WorkerTaskHandler<Input, Output> = (input: Input) => Output | Promise<Output>

export type WorkerTaskErrorCode =
	| 'not_running'
	| 'queue_full'
	| 'owner_queue_full'
	| 'invalid_input'
	| 'task_unavailable'
	| 'task_failed'
	| 'execution_unsettled'

/** Stable failure raised by shared worker admission, artifact resolution, or execution. */
export class WorkerTaskError extends Error {
	override readonly name = 'WorkerTaskError'

	constructor(
		readonly code: WorkerTaskErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options)
	}
}

type WorkerSettlementOptions = Readonly<{
	/** Wait for worker exit/reuse before settling; execution_unsettled means exit could not be confirmed. @defaultValue 'result' */
	settlement?: 'result' | 'execution'
}>

export type WorkerRunOptions = WorkerSettlementOptions &
	(
		| Readonly<{
				/** Cancels queued work or terminates the worker executing this task. */
				signal?: AbortSignal
				/** Snapshots the complete input after capacity preflight and before task submission. @defaultValue 'snapshot' */
				inputOwnership?: 'snapshot'
				/**
				 * Moves these input `ArrayBuffer`s into the task snapshot instead of copying their bytes.
				 * Accepted buffers are detached synchronously and ownership is not restored when later work fails.
				 */
				transfer?: readonly ArrayBuffer[]
		  }>
		| Readonly<{
				/** Cancels queued work or terminates the worker executing this task. */
				signal?: AbortSignal
				/**
				 * Retains the caller input until dispatch and performs only the worker transport clone. The
				 * caller must not mutate the complete input graph until the returned promise settles.
				 */
				inputOwnership: 'borrowed'
				transfer?: never
		  }>
	)

/** Options for host-side input preparation that begins only after a worker execution slot is reserved. */
export type WorkerPreparedRunOptions = WorkerSettlementOptions &
	Readonly<{
		/** Cancels queue waiting, host preparation, or worker execution. */
		signal?: AbortSignal
		/** Snapshots the prepared value before transport; borrowed skips that extra clone. @defaultValue 'snapshot' */
		inputOwnership?: 'snapshot' | 'borrowed'
	}>

/** Creates one task input after bounded worker admission. Errors remain in the caller domain. */
export type WorkerInputPreparation<Input> = (signal: AbortSignal) => Input | Promise<Input>

export type WorkersOptions = Readonly<{
	/** Shared root concurrent worker-task execution slots. Defaults to min(4, available CPUs minus one). */
	maxThreads?: number
	/** Waiting jobs across all plugin owners. Running jobs do not count. @defaultValue 128 */
	maxQueuedTasks?: number
	/** Waiting jobs owned by one plugin Context. @defaultValue 32 */
	maxQueuedTasksPerPlugin?: number
	/** Retires idle threads and their loaded module caches. @defaultValue 30000 */
	idleTimeoutMs?: number
	/**
	 * Native thread options, snapshotted when workers() is called. Shared by all task threads;
	 * not persisted. workerData retains its native value until Node clones it for each thread.
	 * Pluxel owns the entry/message protocol, transfer and inherited stdio.
	 */
	worker?: Omit<WorkerOptions, 'eval' | 'transferList' | 'stdin' | 'stdout' | 'stderr'>
}>

/** Declare a module-level worker task for `ctx.service(Workers).run()`. */
export function defineWorkerTask<Input, Output>(
	input: WorkerTaskInput,
): WorkerTaskDeclaration<Input, Output> {
	return createNodeModuleDeclaration(
		input,
		arguments[1],
		'defineWorkerTask',
	) as unknown as WorkerTaskDeclaration<Input, Output>
}
