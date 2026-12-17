import { nodeModules } from '@pluxel/services/node'
import {
	workers,
	type WorkersOptions,
	Workers,
	defineWorkerTask,
	type WorkerTaskError,
} from '@pluxel/services/workers'
import { NodeModuleHost } from '../../src/node/token'
import { readWorkerTaskServiceForTest } from '../../src/workers/service'

import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
	createServiceInternalTestHarness,
	type ServiceInternalTestHarness,
} from '@pluxel/services/internal/test'
import { BasePlugin, Plugin } from '@pluxel/core/internal/test'

type TaskInput = Readonly<{ label: string; delay: number }>
type TaskOutput = Readonly<{
	label: string
	threadId: number
	started: number
	ended: number
}>

type TransferTaskInput = Readonly<{ bytes: Uint8Array }>
type TransferTaskOutput = Readonly<{
	byteLength: number
	first: number
	last: number
	threadId: number
}>

const artifactKey = 'worker-task'
const declaration = Reflect.apply(defineWorkerTask, undefined, [
	{ moduleUrl: import.meta.url, entry: './fixtures/worker-task.mjs' },
	artifactKey,
]) as ReturnType<typeof defineWorkerTask<TaskInput, TaskOutput>>
const transferDeclaration = Reflect.apply(defineWorkerTask, undefined, [
	{ moduleUrl: import.meta.url, entry: './fixtures/worker-transfer.mjs' },
	'worker-transfer',
]) as ReturnType<typeof defineWorkerTask<TransferTaskInput, TransferTaskOutput>>
const artifactRoot = fileURLToPath(new URL('./fixtures/', import.meta.url))

@Plugin()
class WorkerTaskConsumerA extends BasePlugin {
	workerView() {
		return this.ctx.service(Workers)
	}

	run(input: TaskInput, signal?: AbortSignal): Promise<TaskOutput> {
		return this.ctx.service(Workers).run(declaration, input, { signal })
	}

	borrow(input: TaskInput): Promise<TaskOutput> {
		return this.ctx.service(Workers).run(declaration, input, { inputOwnership: 'borrowed' })
	}

	prepare(
		prepare: (signal: AbortSignal) => TaskInput | Promise<TaskInput>,
		signal?: AbortSignal,
	): Promise<TaskOutput> {
		return this.ctx.service(Workers).runPrepared(declaration, prepare, {
			signal,
			inputOwnership: 'borrowed',
		})
	}

	prepareWithTransfer(): Promise<TaskOutput> {
		return this.ctx
			.service(Workers)
			.runPrepared(declaration, async () => ({ label: 'invalid', delay: 0 }), {
				transfer: [],
			} as never)
	}

	transfer(
		input: TransferTaskInput,
		transfer: readonly ArrayBuffer[],
	): Promise<TransferTaskOutput> {
		return this.ctx.service(Workers).run(transferDeclaration, input, { transfer })
	}
}

@Plugin()
class WorkerTaskConsumerB extends BasePlugin {
	workerView() {
		return this.ctx.service(Workers)
	}

	run(input: TaskInput): Promise<TaskOutput> {
		return this.ctx.service(Workers).run(declaration, input)
	}
}

async function createWorkerHost(workerOptions: WorkersOptions = {}) {
	return await createServiceInternalTestHarness({
		workbench: false,
		services: [nodeModules({ root: artifactRoot }), workers(workerOptions)],
	})
}

async function resetWorkerHost(host: ServiceInternalTestHarness): Promise<void> {
	const plugins = host.plugins()
	if (plugins.length === 0) return
	host.remove(plugins)
	await host.commit()
}

type WorkerTaskRootStateProbe = {
	activeTasks: number
	queuedTasks: number
	pool: {
		slots: Set<{ worker: { terminate(): Promise<number> } }>
	}
}

