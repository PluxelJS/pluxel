import type { Context } from '../../context/Context'
import { CALLER_CONTEXT_BIND } from '../../plugins/composition/symbols'
import {
	EvtChannel as BaseEvtChannel,
	type EventDescriptor,
	type EventListener,
	type EvtChannelPosition,
	type EvtChannelScope,
	type SubscriptionOptions,
	type WaitForOptions,
	type WaitForPromise,
} from 'eventure'
import type { EventsServiceConfig } from './EventsService'
import {
	ownEventScope,
	ownEventSubscription,
	ownEventWaiter,
	withEventLogger,
} from './event-support'

/** A named event protocol created by the provider's Context. */
export interface EvtChannel<D extends EventDescriptor> extends Pick<
	BaseEvtChannel<D>,
	keyof BaseEvtChannel<D>
> {
	readonly ctx: Context
}

export type EvtChannelFields<T> = object & { [K in keyof T]: EvtChannel<EventDescriptor> }
export type BindableChannel<D extends EventDescriptor> = EvtChannel<D> & {
	[CALLER_CONTEXT_BIND](caller: Context): BindableChannel<D>
}

const registrationMethods = ['on', 'once', 'many', 'when', 'at', 'waitFor'] as const
const registrations = new WeakMap<object, { source: BaseEvtChannel; owner: Context }>()
const channelGroups = new WeakSet<object>()

export function createEvtChannel<D extends EventDescriptor>(
	ctx: Context,
	config?: EventsServiceConfig,
): EvtChannel<D> {
	return new ManagedChannel<D>(ctx, config)
}

class ManagedChannel<D extends EventDescriptor> extends BaseEvtChannel<D> {
	readonly #ctx: Context
	#views?: WeakMap<Context, BindableChannel<D>>
	#dispatch?: ReturnType<typeof bindDispatch<D>>

	constructor(ctx: Context, config?: EventsServiceConfig) {
		super(withEventLogger(ctx, config))
		this.#ctx = ctx
		registrations.set(this, { source: this, owner: ctx.caller ?? ctx })
	}

	get ctx(): Context {
		return this.#ctx
	}

	override on(listener: EventListener<D>, options?: SubscriptionOptions) {
		const { source, owner } = registrations.get(this)!
		return ownEventSubscription(owner, super.on.call(source, listener, options))
	}

	override once(listener: EventListener<D>, options?: SubscriptionOptions) {
		const { source, owner } = registrations.get(this)!
		return ownEventSubscription(owner, super.once.call(source, listener, options))
	}

	override many(times: number, listener: EventListener<D>, options?: SubscriptionOptions) {
		const { source, owner } = registrations.get(this)!
		return ownEventSubscription(owner, super.many.call(source, times, listener, options))
	}

	override when(predicate: Parameters<BaseEvtChannel<D>['when']>[0]): EvtChannelScope<D> {
		const { source, owner } = registrations.get(this)!
		return ownEventScope<D, EvtChannelPosition>(owner, super.when.call(source, predicate))
	}

	override at(position: EvtChannelPosition): EvtChannelScope<D> {
		const { source, owner } = registrations.get(this)!
		return ownEventScope<D, EvtChannelPosition>(owner, super.at.call(source, position))
	}

	override waitFor(options?: WaitForOptions<D>): WaitForPromise<D> {
		const { source, owner } = registrations.get(this)!
		return ownEventWaiter(owner, super.waitFor.call(source, options))
	}

	[CALLER_CONTEXT_BIND](caller: Context): BindableChannel<D> {
		const views = (this.#views ??= new WeakMap())
		const existing = views.get(caller)
		if (existing) return existing
		const view: BindableChannel<D> = Object.create((this.#dispatch ??= bindDispatch(this)))
		for (const method of registrationMethods) {
			Object.defineProperty(view, method, { value: this[method].bind(view) })
		}
		registrations.set(view, { source: this, owner: caller })
		views.set(caller, Object.freeze(view))
		return view
	}
}

/** Every borrower dispatches on the original native channel. Only registration needs its own receiver. */
function bindDispatch<D extends EventDescriptor>(source: ManagedChannel<D>) {
	return Object.freeze({
		ctx: source.ctx,
		get maxListeners() {
			return source.maxListeners
		},
		set maxListeners(count: number) {
			source.maxListeners = count
		},
		emit: source.emit.bind(source),
		emitAll: source.emitAll.bind(source),
		emitSettled: source.emitSettled.bind(source),
		chain: source.chain.bind(source),
		fire: source.fire.bind(source),
		fireAsync: source.fireAsync.bind(source),
		waterfall: source.waterfall.bind(source),
		count: source.count.bind(source),
		listeners: source.listeners.bind(source),
		clear: source.clear.bind(source),
		off: source.off.bind(source),
		[CALLER_CONTEXT_BIND]: source[CALLER_CONTEXT_BIND].bind(source),
	} satisfies Omit<BindableChannel<D>, (typeof registrationMethods)[number]>)
}

export function groupEvtChannels<const T extends EvtChannelFields<T>>(fields: T): Readonly<T> {
	if (channelGroups.has(fields)) return fields
	if (!fields || typeof fields !== 'object') {
		throw new TypeError('events.group expects a plain object of channels')
	}
	const prototype = Object.getPrototypeOf(fields)
	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError('events.group expects a plain object of channels')
	}
	let views: WeakMap<Context, Readonly<T>> | undefined
	const source = create()
	for (const key of Reflect.ownKeys(fields)) {
		const field = Object.getOwnPropertyDescriptor(fields, key)!
		if (key === CALLER_CONTEXT_BIND || !('value' in field) || !registrations.has(field.value)) {
			throw new TypeError(
				`events.group member ${String(key)} must be a managed channel data property`,
			)
		}
		Object.defineProperty(source, key, field)
	}
	return Object.freeze(source)

	function create(): T {
		const group = Object.create(prototype, { [CALLER_CONTEXT_BIND]: { value: bind } })
		channelGroups.add(group)
		return group
	}

	function bind(caller: Context): Readonly<T> {
		const cache = (views ??= new WeakMap())
		const existing = cache.get(caller)
		if (existing) return existing
		const view = create()
		for (const key of Reflect.ownKeys(source)) {
			if (key === CALLER_CONTEXT_BIND) continue
			const field = Object.getOwnPropertyDescriptor(source, key)!
			const channel: BindableChannel<EventDescriptor> = field.value
			let bound: EvtChannel<EventDescriptor> | undefined
			Object.defineProperty(view, key, {
				enumerable: field.enumerable,
				get: () => (bound ??= channel[CALLER_CONTEXT_BIND](caller)),
			})
		}
		Object.freeze(view)
		cache.set(caller, view)
		return view
	}
}
