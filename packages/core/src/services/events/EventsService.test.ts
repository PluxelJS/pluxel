import { describe, expect, it, vi } from 'vitest'
import type { LogRecord } from '@logtape/logtape'
import {
	BasePlugin,
	type EventChannel,
	PASS,
	Plugin,
	type ChainResult,
	type CoreHostConfig,
	type EventsService,
} from '@pluxel/core'
import { createCoreContextHost } from '@pluxel/core/host'
import { CALLER_CONTEXT_BIND } from '@pluxel/core/internal'
import { snapshotCoreFacilitiesConfig } from '../../context/zenfs-plan'
import { withCoreInternalTestContext, withCoreInternalTestHost } from '@pluxel/core/internal/test'
import { EventsServiceView } from './EventsService'
import type { BindableChannel } from './EventChannel'
import type { EventDescriptor } from 'eventure'

function bindable<D extends EventDescriptor>(channel: EventChannel<D>) {
	return channel as BindableChannel<D>
}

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
	readonly changed = this.ctx.events.channel<[value: string]>()
	readonly channels = this.ctx.events.group((channel) => ({
		changed: this.changed,
		route: channel<Route>(),
	}))
	readonly route = this.channels.route
	readonly storedEvents = { changed: this.changed }

	get events() {
		return { changed: this.changed }
	}

	listenAmbient(seen: string[]) {
		this.ctx.events.bus.on('test:ambient-changed', (value) => seen.push(value))
	}

	channelFactory() {
		return this.ctx.events.channel
	}
}

@Plugin({ displayName: 'Route consumer' })
class RouteConsumer extends BasePlugin {
	readonly channels: ChannelOwner['channels']
	constructor(private readonly owner: ChannelOwner) {
		super()
		this.channels = owner.channels
	}

	get route() {
		return this.owner.route
	}

	override init() {
		this.route.on(pluginRoute)
	}
}

@Plugin()
class GroupReader extends BasePlugin {
	constructor(
		readonly owner: ChannelOwner,
		readonly relay: RouteConsumer,
	) {
		super()
	}
}

@Plugin({ displayName: 'Channel consumer' })
class ChannelConsumer extends BasePlugin {
	readonly seen: string[] = []
	readonly seenGrouped: string[] = []
	readonly seenStored: string[] = []
	readonly seenOnce: string[] = []
	readonly seenAt: string[] = []
	readonly seenFront: string[] = []
	readonly seenAmbient: string[] = []
	boundChannel?: EventChannel<[value: string]>
	constructor(private readonly owner: ChannelOwner) {
		super()
	}
	override init() {
		this.boundChannel = this.owner.changed
		this.boundChannel.on((value) => this.seen.push(value))
		this.owner.events.changed.on((value) => this.seenGrouped.push(value))
		this.boundChannel.once((value) => this.seenOnce.push(value))
		this.boundChannel.at(0).on((value) => this.seenAt.push(value))
		this.boundChannel.at('front').on((value) => this.seenFront.push(value))
		this.owner.listenAmbient(this.seenAmbient)
		return this.owner.storedEvents.changed.on((value) => this.seenStored.push(value))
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
		this.ctx.events.bus.on('test:ambient-changed', (value) => this.seen.push(value))
		this.ctx.events.bus.once('test:ambient-changed', (value) => this.seenOnce.push(value))
		this.ctx.events.bus.at('test:ambient-changed', 0).on((value) => this.seenAt.push(value))
	}
}