function holdCurrentWorkerTermination(host: ServiceInternalTestHarness): Readonly<{
	state: WorkerTaskRootStateProbe
	terminating: Promise<void>
	release(): void
}> {
	const state = (
		readWorkerTaskServiceForTest(host.ctx) as unknown as { state: WorkerTaskRootStateProbe }
	).state
	const worker = [...state.pool.slots][0]!.worker
	const terminate = worker.terminate.bind(worker)
	const terminating = Promise.withResolvers<void>()
	const gate = Promise.withResolvers<void>()
	worker.terminate = async () => {
		terminating.resolve()
		await gate.promise
		return terminate()
	}
	return { state, terminating: terminating.promise, release: gate.resolve }
}

describe('WorkerTaskService', () => {
	let workerHost: ServiceInternalTestHarness

	beforeAll(async () => {
		workerHost = await createWorkerHost({ maxThreads: 1 })
	})

	afterAll(() => workerHost.dispose())

	it('creates cold owner views per consumer while sharing one root coordinator', async () => {
		await using host = await createWorkerHost({ maxThreads: 1 })

		host.add([WorkerTaskConsumerA, WorkerTaskConsumerB])
		host.cfg(WorkerTaskConsumerA).setAutoStart(true)
		host.start(WorkerTaskConsumerA)
		host.cfg(WorkerTaskConsumerB).setAutoStart(true)
		host.start(WorkerTaskConsumerB)
		await host.commit()

		// @ts-expect-error Workers is owner-only and unavailable on RootContext.
		expect(() => host.ctx.service(Workers)).toThrow(
			expect.objectContaining({ code: 'context_service_access_denied' }),
		)
		expect(readWorkerTaskServiceForTest(host.ctx)).toBeUndefined()
		const a = host.require(WorkerTaskConsumerA)
		const b = host.require(WorkerTaskConsumerB)
		const aView = a.workerView()
		const bView = b.workerView()
		const rootBackend = readWorkerTaskServiceForTest(host.ctx)

		expect(aView).not.toBe(bView)
		expect(a.workerView()).toBe(aView)
		expect(b.workerView()).toBe(bView)
		expect('ctx' in aView).toBe(false)
		expect('ctx' in bView).toBe(false)
		expect(rootBackend).toBeDefined()
		expect((rootBackend as unknown as { state?: { pool?: unknown } }).state?.pool).toBeUndefined()
	})

	it('lazily runs cloneable task data in a worker thread', async () => {
		await using host = await createWorkerHost({ maxThreads: 1 })

		expect(readWorkerTaskServiceForTest(host.ctx)).toBeUndefined()
		host.add(WorkerTaskConsumerA)
		host.cfg(WorkerTaskConsumerA).setAutoStart(true)
		host.start(WorkerTaskConsumerA)
		await host.commit()

		const result = await host.require(WorkerTaskConsumerA).run({ label: 'worker', delay: 0 })
		expect(result.label).toBe('worker')
		expect(result.threadId).toBeGreaterThan(0)
		const rootWorkers = readWorkerTaskServiceForTest(host.ctx) as unknown as {
			state?: { pool?: unknown }
		}
		expect(rootWorkers.state?.pool).toBeDefined()
		await expect(
			host.require(WorkerTaskConsumerA).run({
				label: 'bad',
				delay: (() => 0) as unknown as number,
			}),
		).rejects.toMatchObject<Partial<WorkerTaskError>>({ code: 'invalid_input' })
	})

	it('moves explicitly transferred buffers without changing the shared pool contract', async () => {
		const host = workerHost
		try {
			host.add(WorkerTaskConsumerA)
			host.cfg(WorkerTaskConsumerA).setAutoStart(true)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			const bytes = new Uint8Array(64 * 1024)
			bytes[0] = 17
			bytes[bytes.byteLength - 1] = 29
			const buffer = bytes.buffer
			const result = host.require(WorkerTaskConsumerA).transfer({ bytes }, [buffer])

			expect(buffer.byteLength).toBe(0)
			await expect(result).resolves.toMatchObject({
				byteLength: 64 * 1024,
				first: 17,
				last: 29,
				threadId: expect.any(Number),
			})
		} finally {
			await resetWorkerHost(host)
		}
	})

	it('distinguishes admission snapshots from explicitly borrowed input', async () => {
		await using host = await createWorkerHost({ maxThreads: 1 })

		host.add(WorkerTaskConsumerA)
		host.cfg(WorkerTaskConsumerA).setAutoStart(true)
		host.start(WorkerTaskConsumerA)
		await host.commit()
		const consumer = host.require(WorkerTaskConsumerA)
		const occupied = consumer.run({ label: 'occupied', delay: 50 })
		const snapshotInput = { label: 'snapshot', delay: 0 }
		const borrowedInput = { label: 'borrowed', delay: 0 }
		const snapshot = consumer.run(snapshotInput)
		const borrowed = consumer.borrow(borrowedInput)
		snapshotInput.label = 'mutated snapshot'
		borrowedInput.label = 'mutated borrowed'

		await occupied
		await expect(snapshot).resolves.toMatchObject({ label: 'snapshot' })
		await expect(borrowed).resolves.toMatchObject({ label: 'mutated borrowed' })
	})

	it('rejects transfer ownership on deferred input preparation', async () => {
		await using host = await createWorkerHost()

		host.add(WorkerTaskConsumerA)
		host.cfg(WorkerTaskConsumerA).setAutoStart(true)
		host.start(WorkerTaskConsumerA)
		await host.commit()
		await expect(host.require(WorkerTaskConsumerA).prepareWithTransfer()).rejects.toMatchObject<
			Partial<WorkerTaskError>
		>({ code: 'invalid_input' })
	})

	it('validates transfer ownership before detaching caller buffers', async () => {
		const host = workerHost
		try {
			host.add(WorkerTaskConsumerA)
			host.cfg(WorkerTaskConsumerA).setAutoStart(true)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			const bytes = new Uint8Array(16)
			const buffer = bytes.buffer

			await expect(
				host.require(WorkerTaskConsumerA).transfer({ bytes }, [buffer, buffer]),
			).rejects.toMatchObject<Partial<WorkerTaskError>>({ code: 'invalid_input' })
			expect(buffer.byteLength).toBe(16)
		} finally {
			await resetWorkerHost(host)
		}
	})

	it('shares one budget and dispatches queued owners round-robin', async () => {
		const host = workerHost
		try {
			host.add([WorkerTaskConsumerA, WorkerTaskConsumerB])
			host.cfg(WorkerTaskConsumerA).setAutoStart(true)
			host.start(WorkerTaskConsumerA)
			host.cfg(WorkerTaskConsumerB).setAutoStart(true)
			host.start(WorkerTaskConsumerB)
			await host.commit()
			const a = host.require(WorkerTaskConsumerA)
			const b = host.require(WorkerTaskConsumerB)
			// Resolve both owner-local artifact routes before exercising scheduler fairness.
			// Artifact readiness is intentionally independent and has no submission-order contract.
			await Promise.all([
				a.run({ label: 'warm-a', delay: 0 }),
				b.run({ label: 'warm-b', delay: 0 }),
			])
			const completed: string[] = []
			const first = a.run({ label: 'a1', delay: 20 }).then((result) => {
				completed.push(result.label)
				return result
			})
			const secondA = a.run({ label: 'a2', delay: 0 }).then((result) => {
				completed.push(result.label)
				return result
			})
			const firstB = b.run({ label: 'b1', delay: 0 }).then((result) => {
				completed.push(result.label)
				return result
			})

			const results = await Promise.all([first, secondA, firstB])
			expect(completed).toEqual(['a1', 'b1', 'a2'])
			expect(new Set(results.map((result) => result.threadId)).size).toBe(1)
		} finally {
			await resetWorkerHost(host)
		}
	})

	it('snapshots queued inputs synchronously before callers can mutate them', async () => {
		const host = workerHost
		try {
			host.add(WorkerTaskConsumerA)
			host.cfg(WorkerTaskConsumerA).setAutoStart(true)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			const consumer = host.require(WorkerTaskConsumerA)
			const running = consumer.run({ label: 'running', delay: 20 })
			const queuedInput = { label: 'snapshot', delay: 0 }
			const queued = consumer.run(queuedInput)
			queuedInput.label = 'mutated'

			await running
			await expect(queued).resolves.toMatchObject({ label: 'snapshot' })
		} finally {
			await resetWorkerHost(host)
		}
	})

	it('bounds tasks while their shared artifact route is still resolving', async () => {
		const host = await createWorkerHost({
			maxThreads: 1,
			maxQueuedTasks: 1,
			maxQueuedTasksPerPlugin: 8,
		})
		let releaseRoute!: () => void
		const routeGate = new Promise<void>((resolve) => void (releaseRoute = resolve))
		const detach = host.ctx.service(NodeModuleHost).attachSourceBinder(async () => {
			await routeGate
			return {
				url: new URL('./fixtures/worker-task.mjs', import.meta.url),
				dispose: (): undefined => undefined,
			}
		})
		try {
			host.add(WorkerTaskConsumerA)
			host.cfg(WorkerTaskConsumerA).setAutoStart(true)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			const consumer = host.require(WorkerTaskConsumerA)
			const reserved = consumer.run({ label: 'reserved', delay: 0 })
			const queued = consumer.run({ label: 'queued', delay: 0 })

			await expect(consumer.run({ label: 'rejected', delay: 0 })).rejects.toMatchObject<
				Partial<WorkerTaskError>
			>({ code: 'queue_full' })
			releaseRoute()
			await expect(Promise.all([reserved, queued])).resolves.toHaveLength(2)
		} finally {
			releaseRoute()
			detach()
			await host.dispose()
		}
	})

	it('bounds each owner queue independently', async () => {
		await using host = await createWorkerHost({
			maxThreads: 1,
			maxQueuedTasks: 8,
			maxQueuedTasksPerPlugin: 1,
		})

		host.add(WorkerTaskConsumerA)
		host.cfg(WorkerTaskConsumerA).setAutoStart(true)
		host.start(WorkerTaskConsumerA)
		await host.commit()
		const consumer = host.require(WorkerTaskConsumerA)
		const running = consumer.run({ label: 'running', delay: 20 })
		const queued = consumer.run({ label: 'queued', delay: 0 })
		await expect(consumer.run({ label: 'rejected', delay: 0 })).rejects.toMatchObject<
			Partial<WorkerTaskError>
		>({ code: 'owner_queue_full' })
		await Promise.all([running, queued])
	})

	it('bounds the root queue across different plugin owners', async () => {
		await using host = await createWorkerHost({
			maxThreads: 1,
			maxQueuedTasks: 1,
			maxQueuedTasksPerPlugin: 8,
		})

		host.add([WorkerTaskConsumerA, WorkerTaskConsumerB])
		host.cfg(WorkerTaskConsumerA).setAutoStart(true)
		host.start(WorkerTaskConsumerA)
		host.cfg(WorkerTaskConsumerB).setAutoStart(true)
		host.start(WorkerTaskConsumerB)
		await host.commit()
		const a = host.require(WorkerTaskConsumerA)
		const b = host.require(WorkerTaskConsumerB)
		const running = a.run({ label: 'running', delay: 20 })
		const queued = a.run({ label: 'queued', delay: 0 })
		await expect(b.run({ label: 'rejected', delay: 0 })).rejects.toMatchObject<
			Partial<WorkerTaskError>
		>({ code: 'queue_full' })
		const bytes = new Uint8Array(16)
		await expect(a.transfer({ bytes }, [bytes.buffer as ArrayBuffer])).rejects.toMatchObject<
			Partial<WorkerTaskError>
		>({ code: 'queue_full' })
		expect(bytes.byteLength).toBe(16)
		await Promise.all([running, queued])
	})

	it('starts deferred input preparation only after fair queue admission and dispatch', async () => {
		await using host = await createWorkerHost({
			maxThreads: 1,
			maxQueuedTasks: 1,
			maxQueuedTasksPerPlugin: 8,
		})

		host.add(WorkerTaskConsumerA)
		host.cfg(WorkerTaskConsumerA).setAutoStart(true)
		host.start(WorkerTaskConsumerA)
		await host.commit()
		const consumer = host.require(WorkerTaskConsumerA)
		await consumer.run({ label: 'warm', delay: 0 })
		const running = consumer.run({ label: 'running', delay: 30 })
		let preparations = 0
		const prepared = consumer.prepare(async (signal) => {
			preparations += 1
			signal.throwIfAborted()
			return { label: 'prepared', delay: 0 }
		})
		await expect(
			consumer.prepare(async () => {
				preparations += 1
				return { label: 'rejected', delay: 0 }
			}),
		).rejects.toMatchObject<Partial<WorkerTaskError>>({ code: 'queue_full' })

		await Promise.resolve()
		expect(preparations).toBe(0)
		await running
		await expect(prepared).resolves.toMatchObject({ label: 'prepared' })
		expect(preparations).toBe(1)
	})

	it('aborts active deferred preparation and drains it when the owner stops', async () => {
		await using host = await createWorkerHost({ maxThreads: 1 })

		host.add(WorkerTaskConsumerA)
		host.cfg(WorkerTaskConsumerA).setAutoStart(true)
		host.start(WorkerTaskConsumerA)
		await host.commit()
		let entered!: () => void
		const prepared = new Promise<void>((resolve) => {
			entered = resolve
		})
		const task = host.require(WorkerTaskConsumerA).prepare(async (signal) => {
			entered()
			await new Promise<never>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true })
			})
			return { label: 'unreachable', delay: 0 }
		})
		await prepared

		host.remove(WorkerTaskConsumerA)
		await host.commit()
		await expect(task).rejects.toMatchObject<Partial<WorkerTaskError>>({ code: 'not_running' })
	})

	it('removes a cancelled queue slot so the owner can submit again', async () => {
		const host = workerHost
		try {
			host.add(WorkerTaskConsumerA)
			host.cfg(WorkerTaskConsumerA).setAutoStart(true)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			const consumer = host.require(WorkerTaskConsumerA)
			const running = consumer.run({ label: 'running', delay: 20 })
			const controller = new AbortController()
			const reason = new Error('cancel queued')
			const cancelled = consumer.run({ label: 'cancelled', delay: 0 }, controller.signal)
			controller.abort(reason)
			await expect(cancelled).rejects.toBe(reason)
			await running
			await expect(consumer.run({ label: 'next', delay: 0 })).resolves.toMatchObject({
				label: 'next',
			})
		} finally {
			await resetWorkerHost(host)
		}
	})

	it('retains an active slot until the aborted worker has actually terminated', async () => {
		const host = workerHost
		let releaseTermination = (): void => undefined
		try {
			host.add(WorkerTaskConsumerA)
			host.cfg(WorkerTaskConsumerA).setAutoStart(true)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			const consumer = host.require(WorkerTaskConsumerA)
			await consumer.run({ label: 'warm', delay: 0 })
			const held = holdCurrentWorkerTermination(host)
			releaseTermination = held.release
			const controller = new AbortController()
			const reason = new Error('cancel active')
			const active = consumer.run({ label: 'active', delay: 10_000 }, controller.signal)
			controller.abort(reason)

			await expect(active).rejects.toBe(reason)
			let nextSettled = false
			const next = consumer
				.run({ label: 'after-termination', delay: 0 })
				.finally(() => void (nextSettled = true))
			await Promise.resolve()
			expect(nextSettled).toBe(false)
			expect(held.state.activeTasks).toBe(1)
			expect(held.state.queuedTasks).toBe(1)

			releaseTermination()
			await expect(next).resolves.toMatchObject({
				label: 'after-termination',
			})
		} finally {
			releaseTermination()
			await resetWorkerHost(host)
		}
	})

	it.each(['run', 'runPrepared'] as const)(
		'fences %s cancellation until worker exit when execution settlement is requested',
		async (method) => {
			const host = workerHost
			let releaseTermination = (): void => undefined
			try {
				host.add(WorkerTaskConsumerA)
				host.start(WorkerTaskConsumerA)
				await host.commit()
				const view = host.require(WorkerTaskConsumerA).workerView()
				await view.run(declaration, { label: 'warm', delay: 0 })
				const held = holdCurrentWorkerTermination(host)
				releaseTermination = held.release
				const controller = new AbortController()
				const reason = new Error('cancel resource owner')
				let settled = false
				const options = { signal: controller.signal, settlement: 'execution' as const }
				const input = { label: 'resource', delay: 10_000 }
				const operation =
					method === 'run'
						? view.run(declaration, input, options)
						: view.runPrepared(declaration, () => input, options)
				const observed = operation.then(
					(value) => {
						settled = true
						return value
					},
					(error: unknown) => {
						settled = true
						return error
					},
				)
				// runPrepared dispatches after its preparation promise resolves.
				await new Promise((resolve) => setImmediate(resolve))
				controller.abort(reason)
				await new Promise((resolve) => setImmediate(resolve))
				expect(settled).toBe(false)
				expect(held.state.activeTasks).toBe(1)
				releaseTermination()
				expect(await observed).toBe(reason)
			} finally {
				releaseTermination()
				await resetWorkerHost(host)
			}
		},
	)

	it('fences owner-stop rejection until worker exit with execution settlement', async () => {
		const host = workerHost
		let releaseTermination = (): void => undefined
		try {
			host.add(WorkerTaskConsumerA)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			const view = host.require(WorkerTaskConsumerA).workerView()
			await view.run(declaration, { label: 'warm', delay: 0 })
			const held = holdCurrentWorkerTermination(host)
			releaseTermination = held.release
			let settled = false
			const observed = view
				.run(declaration, { label: 'long', delay: 10_000 }, { settlement: 'execution' })
				.then(
					(value) => {
						settled = true
						return value
					},
					(error: unknown) => {
						settled = true
						return error
					},
				)
			host.remove(WorkerTaskConsumerA)
			const committing = host.commit()
			await held.terminating
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(settled).toBe(false)
			releaseTermination()
			expect(await observed).toMatchObject({ code: 'not_running' })
			await committing
		} finally {
			releaseTermination()
			await resetWorkerHost(host)
		}
	})

	it('distinguishes an unconfirmed execution from ordinary task failure', async () => {
		const host = workerHost
		let restore = (): void => undefined
		try {
			host.add(WorkerTaskConsumerA)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			const view = host.require(WorkerTaskConsumerA).workerView()
			await view.run(declaration, { label: 'warm', delay: 0 })
			const state = (
				readWorkerTaskServiceForTest(host.ctx) as unknown as {
					state: {
						pool: {
							run: (...args: unknown[]) => { result: Promise<unknown>; settled: Promise<void> }
						}
					}
				}
			).state
			const original = state.pool.run
			restore = () => {
				state.pool.run = original
			}
			const cause = new Error('termination failed')
			state.pool.run = () => ({
				result: Promise.reject(new Error('cancelled')),
				settled: Promise.reject(cause),
			})
			await expect(
				view.run(declaration, { label: 'unsafe', delay: 0 }, { settlement: 'execution' }),
			).rejects.toMatchObject({ code: 'execution_unsettled', cause })
			await expect(view.run(declaration, { label: 'ordinary', delay: 0 })).rejects.toMatchObject({
				code: 'task_failed',
			})
		} finally {
			restore()
			await resetWorkerHost(host)
		}
	})

	it('aborts accepted work and waits for it when its plugin owner stops', async () => {
		const host = workerHost
		let releaseTermination = (): void => undefined
		try {
			host.add(WorkerTaskConsumerA)
			host.cfg(WorkerTaskConsumerA).setAutoStart(true)
			host.start(WorkerTaskConsumerA)
			await host.commit()
			await host.require(WorkerTaskConsumerA).run({ label: 'warm', delay: 0 })
			const held = holdCurrentWorkerTermination(host)
			releaseTermination = held.release
			const task = host.require(WorkerTaskConsumerA).run({ label: 'long', delay: 10_000 })
			host.remove(WorkerTaskConsumerA)
			let commitSettled = false
			const committing = host.commit().finally(() => void (commitSettled = true))
			await expect(task).rejects.toMatchObject<Partial<WorkerTaskError>>({
				code: 'not_running',
			})
			await Promise.resolve()
			expect(commitSettled).toBe(false)

			releaseTermination()
			await committing
		} finally {
			releaseTermination()
			await resetWorkerHost(host)
		}
	})
})
