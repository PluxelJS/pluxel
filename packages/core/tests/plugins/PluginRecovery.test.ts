import { expect, it } from 'vitest'
import * as v from 'valibot'
import { BasePlugin, Plugin } from '@pluxel/core'
import { createCoreInternalTestHost, createCoreTestHost } from '@pluxel/core/internal/test'

const QueueConfig = v.object({ connected: v.boolean() })
const allocatedQueues = new Set<JobQueue>()
let failingGeneration: 'construction' | 'config' | 'init' | undefined

@Plugin()
export class JobQueue extends BasePlugin {
	declare static readonly $spec: typeof QueueConfig
	private readonly config = this.$use.config(QueueConfig)
	private open = false

	constructor() {
		super()
		const failure = failingGeneration
		allocatedQueues.add(this)
		this.ctx.effects.defer(() => {
			this.open = false
			allocatedQueues.delete(this)
			if (failure) throw new Error('queue release failed')
		})
		if (failure === 'construction') throw new Error('queue construction failed')
	}

	protected override init() {
		if (!this.config.connected) throw new Error('queue connection failed')
		this.open = true
	}

	take() {
		if (!this.open) throw new Error('queue is closed')
		return 'send invoice'
	}
}

@Plugin()
export class Dispatcher extends BasePlugin {
	readonly firstJob: string

	constructor(private readonly queue: JobQueue) {
		super()
		this.firstJob = queue.take()
	}

	work() {
		return this.queue.take()
	}
}

@Plugin()
export class StatusPage extends BasePlugin {}

async function launch(host: ReturnType<typeof createCoreTestHost>) {
	failingGeneration = undefined
	await host.commit((change) => {
		change.add(JobQueue, { initialConfig: { connected: true } })
		return change.add([Dispatcher, StatusPage])
	})
}

it('rejects an invalid dependency edit before restarting the active queue', async () => {
	await using host = createCoreTestHost()
	await launch(host)
	const active = host.require(JobQueue)
	const worker = host.require(Dispatcher)
	expect(worker.firstJob).toBe('send invoice')

	await expect(
		host.commit((change) => {
			change.restart(JobQueue)
			return change.dependencies.setOverride({
				consumer: Dispatcher,
				token: JobQueue,
				provider: StatusPage,
			})
		}),
	).rejects.toThrow(/override|provider/i)

	expect(host.require(JobQueue)).toBe(active)
	expect(host.require(Dispatcher)).toBe(worker)
	expect(worker.work()).toBe('send invoice')
})

it('keeps a live queue and its dispatcher together when materialization is repeated', async () => {
	failingGeneration = undefined
	await using host = createCoreInternalTestHost()
	const config = host.cfg(JobQueue)
	config.set({ connected: false })
	const failed = await host.add([JobQueue, Dispatcher]).commitAllowFail()
	expect(failed.lifecycleReport.ok).toBe(false)
	const abandoned = host.pluginService.beginUpdate()
	abandoned.dematerializeNode(JobQueue.nodeAddress())
	abandoned.rollback()

	config.set({ connected: true })
	await host.add(JobQueue).commit()
	const active = host.require(JobQueue)
	const worker = host.require(Dispatcher)
	const repeated = await host.add(JobQueue).commit()
	expect(repeated.pluginChanges.availabilityChanged).toEqual([])
	expect(host.require(JobQueue)).toBe(active)
	expect(host.require(Dispatcher)).toBe(worker)
	expect(worker.work()).toBe('send invoice')

	await host.add(JobQueue).restart(JobQueue).commit()
	const restarted = host.require(JobQueue)
	expect(restarted).not.toBe(active)
	expect(() => worker.work()).toThrow(/stopped|withdrawn/i)
	expect(allocatedQueues.size).toBe(1)

	await host.remove(JobQueue, { cascadeDependents: false }).add(JobQueue).commit()
	expect(host.require(JobQueue)).not.toBe(restarted)
	expect(host.require(Dispatcher).work()).toBe('send invoice')
	await host.remove(JobQueue).commit()
	expect(allocatedQueues.size).toBe(0)
})

it.each([
	{ phase: 'construction', connected: true, kind: 'resolve_failed' },
	{ phase: 'config', connected: 'invalid', kind: 'config_failed' },
	{ phase: 'init', connected: false, kind: 'start_failed' },
] as const)(
	'reports provider $phase and cleanup failures, blocks its jobs and recovers after repair',
	async ({ phase, connected, kind }) => {
		await using host = createCoreTestHost()
		await launch(host)
		const oldWorker = host.require(Dispatcher)
		const monitoring = host.require(StatusPage)
		expect(oldWorker.work()).toBe('send invoice')
		expect(allocatedQueues.size).toBe(1)

		failingGeneration = phase
		const failure = await host.commitExpectFail((change) => {
			// Intentionally exercise runtime schema validation failure with an invalid raw value.
			change.config.patch(JobQueue, { connected } as never)
			return change.restart(JobQueue)
		})
		expect(failure.lifecycleReport.issues).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					plugin: JobQueue.nodeAddress(),
					kind,
				}),
				expect.objectContaining({
					plugin: JobQueue.nodeAddress(),
					kind: 'drain_failed',
					message: expect.stringContaining('queue release failed'),
				}),
				expect.objectContaining({
					plugin: Dispatcher.nodeAddress(),
					kind: 'dependency_blocked',
					blockedBy: JobQueue.nodeAddress(),
				}),
			]),
		)
		expect(host.isRunning(JobQueue)).toBe(false)
		expect(host.isRunning(Dispatcher)).toBe(false)
		expect(allocatedQueues.size).toBe(0)
		expect(() => oldWorker.work()).toThrow(/stopped|withdrawn/i)
		expect(host.require(StatusPage)).toBe(monitoring)

		failingGeneration = undefined
		await host.commit((change) => change.config.patch(JobQueue, { connected: true }))
		const repaired = host.require(Dispatcher)
		expect(repaired.work()).toBe('send invoice')
		expect(host.require(StatusPage)).toBe(monitoring)
	},
)
