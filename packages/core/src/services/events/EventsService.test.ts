import { describe, expect, it } from 'vitest'
import {
	BasePlugin,
	EvtChannel,
	PASS,
	Plugin,
	type ChainResult,
	type CoreHostConfig,
	type EventsService,
} from '@pluxel/core'
import { snapshotCoreFacilitiesConfig } from '../../context/zenfs-plan'
import { withCoreInternalTestContext, withCoreInternalTestHost } from '@pluxel/core/internal/test'

declare module '@pluxel/core' {
	interface Events {
		'test:ambient-changed': [value: string]
	}
}

const ambientHostConfig = {
	events: {
		captureRejections: 'all',
		errorPolicy: 'throw',
	},
} satisfies CoreHostConfig

type Route = (key: string) => string | typeof PASS
const pluginRoute: Route = (key) => (key === 'plugin' ? 'claimed' : PASS)

@Plugin({ displayName: 'Channel owner' })
class ChannelOwner extends BasePlugin {
	readonly changed = new EvtChannel<[value: string]>(this.ctx)
	readonly route = new EvtChannel<Route>(this.ctx)

	listenAmbient(seen: string[]) {
		this.ctx.events.on('test:ambient-changed', (value) => seen.push(value))
	}
}

@Plugin({ displayName: 'Route consumer' })
class RouteConsumer extends BasePlugin {
	constructor(private readonly owner: ChannelOwner) {
		super()
	}

	get route() {
		return this.owner.route
	}

	override init() {
		this.route.on(pluginRoute)
	}
}

@Plugin({ displayName: 'Channel consumer' })
class ChannelConsumer extends BasePlugin {
	readonly seen: string[] = []
	readonly seenOnce: string[] = []
	readonly seenAt: string[] = []
	readonly seenFront: string[] = []
	readonly seenAmbient: string[] = []
	boundChannel?: EvtChannel<[value: string]>
	constructor(private readonly owner: ChannelOwner) {
		super()
	}
	override init() {
		this.boundChannel = this.owner.changed
		this.boundChannel.on((value) => this.seen.push(value))
		this.boundChannel.when().once((value) => this.seenOnce.push(value))
		this.boundChannel.onAt({ at: 0 }, (value) => this.seenAt.push(value))
		this.boundChannel.onFront((value) => this.seenFront.push(value))
		this.owner.listenAmbient(this.seenAmbient)
	}
}

@Plugin({ displayName: 'Ambient listener' })
class AmbientListener extends BasePlugin {
	readonly seen: string[] = []
	readonly seenOnce: string[] = []
	readonly seenAt: string[] = []
	boundEvents?: EventsService

	override init() {
		this.boundEvents = this.ctx.events
		this.ctx.events.on('test:ambient-changed', (value) => this.seen.push(value))
		this.ctx.events.when('test:ambient-changed').once((value) => this.seenOnce.push(value))
		this.ctx.events.onAt('test:ambient-changed', { at: 0 }, (value) => this.seenAt.push(value))
	}
}

