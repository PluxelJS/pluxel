import { BasePlugin, Plugin } from '@pluxel/core'
import { consumePluginDefinitionCandidate, requirePluginService } from '@pluxel/core/internal'
import { expect, it } from 'vitest'
import { createHost, defineHostService, plugin, type PluginHost } from '../src/index'

it('awaits scope-owned Host shutdown and shares cleanup with concurrent close calls', async () => {
	const entered = Promise.withResolvers<void>()
	const released = Promise.withResolvers<void>()
	let host!: PluginHost
	let cleanups = 0
	let settled = false
	const service = defineHostService({
		name: 'scoped-resource',
		provides: [],
		prepare({ effects }) {
			effects.defer(async () => {
				cleanups++
				entered.resolve()
				await released.promise
			})
		},
	})
	const operation = (async () => {
		await using scoped = await createHost({ plugins: [], services: [service] })
		host = scoped
		await host.start()
	})().then((): void => {
		settled = true
		return undefined
	})
	try {
		await entered.promise
		expect(settled).toBe(false)
		expect(host.close()).toBe(host[Symbol.asyncDispose]())
		expect(() => host.start()).toThrow('closed')
	} finally {
		released.resolve()
		await operation
	}
	expect(settled).toBe(true)
	expect(cleanups).toBe(1)
	await host[Symbol.asyncDispose]()
	expect(cleanups).toBe(1)
})

it('preserves body and cleanup failures when a Host leaves its async disposal scope', async () => {
	const bodyFailure = new Error('application failed')
	const cleanupFailure = new Error('resource close failed')
	const events: string[] = []
	let host!: PluginHost
	const operation = async () => {
		await using scoped = await createHost({
			plugins: [],
			services: [
				defineHostService({
					name: 'failed-resource',
					provides: [],
					prepare({ effects }) {
						effects.defer(() => {
							events.push('remaining cleanup')
						})
						effects.defer(() => {
							events.push('failed cleanup')
							throw cleanupFailure
						})
					},
				}),
			],
		})
		host = scoped
		throw bodyFailure
	}
	const failure = await operation().catch((error: unknown) => error)
	expect(failure).toBeInstanceOf(SuppressedError)
	const suppressed = failure as SuppressedError
	expect(suppressed.suppressed).toBe(bodyFailure)
	expect(suppressed.error).toBeInstanceOf(AggregateError)
	expect(suppressed.error.message).toBe('[host] shutdown failed')
	expect(events).toEqual(['failed cleanup', 'remaining cleanup'])
	await expect(host.close()).rejects.toBe(suppressed.error)
	expect(events).toHaveLength(2)
})

const retired: string[] = []

@Plugin({ forkable: true })
class Store extends BasePlugin {
	override init() {
		const address = this.ctx.pluginInfo.nodeAddress
		return () => {
			retired.push(address.variant === 'fork' ? address.forkId : 'default')
		}
	}
}

@Plugin()
class Publisher extends BasePlugin {
	constructor(readonly store: Store) {
		super()
	}
	override init() {
		return () => {
			retired.push('publisher')
		}
	}
}

it('withdraws every node once and drains the consumer before its selected fork on close', async () => {
	retired.length = 0
	await using host = await createHost({
		document: false,
		plugins: [
			plugin(Store, { autoStart: true, forks: { archive: {} } }),
			plugin(Publisher, {
				autoStart: true,
				dependencyOverrides: [
					{ requirement: Store.address(), provider: Store.nodeAddress('archive') },
				],
			}),
		],
	})
	await host.start()
	const registry = requirePluginService(host.ctx)
	expect(registry.readCommittedDependencyAdjacency().nodes).toHaveLength(3)
	await host.close()
	expect(registry.readCommittedDependencyAdjacency().nodes).toEqual([])
	expect(retired).toHaveLength(3)
	expect(new Set(retired)).toEqual(new Set(['publisher', 'default', 'archive']))
	expect(retired.indexOf('publisher')).toBeLessThan(retired.indexOf('archive'))
})

@Plugin()
class Unavailable extends BasePlugin {
	override init(): never {
		throw new Error('previous generation failed')
	}
}

it('does not attribute an earlier lifecycle failure to a rejected shutdown', async () => {
	const shutdown = new Error('shutdown publication failed')
	const host = await createHost({
		document: false,
		plugins: [],
		services: [
			defineHostService({
				name: 'reject-shutdown',
				provides: [],
				lifecycle: () => ({
					prepareCommit({ operation }) {
						if (operation.reason === 'host-close') throw shutdown
					},
				}),
			}),
		],
	})
	try {
		await host.start()
		const registry = requirePluginService(host.ctx)
		const update = registry.beginUpdate()
		update.materializeNode(Unavailable.nodeAddress(), consumePluginDefinitionCandidate(Unavailable))
		const result = await update.commit()
		if (result.ok === false) throw result.err
		expect(registry.lastCommit?.lifecycleReport.issues).toContainEqual(
			expect.objectContaining({ kind: 'start_failed' }),
		)
	} finally {
		await expect(host.close()).rejects.toMatchObject({ errors: [shutdown] })
	}
})

it('still drains running generations on close after an earlier host publication failure', async () => {
	retired.length = 0
	let failNextPublish = false
	const publicationError = new Error('directory commit failed')

	const host = await createHost({
		document: false,
		plugins: [plugin(Store, { autoStart: true }), plugin(Publisher, { autoStart: true })],
		services: [
			defineHostService({
				name: 'poison-on-second-commit',
				provides: [],
				lifecycle: () => ({
					publishCommit() {
						if (failNextPublish) throw publicationError
						return undefined
					},
				}),
			}),
		],
	})
	await host.start()
	failNextPublish = true
	await expect(host.restartNode(Publisher.nodeAddress())).rejects.toBe(publicationError)
	await host.close()
	expect(retired).toEqual(['publisher', 'publisher', 'default'])
})
