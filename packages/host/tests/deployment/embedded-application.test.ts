import { BasePlugin, Plugin } from '@pluxel/core'
import { expect, it, vi } from 'vitest'
import {
	defineHostApplication,
	defineHostService,
	plugin,
	startHost,
	type HostPluginStatusOverview,
} from '@pluxel/host'
import { definePortableApplication, portablePlugin, startEmbeddedHost } from '@pluxel/host/embedded'
import { createWorkerHost, startWorkerHost } from '@pluxel/host/cloudflare'
import type { ApplicationEnvironment } from '@pluxel/host/application'

const ctx = {
	waitUntil(task: Promise<unknown>) {
		void task.catch(() => {})
	},
}

@Plugin()
class Failing extends BasePlugin {
	protected override init() {
		throw new Error('fixture unavailable')
	}
}

it('closes an unready root and reports the committed failing node', async () => {
	const close = vi.fn()
	const application = defineHostApplication(() => ({
		plugins: [plugin(Failing, { autoStart: true })],
		services: [
			{
				name: 'resource',
				provides: [],
				prepare({ effects }) {
					effects.defer(close)
				},
			},
		],
	}))
	await expect(startHost(application)).rejects.toMatchObject({
		code: 'startup_rejected',
		status: { summary: { running: 0 } },
	})
	expect(close).toHaveBeenCalledOnce()
})

it('keeps the published catalog identifiable when its synchronous observer throws', async () => {
	await using host = await startHost(defineHostApplication(() => ({})))
	const before = host.catalog().revision
	const failure = new Error('publication failed')
	await expect(
		host.updateCatalog([Failing], {
			onGraphCommitted() {
				throw failure
			},
		}),
	).rejects.toThrow('publication failed')
	expect(host.catalog().revision).toBeGreaterThan(before)
	const report = await host.updateCatalog([])
	expect(report.catalogRevision).toBe(host.catalog().revision)
})

@Plugin()
class Feature extends BasePlugin {}

it.each(['node', 'embedded'] as const)(
	'evaluates env, plugins, services and hooks once per fresh %s root',
	async (target) => {
		const hooks: string[] = []
		const nodeInputs: unknown[] = []
		function app({ env }: ApplicationEnvironment) {
			expect(Object.isFrozen(env)).toBe(true)
			const enabled = env.FEATURE === 'on'
			return {
				plugins: enabled ? [portablePlugin(Feature, { autoStart: true })] : [],
				services: enabled
					? [
							defineHostService({
								name: 'feature',
								provides: [],
								prepare() {
									hooks.push('service')
								},
							}),
						]
					: [],
				prepare() {
					hooks.push('prepare')
				},
				acceptStartup({ status }: { status: HostPluginStatusOverview }) {
					return status.summary.running === Number(enabled)
				},
				launch() {
					hooks.push('launch')
				},
			}
		}
		const start = (value: string) => {
			const inputs = { env: { FEATURE: value } }
			return target === 'node'
				? startHost(
						defineHostApplication((startup) => {
							const { mode, root, bindings } = startup
							nodeInputs.push({ mode, root, bindings })
							return app(startup)
						}),
						inputs,
					)
				: startEmbeddedHost(definePortableApplication(app), inputs)
		}
		await using a = await start('on')
		await using b = await start('off')
		expect(hooks).toEqual(['service', 'prepare', 'launch', 'prepare', 'launch'])
		const expectedInput = { mode: 'production', root: process.cwd(), bindings: {} }
		expect(nodeInputs).toEqual(target === 'node' ? [expectedInput, expectedInput] : [])
		expect(a.ctx).not.toBe(b.ctx)
	},
)

it('rejects misplaced facilities before evaluating an application or admitting an event', async () => {
	const application = vi.fn(() => ({}))
	const inputs = { coreConfig: {} } as never
	for (const start of [startHost, startEmbeddedHost])
		await expect(start(application, inputs)).rejects.toThrow('unsupported "coreConfig"')
	expect(() => createWorkerHost(application, inputs)).toThrow('unsupported "coreConfig"')
	await expect(startWorkerHost(application, { documents: {} } as never)).rejects.toThrow(
		'unsupported "documents"',
	)
	expect(() => createWorkerHost(application, { documents: {} as never })).toThrow(
		'requires open() and retention()',
	)
	expect(application).not.toHaveBeenCalled()
})

it('restores lifecycle timers after module launch and keeps the captured deployment fixed', async () => {
	const env = { REGION: 'east' }
	const close = vi.fn()
	const timers = vi.spyOn(globalThis, 'setTimeout')
	const delays = () => timers.mock.calls.map(([, ms]) => ms)
	try {
		await using worker = await startWorkerHost(
			definePortableApplication(() => ({
				plugins: [portablePlugin(Feature, { autoStart: true })],
				policy: { execution: { startTimeoutMs: 137, drainTimeoutMs: 139 } },
				prepare({ host }) {
					host.ctx.effects.defer(close)
				},
			})),
			{ env },
		)
		expect(delays()).not.toContain(137)
		env.REGION = 'west'
		await expect(worker.run({ ctx, env }, () => {})).rejects.toThrow('fixed deployment')
		await worker.run({ ctx, env: { REGION: 'east' } }, (sdk) =>
			sdk.plugin(Feature.nodeAddress()).restart(),
		)
		expect(delays()).toEqual(expect.arrayContaining([137, 139]))
		await worker.run({ ctx }, (sdk) => sdk.plugin(Feature.nodeAddress()).instance())
		await worker.close()
		expect(close).toHaveBeenCalledOnce()
		await expect(worker.run({ ctx }, () => {})).rejects.toThrow('closed')
	} finally {
		timers.mockRestore()
	}
})

