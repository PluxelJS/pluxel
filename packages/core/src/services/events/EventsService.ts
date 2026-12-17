import type { Context as PluxelContext } from '../../context/Context'
import {
	Eventure,
	type EmitSettledRecord,
	type EventureOptions,
	type EventurePosition,
	type EventureScope,
	type SubscriptionOptions,
	type EventArgs,
	type EventDescriptor,
	type EventListener,
	type EventResult,
	type WaitForOptions,
	type WaitForPromise,
	type Unsubscribe,
} from 'eventure'
import {
	createEventChannel,
	groupEventChannels,
	type EventChannel,
	type EventChannelFields,
} from './EventChannel'
import {
	ownEventScope,
	ownEventSubscription,
	ownEventWaiter,
	withEventLogger,
} from './event-support'

/**
 * Ambient event vocabulary shared by a Core host.
 *
 * Plugin packages extend this interface through module augmentation of `@pluxel/core`.
 */
export interface Events {}

export type EventsConfig = Readonly<Omit<EventureOptions, 'logger'>>

type CreateChannel = <D extends EventDescriptor>(config?: EventsConfig) => EventChannel<D>

/** Host-wide ambient event bus (no DI edge). Subscriptions are owned by `ctx.caller ?? ctx`. */
export type EventsBus = Pick<
	Eventure<Events>,
	'on' | 'off' | 'once' | 'many' | 'at' | 'when' | 'waitFor' | 'emit' | 'emitAll' | 'emitSettled'
>

export interface EventsService {
	readonly ctx: PluxelContext
	/** Create an independent provider channel on this Context. The factory can be passed by value. */
	readonly channel: CreateChannel
	/** Build a named group once using the same Context-bound channel factory. */
	group<const T extends EventChannelFields<T>>(define: (channel: CreateChannel) => T): Readonly<T>
	/** Host-wide ambient event bus (no DI edge). */
	readonly bus: EventsBus
}

class EventsBusView implements EventsBus {
	readonly #ctx: PluxelContext
	readonly #getBackend: () => Eventure<Events>

	constructor(ctx: PluxelContext, getBackend: () => Eventure<Events>) {
		this.#ctx = ctx
		this.#getBackend = getBackend
		Object.freeze(this)
	}

	private get owner(): PluxelContext {
		return this.#ctx.caller ?? this.#ctx
	}

	on<K extends keyof Events>(
		event: K,
		listener: EventListener<Events[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		return ownEventSubscription(this.owner, this.#getBackend().on(event, listener, options))
	}

	off<K extends keyof Events>(event: K, listener: EventListener<Events[K]>): boolean {
		return this.#getBackend().off(event, listener)
	}

	once<K extends keyof Events>(
		event: K,
		listener: EventListener<Events[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		return ownEventSubscription(this.owner, this.#getBackend().once(event, listener, options))
	}

	many<K extends keyof Events>(
		event: K,
		times: number,
		listener: EventListener<Events[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		return ownEventSubscription(
			this.owner,
			this.#getBackend().many(event, times, listener, options),
		)
	}

	when<K extends keyof Events>(
		event: K,
		predicate: (...args: EventArgs<Events[K]>) => boolean | void,
	): EventureScope<Events, K> {
		return ownEventScope<Events[K], EventurePosition<Events, K>>(
			this.owner,
			this.#getBackend().when(event, predicate),
		)
	}

	at<K extends keyof Events>(
		event: K,
		position: EventurePosition<Events, K>,
	): EventureScope<Events, K> {
		return ownEventScope<Events[K], EventurePosition<Events, K>>(
			this.owner,
			this.#getBackend().at(event, position),
		)
	}

	waitFor<K extends keyof Events>(
		event: K,
		options?: WaitForOptions<Events[K]>,
	): WaitForPromise<Events[K]> {
		return ownEventWaiter(this.owner, this.#getBackend().waitFor(event, options))
	}

	emit<K extends keyof Events>(event: K, ...args: EventArgs<Events[K]>): number {
		return this.#getBackend().emit(event, ...args)
	}

	emitAll<K extends keyof Events>(
		event: K,
		...args: EventArgs<Events[K]>
	): Promise<Awaited<EventResult<Events[K]>>[]> {
		return this.#getBackend().emitAll(event, ...args)
	}

	emitSettled<K extends keyof Events>(
		event: K,
		...args: EventArgs<Events[K]>
	): Promise<EmitSettledRecord<EventListener<Events[K]>, Awaited<EventResult<Events[K]>>>[]> {
		return this.#getBackend().emitSettled(event, ...args)
	}
}

/**
 * @internal Context-bound creation of provider channels and access to the root ambient event bus.
 */
export class EventsServiceView implements EventsService {
	readonly ctx: PluxelContext
	readonly bus: EventsBus
	#channel?: CreateChannel

	constructor(ctx: PluxelContext, getBackend: () => Eventure<Events>) {
		this.ctx = ctx
		this.bus = new EventsBusView(ctx, getBackend)
		Object.freeze(this)
	}

	get channel(): CreateChannel {
		return (this.#channel ??= <D extends EventDescriptor>(config?: EventsConfig) =>
			createEventChannel<D>(this.ctx, config))
	}

	group<const T extends EventChannelFields<T>>(define: (channel: CreateChannel) => T): Readonly<T> {
		return groupEventChannels(define(this.channel))
	}
}

/** @internal Root backing factory used by the compiled Core Context plan. */
export function createEventsBackend(ctx: PluxelContext, config?: EventsConfig): Eventure<Events> {
	return new Eventure(withEventLogger(ctx, config))
}
