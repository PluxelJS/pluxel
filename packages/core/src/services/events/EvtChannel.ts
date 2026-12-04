import type { Context as PluxelContext } from '../../context/Context'
import { CALLER_CONTEXT_BIND } from '../../plugins/composition/symbols'
import {
	EvtChannel as BaseEvtChannel,
	type EventDescriptor,
	type EventListener,
	type EvtChannelPosition,
	type EvtChannelScope,
	type WaitForOptions,
	type WaitForPromise,
	type SubscriptionOptions,
	type Unsubscribe,
} from 'eventure'
import type { EventsServiceConfig } from './EventsService'
import { deferEventCleanup, ownEventWaiter, withEventLogger } from './event-support'

const REGISTRATION_METHODS = new Set<PropertyKey>([
	'on',
	'onFront',
	'onAt',
	'once',
	'onceFront',
	'many',
	'manyFront',
	'at',
	'when',
	'waitFor',
])

// Source and caller views share the vendor channel while each owns its registrations.
const registrations = new WeakMap<object, { source: BaseEvtChannel; owner: PluxelContext }>()
type EventPredicate<D extends EventDescriptor> = (
	...args: Parameters<EventListener<D>>
) => boolean | void

/** Named, capability-owned event channel for explicit public protocols. */
export class EvtChannel<D extends EventDescriptor> extends BaseEvtChannel<D> {
	readonly #ownerContext: PluxelContext
	private readonly callerViews = new WeakMap<PluxelContext, EvtChannel<D>>()

	constructor(ctx: PluxelContext, config?: EventsServiceConfig) {
		super(withEventLogger(ctx, config))
		this.#ownerContext = ctx
		registrations.set(this, { source: this, owner: ctx.caller ?? ctx })
	}

	get ctx(): PluxelContext {
		return this.#ownerContext
	}

	override on(
		listener: EventListener<D>,
		options?: SubscriptionOptions & { prepend?: boolean },
	): Unsubscribe {
		if (options?.prepend) return this.onFront(listener, options)
		const { source, owner } = registrations.get(this)!
		return ownSubscription(owner, super.on.call(source, listener, options))
	}

	override once(
		listener: EventListener<D>,
		predicateOrOptions?: EventPredicate<D> | SubscriptionOptions,
	): Unsubscribe {
		if (typeof predicateOrOptions === 'function')
			return this.when(predicateOrOptions).once(listener)
		const { source, owner } = registrations.get(this)!
		return ownSubscription(owner, super.once.call(source, listener, predicateOrOptions))
	}

	override many(
		times: number,
		listener: EventListener<D>,
		predicateOrOptions?: EventPredicate<D> | SubscriptionOptions,
	): Unsubscribe {
		if (typeof predicateOrOptions === 'function')
			return this.when(predicateOrOptions).many(times, listener)
		const { source, owner } = registrations.get(this)!
		return ownSubscription(owner, super.many.call(source, times, listener, predicateOrOptions))
	}

	override when(predicate?: EventPredicate<D>): EvtChannelScope<D> {
		const { source, owner } = registrations.get(this)!
		return ownedScope(
			owner,
			predicate ? super.when.call(source, predicate) : super.at.call(source, 'back'),
		)
	}

	override at(position: EvtChannelPosition): EvtChannelScope<D> {
		const { source, owner } = registrations.get(this)!
		return ownedScope(owner, super.at.call(source, position))
	}

	override waitFor(options?: WaitForOptions<D>): WaitForPromise<D> {
		const { source, owner } = registrations.get(this)!
		return ownEventWaiter(owner, super.waitFor.call(source, options))
	}

	onFront(listener: EventListener<D>, options?: SubscriptionOptions): Unsubscribe {
		return this.at('front').on(listener, options)
	}

	onAt(
		options: { at: number | ((ctx: { count: number }) => number); signal?: AbortSignal },
		listener: EventListener<D>,
	): Unsubscribe {
		return this.at(options.at).on(listener, { signal: options.signal })
	}

	onceFront(listener: EventListener<D>, predicate?: EventPredicate<D>): Unsubscribe {
		const scope = this.at('front')
		return predicate ? scope.when(predicate).once(listener) : scope.once(listener)
	}

	manyFront(times: number, listener: EventListener<D>, predicate?: EventPredicate<D>): Unsubscribe {
		const scope = this.at('front')
		return predicate ? scope.when(predicate).many(times, listener) : scope.many(times, listener)
	}

	/** @internal Used by injected Plugin caller views; not an author-facing event API. */
	[CALLER_CONTEXT_BIND](caller: PluxelContext): EvtChannel<D> {
		const existing = this.callerViews.get(caller)
		if (existing) return existing
		const view = createCallerChannelView(this)
		registrations.set(view, { source: this, owner: caller })
		this.callerViews.set(caller, view)
		return view
	}
}

function ownSubscription(owner: PluxelContext, unsubscribe: Unsubscribe): Unsubscribe {
	deferEventCleanup(owner, unsubscribe)
	return unsubscribe
}

function ownedScope<D extends EventDescriptor>(
	owner: PluxelContext,
	scope: EvtChannelScope<D>,
): EvtChannelScope<D> {
	return Object.freeze({
		on: (listener: EventListener<D>, options?: SubscriptionOptions) =>
			ownSubscription(owner, scope.on(listener, options)),
		once: (listener: EventListener<D>, options?: SubscriptionOptions) =>
			ownSubscription(owner, scope.once(listener, options)),
		many: (times: number, listener: EventListener<D>, options?: SubscriptionOptions) =>
			ownSubscription(owner, scope.many(times, listener, options)),
		when: (predicate: EventPredicate<D>) => ownedScope(owner, scope.when(predicate)),
		at: (position: EvtChannelPosition) => ownedScope(owner, scope.at(position)),
	})
}

/** Compile one ordinary, cached facade so hot channel operations remain Proxy-free. */
function createCallerChannelView<D extends EventDescriptor>(source: EvtChannel<D>): EvtChannel<D> {
	const view = Object.create(Object.getPrototypeOf(source)) as EvtChannel<D>
	const defined = new Set<PropertyKey>()
	let prototype = Object.getPrototypeOf(source) as object | null
	while (prototype && prototype !== Object.prototype) {
		for (const property of Reflect.ownKeys(prototype)) {
			if (property === 'constructor' || defined.has(property)) continue
			defined.add(property)
			const descriptor = Reflect.getOwnPropertyDescriptor(prototype, property)
			if (!descriptor) continue
			if ('value' in descriptor && typeof descriptor.value === 'function') {
				const method = descriptor.value as Function
				const receiver = REGISTRATION_METHODS.has(property) ? view : source
				Object.defineProperty(view, property, {
					value: method.bind(receiver),
					writable: false,
					configurable: false,
				})
				continue
			}
			Object.defineProperty(view, property, {
				get: descriptor.get ? () => Reflect.apply(descriptor.get!, source, []) : undefined,
				set: descriptor.set
					? (value: unknown) => Reflect.apply(descriptor.set!, source, [value])
					: undefined,
				configurable: false,
			})
		}
		prototype = Object.getPrototypeOf(prototype) as object | null
	}
	return Object.preventExtensions(view)
}