describe('event boundaries', () => {
	it('creates independent named channels without acquiring the ambient bus or a cleanup per channel', async () => {
		await withCoreInternalTestContext((ctx) => {
			const getBackend = vi.fn(() => {
				throw new Error('ambient bus requested')
			})
			const events = new EventsServiceView(ctx, getBackend)
			const defer = vi.spyOn(ctx.effects, 'defer')
			const { channel } = events
			const existing = channel<readonly [number]>()
			const group = events.group((create) => {
				expect(create).toBe(channel)
				return { existing, fresh: create<readonly [number]>({ errorPolicy: 'throw' }) }
			})
			expect(group.existing).toBe(existing)
			expect(group.fresh.ctx).toBe(ctx)
			expect(defer).not.toHaveBeenCalled()
			const error = new Error('listener failed')
			group.fresh.on(() => {
				throw error
			})
			expect(existing.emit(1)).toBe(0)
			expect(() => group.fresh.emit(1)).toThrow(error)
			expect(() =>
				events.group(() => {
					throw error
				}),
			).toThrow(error)
			expect(() =>
				events.group(() => ({
					// @ts-expect-error A group definition returns managed channel fields.
					invalid: 'field',
				})),
			).toThrow(/invalid/)
			expect(getBackend).not.toHaveBeenCalled()
			expect(() => events.bus.emit('test:ambient-changed', 'host')).toThrow(/ambient bus/)
		})
	})

	it('pins a detached channel factory to the caller of a provider method', async () => {
		await withCoreInternalTestHost(async (host) => {
			host.add([ChannelOwner, RouteConsumer, GroupReader])
			await host.commit()
			const owner = host.require(ChannelOwner)
			const reader = host.require(GroupReader)
			const create = reader.owner.channelFactory()
			await Promise.resolve()
			const borrowed = create<readonly [number]>()
			const local = owner.channelFactory()<readonly [number]>()
			expect(borrowed.ctx.caller).toBe(reader.ctx)
			expect(local.ctx).toBe(owner.ctx)
			const seen = vi.fn()
			local.on(seen)
			borrowed.on(seen)
			const cancelled = borrowed.waitFor().catch((error: unknown) => error)
			host.remove(GroupReader)
			await host.commit()
			await expect(cancelled).resolves.toMatchObject({ message: "waitFor 'channel' cancelled" })
			expect(borrowed.emit(1)).toBe(0)
			expect(local.emit(2)).toBe(1)
			expect(seen.mock.calls).toEqual([[2]])
		})
	})

	it('logs a borrowed channel failure under the provider that created the channel', async () => {
		const records: LogRecord[] = []
		await withCoreInternalTestHost(
			async (host) => {
				host.add([ChannelOwner, RouteConsumer])
				await host.commit()
				const owner = host.require(ChannelOwner)
				const consumer = host.require(RouteConsumer)
				owner.ctx.logger.error('channel provider')
				consumer.ctx.logger.error('channel consumer')
				const error = new Error('borrowed listener failed')
				consumer.channels.changed.on(() => {
					throw error
				})
				expect(consumer.channels.changed.emit('test')).toBe(1)
				const failures = records.filter((record) => record.rawMessage === 'Event listener failed')
				expect(failures).toHaveLength(1)
				const category = (message: string) =>
					records.find((record) => record.rawMessage === message)!.category
				expect(failures[0]!.category).toEqual(category('channel provider'))
				expect(failures[0]!.category).not.toEqual(category('channel consumer'))
				expect(failures[0]!.properties).toMatchObject({ service: 'eventure', error })
			},
			{
				logtape: {
					sinks: {
						capture: (record) => {
							records.push(record)
						},
					},
					loggers: [{ category: ['pluxel', 'plugins'], sinks: ['capture'] }],
				},
			},
		)
	})

	it('snapshots named channel fields without invoking accessors or mutating the input', async () => {
		await withCoreInternalTestContext((ctx) => {
			const first = ctx.events.channel<readonly [number]>()
			const second = ctx.events.channel<readonly [number]>()
			const tick = Symbol('tick')
			const fields = { ['__proto__']: first, [tick]: second }
			const group = ctx.events.group(() => fields)
			fields.__proto__ = second
			expect(group.__proto__).toBe(first)
			expect(group[tick]).toBe(second)
			expect(Object.isFrozen(group)).toBe(true)
			expect(ctx.events.group(() => group)).toBe(group)
			const getter = vi.fn(() => first)
			expect(() =>
				ctx.events.group(() => Object.defineProperty({}, 'tick', { get: getter })),
			).toThrow(/tick/)
			expect(getter).not.toHaveBeenCalled()
			expect(() =>
				ctx.events.group(() => ({
					// @ts-expect-error A group contains managed channels.
					tick: 0,
				})),
			).toThrow(/tick/)
			expect(() => ctx.events.group(() => Object.create({ tick: first }))).toThrow(/plain object/)
		})
	})

	it('borrows only the named channels read and releases each consumer’s grouped registrations', async () => {
		await withCoreInternalTestHost(async (host) => {
			const owner = await host.start(ChannelOwner)
			const bindChanged = vi.spyOn(bindable(owner.changed), CALLER_CONTEXT_BIND)
			const bindRoute = vi.spyOn(bindable(owner.route), CALLER_CONTEXT_BIND)
			host.add([RouteConsumer, GroupReader])
			await host.commit()
			const relay = host.require(RouteConsumer)
			const reader = host.require(GroupReader)
			const events = reader.owner.channels
			expect(reader.relay.channels).toBe(events)
			expect(reader.owner.channels).toBe(events)
			expect(events === relay.channels).toBe(false)
			expect(Object.isFrozen(events)).toBe(true)
			expect(Object.keys(events)).toEqual(['changed', 'route'])
			expect(bindChanged).not.toHaveBeenCalled()
			const previousRouteBinds = bindRoute.mock.calls.length
			const changed = events.changed
			expect(events.changed).toBe(changed)
			expect(bindChanged).toHaveBeenCalledTimes(1)
			expect(bindRoute).toHaveBeenCalledTimes(previousRouteBinds)
			expect(changed).toBe(reader.owner.changed)
			expect(owner.channels.changed).toBe(owner.changed)
			expect(reader.ctx.events.group(() => events)).toBe(events)

			const fromOwner = vi.fn()
			const fromRelay = vi.fn()
			const fromReader = vi.fn()
			owner.channels.changed.on(fromOwner)
			relay.channels.changed.on(fromRelay)
			changed.when((value) => value.length > 0).on(fromReader)
			expect(owner.channels.changed.emit('first')).toBe(3)
			const claim: ChainResult<Route> = await events.route.chain('plugin')
			expect(claim).toMatchObject({ handled: true, value: 'claimed' })
			const pending = changed.waitFor().catch((error: unknown) => error)
			host.remove(GroupReader)
			await host.commit()
			await expect(pending).resolves.toMatchObject({ message: "waitFor 'channel' cancelled" })
			expect(() => events.changed.on(fromReader)).toThrow(/disposed/i)
			expect(owner.channels.changed.emit('second')).toBe(2)
			host.remove(RouteConsumer)
			await host.commit()
			expect(owner.channels.changed.emit('third')).toBe(1)
			expect(fromOwner.mock.calls).toEqual([['first'], ['second'], ['third']])
			expect(fromRelay.mock.calls).toEqual([['first'], ['second']])
			expect(fromReader.mock.calls).toEqual([['first']])
		})
	})

	it('keeps dispatch on the source and detached subscriptions on each caller', async () => {
		const host = createCoreContextHost()
		const root = host.createRoot()
		const firstReader = host.createScope(root, 'first-reader')
		const reader = host.createScope(root, 'second-reader')
		try {
			const source = bindable(root.events.channel<readonly [value: number]>())
			const other = bindable(root.events.channel<readonly [value: number]>())
			const first = source[CALLER_CONTEXT_BIND](firstReader)
			const second = source[CALLER_CONTEXT_BIND](reader)
			const third = source[CALLER_CONTEXT_BIND](root)
			expect(first).not.toBe(second)
			expect(first[CALLER_CONTEXT_BIND](reader)).toBe(second)
			const { on: onFirst } = first
			const { on: onSecond } = second
			const seenFirst = vi.fn()
			const seenSecond = vi.fn()
			onFirst(seenFirst)
			onSecond(seenSecond)
			second.maxListeners = 4
			expect(source.maxListeners).toBe(4)
			const { emit: publish, count } = third
			expect(publish(1)).toBe(2)
			expect(count()).toBe(2)
			const otherView = other[CALLER_CONTEXT_BIND](reader)
			otherView.maxListeners = 5
			expect(otherView.emit(2)).toBe(0)
			expect(other.maxListeners).toBe(5)
			expect(source.maxListeners).toBe(4)
			await reader.effects.dispose()
			const emit = first.emit
			expect(emit(3)).toBe(1)
			expect(seenFirst.mock.calls).toEqual([[1], [3]])
			expect(seenSecond.mock.calls).toEqual([[1]])
		} finally {
			await firstReader.effects.dispose()
			await reader.effects.dispose()
			await root.effects.dispose()
		}
	})

	it('initializes the bus on first use and shares it only within the same root', async () => {
		const plan = createCoreContextHost()
		const root = plan.createRoot('first')
		const other = plan.createRoot('second')
		const owner = plan.createScope(root, 'subscriber')
		const failure = new Error('event logger unavailable')
		const logger = vi.spyOn(root.logger, 'with').mockImplementationOnce(() => {
			throw failure
		})
		const event = 'test:ambient-changed'
		try {
			const events = owner.events
			expect(events.ctx).toBe(owner)
			expect(Reflect.set(owner, 'events', root.events)).toBe(false)
			expect(Reflect.set(events, 'ctx', other)).toBe(false)
			expect(logger).not.toHaveBeenCalled()
			expect(() => events.bus.emit(event, 'first attempt')).toThrow(failure)

			const seen = vi.fn()
			events.bus.once(event, () => root.events.bus.emit(event, 'nested'))
			events.bus.on(event, seen)
			expect(other.events.bus.emit(event, 'isolated')).toBe(0)
			expect(root.events.bus.emit(event, 'outer')).toBe(2)
			expect(seen.mock.calls).toEqual([['nested'], ['outer']])
			expect(logger).toHaveBeenCalledTimes(2)

			await owner.effects.dispose()
			expect(root.events.bus.emit(event, 'removed')).toBe(0)
		} finally {
			logger.mockRestore()
			await Promise.all([owner.effects.dispose(), root.effects.dispose(), other.effects.dispose()])
		}
	})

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

	it('releases subscriptions made through a direct channel or a grouping getter on consumer stop', async () => {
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
			owner.ctx.events.bus.emit('test:ambient-changed', 'ambient-a')
			expect(consumer.seen).toEqual(['a'])
			expect(consumer.seenGrouped).toEqual(['a'])
			expect(consumer.seenStored).toEqual(['a'])
			expect(consumer.seenOnce).toEqual(['a'])
			expect(consumer.seenAt).toEqual(['a'])
			expect(consumer.seenFront).toEqual(['a'])
			expect(consumer.seenAmbient).toEqual(['ambient-a'])
			const pending = consumer.boundChannel!.waitFor().catch((error: unknown) => error)
			host.remove(ChannelConsumer)
			await host.commit()
			await expect(pending).resolves.toMatchObject({ message: "waitFor 'channel' cancelled" })
			expect(owner.changed.count()).toBe(0)
			expect(() => consumer.boundChannel!.on(() => undefined)).toThrow(/disposed/i)
			expect(() => consumer.boundChannel!.at('front').once(() => undefined)).toThrow(/disposed/i)
			expect(() => consumer.boundChannel!.waitFor()).toThrow(/disposed/i)
			expect(owner.changed.count()).toBe(0)
			owner.changed.emit('b')
			owner.ctx.events.bus.emit('test:ambient-changed', 'ambient-b')
			expect(consumer.seen).toEqual(['a'])
			expect(consumer.seenGrouped).toEqual(['a'])
			expect(consumer.seenStored).toEqual(['a'])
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
			publisher.ctx.events.bus.emit('test:ambient-changed', 'a')
			expect(listener.seen).toEqual(['a'])
			expect(listener.seenOnce).toEqual(['a'])
			expect(listener.seenAt).toEqual(['a'])
			const manuallyRemoved: string[] = []
			const unsubscribe = listener.ctx.events.bus.on('test:ambient-changed', (value) =>
				manuallyRemoved.push(value),
			)
			unsubscribe()
			publisher.ctx.events.bus.emit('test:ambient-changed', 'after-unsubscribe')
			expect(manuallyRemoved).toEqual([])

			const pending = listener.ctx.events.bus.waitFor('test:ambient-changed')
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
			expect(() =>
				listener.boundEvents!.bus.on('test:ambient-changed', (): void => undefined),
			).toThrow(/disposed/i)
			publisher.ctx.events.bus.emit('test:ambient-changed', 'b')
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
			const channel = ctx.events.channel<[string]>()
			const noop = () => {}
			const clear = () => {
				ctx.events.bus.on(event, noop)()
				ctx.events.bus.on(event, noop)
				expect(ctx.events.bus.off(event, noop)).toBe(true)
				channel.on(noop)
				channel.clear()
				const controller = new AbortController()
				ctx.events.bus.at(event, 0).on(noop, { signal: controller.signal })
				channel.at('front').once(noop, { signal: controller.signal })
				controller.abort()
				ctx.events.bus.on(event, noop, { signal: controller.signal })
			}
			for (let i = 0; i < 128; i++) {
				clear()
				ctx.events.bus.at(event, 'front').once(noop)
				channel.many(2, noop)
				const broadcast = ctx.events.bus.waitFor(event)
				const unicast = channel.waitFor()
				expect(ctx.events.bus.emit(event, 'match')).toBe(2)
				expect(channel.emit('match')).toBe(2)
				expect(channel.emit('second')).toBe(1)
				expect(await broadcast).toEqual(['match'])
				expect(await unicast).toEqual(['match'])
				expect(ctx.events.bus.emit(event, 'gone')).toBe(0)
				expect(channel.count()).toBe(0)
			}
			const cancelled = ctx.events.bus.waitFor(event)
			const cancellation = cancelled.catch((error: unknown) => error)
			cancelled.cancel()
			await expect(cancellation).resolves.toMatchObject({
				message: expect.stringContaining('cancelled'),
			})
			await expect(channel.waitFor({ timeout: 0 })).rejects.toThrow('timeout')
			const controller = new AbortController()
			const waiting = channel.waitFor({ signal: controller.signal })
			controller.abort(null)
			await expect(waiting).rejects.toBeNull()
			await expect(ctx.events.bus.waitFor(event, { signal: controller.signal })).rejects.toBeNull()
			const clearedWaiter = channel.waitFor()
			channel.clear()
			await expect(clearedWaiter).rejects.toThrow('cancelled')
			expect(countRegistrations()).toBe(initialRegistrations)
			expect(impl.stacks.flat().length).toBeLessThan(128)
		})
	})
})