describe('event boundaries', () => {
	it('dispatches through the caller view and removes only the stopped consumer’s route', async () => {
		await withCoreInternalTestHost(async (host) => {
			host.add([ChannelOwner, RouteConsumer])
			await host.commit()
			const owner = host.require(ChannelOwner)
			const consumer = host.require(RouteConsumer)
			const fallback: Route = () => 'fallback'
			owner.route.on(fallback)

			const claim: ChainResult<Route> = await consumer.route.chain('plugin')
			expect(claim).toEqual({ handled: true, value: 'claimed', fn: pluginRoute })
			expect(owner.route.chain('other')).toEqual({ handled: true, value: 'fallback', fn: fallback })

			host.remove(RouteConsumer)
			await host.commit()
			expect(owner.route.count()).toBe(1)
			expect(owner.route.chain('plugin')).toEqual({
				handled: true,
				value: 'fallback',
				fn: fallback,
			})
		})
	})

	it('keeps named channels and owner-scoped subscriptions', async () => {
		await withCoreInternalTestHost(async (host) => {
			host.add([ChannelOwner, ChannelConsumer])
			await host.commit()
			const owner = host.require(ChannelOwner)
			const consumer = host.require(ChannelConsumer)
			expect(() => {
				;(owner.ctx.effects as unknown as { ctx: unknown }).ctx = consumer.ctx
			}).toThrow(TypeError)
			expect(() => {
				;(owner.ctx.logger as unknown as { ctx: unknown }).ctx = consumer.ctx
			}).toThrow(TypeError)
			expect(Object.isExtensible(consumer.boundChannel!)).toBe(false)
			expect(consumer.boundChannel!.ctx).toBe(owner.ctx)
			expect(() => {
				;(consumer.boundChannel as { ctx: unknown }).ctx = consumer.ctx
			}).toThrow(TypeError)
			expect(Object.getOwnPropertyDescriptor(consumer.boundChannel!, 'on')).toMatchObject({
				configurable: false,
			})
			owner.changed.emit('a')
			owner.ctx.events.emit('test:ambient-changed', 'ambient-a')
			expect(consumer.seen).toEqual(['a'])
			expect(consumer.seenOnce).toEqual(['a'])
			expect(consumer.seenAt).toEqual(['a'])
			expect(consumer.seenFront).toEqual(['a'])
			expect(consumer.seenAmbient).toEqual(['ambient-a'])
			const pending = consumer.boundChannel!.waitFor().catch((error: unknown) => error)
			host.remove(ChannelConsumer)
			await host.commit()
			await expect(pending).resolves.toMatchObject({ message: "waitFor 'channel' cancelled" })
			const listenerCount = owner.changed.count()
			expect(() => consumer.boundChannel!.on(() => undefined)).toThrow(/disposed/i)
			expect(() => consumer.boundChannel!.when().once(() => undefined)).toThrow(/disposed/i)
			expect(() => consumer.boundChannel!.waitFor()).toThrow(/disposed/i)
			expect(owner.changed.count()).toBe(listenerCount)
			owner.changed.emit('b')
			owner.ctx.events.emit('test:ambient-changed', 'ambient-b')
			expect(consumer.seen).toEqual(['a'])
			expect(consumer.seenOnce).toEqual(['a'])
			expect(consumer.seenAt).toEqual(['a'])
			expect(consumer.seenFront).toEqual(['a'])
			expect(consumer.seenAmbient).toEqual(['ambient-a'])
		})
	})

	it('keeps reentrant provider registrations when the consumer releases its scope', async () => {
		await withCoreInternalTestHost(async (host) => {
			host.add([ChannelOwner, RouteConsumer])
			await host.commit()
			const provider = host.require(ChannelOwner)
			const consumer = host.require(RouteConsumer)
			const providerRoute: Route = () => 'provider'
			const scope = consumer.route.at(() => {
				provider.route.on(providerRoute)
				return 0
			})
			scope.when(() => true).on(() => 'consumer')
			expect(provider.route.count()).toBe(3)

			host.remove(RouteConsumer)
			await host.commit()
			expect(provider.route.count()).toBe(1)
			expect(provider.route.chain('plugin')).toEqual({
				handled: true,
				value: 'provider',
				fn: providerRoute,
			})
		})
	})

	it('keeps augmented ambient events loose-coupled and owner-scoped', async () => {
		await withCoreInternalTestHost(async (host) => {
			const inputs = snapshotCoreFacilitiesConfig(ambientHostConfig)
			expect(inputs.events).toEqual({ errorPolicy: 'throw', captureRejections: 'all' })
			expect(() =>
				snapshotCoreFacilitiesConfig({
					// @ts-expect-error Core validates the public configuration before creating any event bus.
					events: { captureRejections: true },
				}),
			).toThrow(/captureRejections/)
			expect(Object.isFrozen(inputs.events)).toBe(true)
			expect(() =>
				snapshotCoreFacilitiesConfig({
					// @ts-expect-error Event keys are inferred from the augmented event map.
					events: { events: ['test:ambient-changed'] },
				}),
			).toThrow(/events/)

			host.add([ChannelOwner, AmbientListener])
			await host.commit()
			const publisher = host.require(ChannelOwner)
			const listener = host.require(AmbientListener)

			expect(host.ctx.events).not.toBe(publisher.ctx.events)
			expect(host.ctx.events.ctx).toBe(host.ctx)
			expect(listener.boundEvents).toBe(listener.ctx.events)
			expect(listener.ctx.events).not.toBe(publisher.ctx.events)
			expect(listener.ctx.events.ctx).toBe(listener.ctx)
			expect(Object.isExtensible(listener.ctx.events)).toBe(false)
			publisher.ctx.events.emit('test:ambient-changed', 'a')
			expect(listener.seen).toEqual(['a'])
			expect(listener.seenOnce).toEqual(['a'])
			expect(listener.seenAt).toEqual(['a'])
			const manuallyRemoved: string[] = []
			const unsubscribe = listener.ctx.events.on('test:ambient-changed', (value) =>
				manuallyRemoved.push(value),
			)
			unsubscribe()
			publisher.ctx.events.emit('test:ambient-changed', 'after-unsubscribe')
			expect(manuallyRemoved).toEqual([])

			const pending = listener.ctx.events.waitFor('test:ambient-changed')
			const cancelled = pending.then(
				() => {
					throw new Error('waitFor should be cancelled when its owner stops')
				},
				(error: unknown) =>
					expect(error).toEqual(
						expect.objectContaining({ message: "waitFor 'test:ambient-changed' cancelled" }),
					),
			)

			host.remove(AmbientListener)
			await host.commit()
			await cancelled
			expect(() => listener.boundEvents!.on('test:ambient-changed', (): void => undefined)).toThrow(
				/disposed/i,
			)
			publisher.ctx.events.emit('test:ambient-changed', 'b')
			expect(listener.seen).toEqual(['a', 'after-unsubscribe'])
			expect(listener.seenAt).toEqual(['a', 'after-unsubscribe'])
		})
	})

	it('releases ended event and channel subscriptions from a long-lived owner', async () => {
		await withCoreInternalTestContext(async (ctx) => {
			const { impl } = ctx.effects as unknown as {
				impl: { aById: unknown[]; stacks: number[][] }
			}
			const countRegistrations = () => impl.aById.filter((entry) => entry != null).length
			const initialRegistrations = countRegistrations()
			const event = 'test:ambient-changed'
			const channel = new EvtChannel<[string]>(ctx)
			const noop = () => {}
			const clear = () => {
				ctx.events.on(event, noop)()
				ctx.events.on(event, noop)
				expect(ctx.events.off(event, noop)).toBe(true)
				channel.on(noop)
				channel.clear()
				const controller = new AbortController()
				ctx.events.onAt(event, { at: 0, signal: controller.signal }, noop)
				channel.at('front').once(noop, { signal: controller.signal })
				controller.abort()
				ctx.events.on(event, noop, { signal: controller.signal })
			}
			for (let i = 0; i < 128; i++) {
				clear()
				ctx.events.onceFront(event, noop)
				channel.when().many(2, noop)
				const broadcast = ctx.events.waitFor(event)
				const unicast = channel.waitFor()
				expect(ctx.events.emit(event, 'match')).toBe(2)
				expect(channel.emit('match')).toBe(2)
				expect(channel.emit('second')).toBe(1)
				expect(await broadcast).toEqual(['match'])
				expect(await unicast).toEqual(['match'])
				expect(ctx.events.emit(event, 'gone')).toBe(0)
				expect(channel.count()).toBe(0)
			}
			const cancelled = ctx.events.waitFor(event)
			const cancellation = cancelled.catch((error: unknown) => error)
			cancelled.cancel()
			await expect(cancellation).resolves.toMatchObject({
				message: expect.stringContaining('cancelled'),
			})
			await expect(channel.waitFor({ timeout: 0 })).rejects.toThrow('timeout')
			const clearedWaiter = channel.waitFor()
			channel.clear()
			await expect(clearedWaiter).rejects.toThrow('cancelled')
			expect(countRegistrations()).toBe(initialRegistrations)
			expect(impl.stacks.flat().length).toBeLessThan(128)
		})
	})
})