it('unwinds a rejected module startup before surfacing its lifecycle report', async () => {
	const close = vi.fn()
	await expect(
		startWorkerHost(
			definePortableApplication(() => ({
				plugins: [portablePlugin(Failing, { autoStart: true })],
				prepare({ host }) {
					host.ctx.effects.defer(close)
				},
			})),
		),
	).rejects.toMatchObject({
		code: 'startup_rejected',
		message: expect.stringContaining('fixture unavailable'),
	})
	expect(close).toHaveBeenCalledOnce()
})

it('publishes a changed deployment after acceptance and drains only the previous root', async () => {
	const started: string[] = []
	const stopped: string[] = []
	const inside = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	await using worker = createWorkerHost(
		definePortableApplication(({ env }) => {
			const name = env.REGION!
			started.push(name)
			return {
				name,
				prepare({ host }) {
					host.ctx.effects.defer(() => {
						stopped.push(name)
					})
				},
				acceptStartup() {
					return name !== 'invalid'
				},
			}
		}),
	)
	const env = { REGION: 'east', FEATURE: '1' }
	let firstScope: unknown
	const first = worker.run({ env, ctx }, async (sdk) => {
		firstScope = sdk.ctx
		inside.resolve()
		await finish.promise
	})
	await inside.promise
	try {
		await worker.run({ env: { FEATURE: '1', REGION: 'east' }, ctx }, (sdk) => {
			expect(sdk.ctx).not.toBe(firstScope)
		})
		env.REGION = 'invalid'
		await expect(worker.run({ env, ctx }, () => {})).rejects.toMatchObject({
			code: 'startup_rejected',
		})
		await worker.run({ env: { FEATURE: '1', REGION: 'east' }, ctx }, () => {})
		env.REGION = 'west'
		const west = worker.run({ env, ctx }, () => {})
		env.REGION = 'changed-after-call'
		await west
		expect(started).toEqual(['east', 'invalid', 'west'])
		expect(stopped).toEqual(['invalid'])
	} finally {
		finish.resolve()
		await first
	}
	expect(stopped).toEqual(['invalid', 'east'])
	await Promise.all([worker.close(), worker.close()])
	expect(stopped).toEqual(['invalid', 'east', 'west'])
	await expect(worker.run({ ctx }, () => {})).rejects.toThrow('closed')
})

it('shares cold failure, wakes waiters and retries on the next event', async () => {
	const gate = Promise.withResolvers<void>()
	let calls = 0
	await using worker = createWorkerHost(
		definePortableApplication(async () => {
			if (++calls === 1) {
				await gate.promise
				throw new Error('cold failure')
			}
			return {}
		}),
	)
	const both = Promise.allSettled([worker.run({ ctx }, () => {}), worker.run({ ctx }, () => {})])
	gate.resolve()
	const results = await both
	expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
	await worker.run({ ctx }, () => {})
	expect(calls).toBe(2)
})

it('publishes cold edits, blocks admission during warm edits, and reopens after rejection', async () => {
	let implementation: typeof Feature | undefined
	const published = vi.fn((): undefined => {
		implementation = Feature
	})
	const select = vi.fn(({ env }: { env: Readonly<Record<string, string | undefined>> }) =>
		env.FEATURE === '1' ? [Feature] : [],
	)
	const start = vi.fn(() => ({ plugins: implementation ? [portablePlugin(implementation)] : [] }))
	await using worker = createWorkerHost(definePortableApplication(start))
	expect(await worker.updateCatalog(select, { onGraphCommitted: published })).toBeUndefined()
	expect(start).not.toHaveBeenCalled()
	expect(select).not.toHaveBeenCalled()
	const finish = Promise.withResolvers<void>()
	const admitted = Promise.withResolvers<void>()
	const first = worker.run({ ctx, env: { FEATURE: '1' } }, async () => {
		admitted.resolve()
		await finish.promise
	})
	await admitted.promise
	const update = worker.updateCatalog(select, { onGraphCommitted: published })
	const callback = vi.fn(() => published.mock.calls.length)
	const next = worker.run({ ctx, env: { FEATURE: '1' } }, callback)
	await Promise.resolve()
	expect(callback).not.toHaveBeenCalled()
	finish.resolve()
	await first
	const report = await update
	expect(report?.catalogRevision).toBeGreaterThan(1)
	expect(await next).toBe(2)
	expect(select).toHaveBeenCalledExactlyOnceWith({ env: { FEATURE: '1' } })
	await expect(
		worker.updateCatalog(() => [undefined as never], { onGraphCommitted: published }),
	).rejects.toThrow(/constructor/)
	await worker.run({ ctx, env: { FEATURE: '1' } }, () => {})
	expect(start).toHaveBeenCalledOnce()
})

it('keeps the latest accepted deployment when a superseded cold start finishes late', async () => {
	const preparing = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	const started: string[] = []
	const stopped: string[] = []
	await using worker = createWorkerHost(
		definePortableApplication(({ env }) => ({
			async prepare({ host }) {
				const region = env.REGION!
				started.push(region)
				host.ctx.effects.defer(() => {
					stopped.push(region)
				})
				if (region === 'east') {
					preparing.resolve()
					await finish.promise
				}
			},
		})),
	)
	const old = worker.run({ ctx, env: { REGION: 'east' } }, () => 'east')
	await preparing.promise
	try {
		await worker.run({ ctx, env: { REGION: 'west' } }, () => {})
	} finally {
		finish.resolve()
		await old
	}
	await worker.run({ ctx, env: { REGION: 'west' } }, () => {})
	expect(started).toEqual(['east', 'west'])
	expect(stopped).toEqual(['east'])
})
