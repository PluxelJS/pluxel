import { ChannelListenerScope, type EvtChannelPosition, type EvtChannelScope } from './channelScope'
import {
	copyWithoutIndex,
	insertListenerCopy,
	createWrapHelper,
	resolveEventureOptions,
	EMPTY_LISTENERS,
	ORIGFUNC,
	onSyncError,
} from './core/listener'
import {
	encodeListenerPosition,
	subscriptionSignal,
	normalizeMaxListeners,
	noopSubscription,
	POS_BACK,
	POS_FRONT,
	type PositionKind,
	resolveListenerPosition,
	type Subscription,
	type Subscriptions,
	createSubscription,
	locateSubscription,
	insertSubscription,
	withoutSubscription,
	registrationAt,
	endSubscription,
	endSubscriptions,
} from './core/registration'
import { runChain, type ChainResult } from './ext/chain'
import { emitAllFromListeners, emitSettledFromListeners } from './ext/emitShared'
import {
	type FireAsyncRecord,
	type FireSyncRecord,
	fireAsyncFromListeners,
	fireFromListeners,
} from './ext/fireShared'
import {
	assertGuardPredicate,
	createLimitedListener,
	type GuardPredicate,
	normalizeTimes,
} from './ext/limitSingle'
import { waitForSingle, type WaitForOptions, type WaitForPromise } from './ext/waitForSingle'
import { runWaterfall, type WaterfallArgs, type WaterfallResult } from './ext/waterfallShared'
import type { Logger } from './logger'
import type {
	Awaitable,
	ErrorPolicy,
	EventArgs,
	EventDescriptor,
	EventureOptions,
	EventListener,
	EventResult,
	EmitSettledRecord,
	SubscriptionOptions,
	Unsubscribe,
} from './types'

export type { EvtChannelPosition, EvtChannelScope } from './channelScope'

export class EvtChannel<D extends EventDescriptor = EventDescriptor> {
	#listeners: readonly EventListener<D>[] = EMPTY_LISTENERS
	#subscriptions?: Subscriptions

	protected _maxListeners = 10
	get maxListeners(): number {
		return this._maxListeners
	}
	set maxListeners(count: number) {
		this._maxListeners = normalizeMaxListeners(count)
	}

	protected _logger: Logger
	protected _errorPolicy: ErrorPolicy

	protected _wrap: <T extends (...args: any[]) => any>(listener: T) => T

	constructor(options?: EventureOptions) {
		const resolved = resolveEventureOptions(options)
		this._logger = resolved.logger
		this._errorPolicy = resolved.errorPolicy
		this._wrap = createWrapHelper(resolved)
	}

	protected _onSyncError(err: unknown): void {
		onSyncError(err, this._errorPolicy, this._logger)
	}

	protected _insert(
		fn: EventListener<D>,
		posKind: PositionKind,
		posValue: number | ((ctx: { count: number }) => number),
		signal?: AbortSignal,
	): Unsubscribe {
		if (posKind === POS_BACK) return this._append(fn, signal)
		if (signal?.aborted === true) return noopSubscription
		const count = this.#listeners.length
		const position = posKind === POS_FRONT ? 0 : resolveListenerPosition(posValue, { count })
		return this.registerListener(fn, position, signal)
	}

	protected _append(fn: EventListener<D>, signal?: AbortSignal): Unsubscribe {
		return this.registerListener(fn, undefined, signal)
	}

	private registerListener(
		fn: EventListener<D>,
		position: number | undefined,
		signal?: AbortSignal,
	): Unsubscribe {
		if (signal?.aborted === true) return noopSubscription
		const count = this.#listeners.length
		const index = position === undefined ? count : Math.min(position, count)
		const subscription = createSubscription(this.removeSubscription, undefined, signal)
		const next = insertListenerCopy(this.#listeners, index, fn)
		this.#subscriptions = insertSubscription(this.#subscriptions, index, subscription)
		this.#listeners = next

		const maxListeners = this._maxListeners
		if (maxListeners !== 0 && next.length > maxListeners) {
			try {
				this._logger.warn(
					`MaxListenersExceededWarning(remind memory leak): channel has ${next.length} listeners that exceed ${this._maxListeners}`,
				)
			} catch (error) {
				subscription()
				throw error
			}
		}

		return subscription
	}

	protected _add(
		listener: EventListener<D>,
		times: number,
		posKind: PositionKind,
		posValue: number | ((ctx: { count: number }) => number),
		predicate?: GuardPredicate<D>,
		signal?: AbortSignal,
	): Unsubscribe {
		if (signal !== undefined && signal.aborted) return noopSubscription

		const wrapped = this._wrap(listener)
		if (times === 0 && predicate === undefined) {
			return posKind === POS_BACK
				? this._append(wrapped, signal)
				: this._insert(wrapped, posKind, posValue, signal)
		}

		// A warning can emit before the registration method hands back its unsubscribe handle.
		let unsubscribe = () => {
			this._offRegistered(fn)
		}
		const fn = createLimitedListener(wrapped, times, predicate, () => unsubscribe())
		Object.defineProperty(fn, ORIGFUNC, { value: listener, writable: false })
		const subscription = this._insert(fn, posKind, posValue, signal)
		unsubscribe = subscription
		return subscription
	}

	public on(listener: EventListener<D>, options?: SubscriptionOptions): Unsubscribe {
		return this._append(this._wrap(listener), subscriptionSignal(options))
	}

	public off(listener: EventListener<D>): boolean {
		return this._offBy(listener, false)
	}

	protected _offRegistered(listener: EventListener<D>): boolean {
		return this._offBy(listener, true)
	}

	protected _offBy(listener: EventListener<D>, exact: boolean): boolean {
		const prev = this.#listeners
		for (let i = 0; i < prev.length; i++) {
			const fn = prev[i] as any
			if (fn === listener || (!exact && fn[ORIGFUNC] === listener)) {
				const removed = registrationAt(this.#subscriptions!, i)
				this.detachListener(i)
				endSubscription(removed)
				return true
			}
		}
		return false
	}

	private readonly removeSubscription = (_key: undefined, subscription: Subscription): void => {
		const index = locateSubscription(this.#subscriptions, subscription)
		if (index >= 0) this.detachListener(index)
	}

	private detachListener(index: number): void {
		const handles = this.#subscriptions!
		this.#listeners =
			this.#listeners.length === 1 ? EMPTY_LISTENERS : copyWithoutIndex(this.#listeners, index)
		this.#subscriptions = withoutSubscription(handles, index)
	}

	public clear(): void {
		const previous = this.#subscriptions
		this.#listeners = EMPTY_LISTENERS
		this.#subscriptions = undefined
		if (previous) endSubscriptions(previous)
	}

	public emit(...args: EventArgs<D>): number {
		const listeners: readonly ((...payload: any[]) => unknown)[] = this.#listeners
		const count = listeners.length
		if (count === 0) return 0
		if (count === 1) {
			const listener = listeners[0]!
			try {
				if (args.length === 1) listener(args[0])
				else listener(...args)
			} catch (err) {
				this._onSyncError(err)
			}
			return 1
		}

		// Advance before invoking so a handled error resumes at the next listener in this snapshot.
		let nextIndex = 0
		do {
			try {
				if (args.length === 1) {
					const arg = args[0]
					while (nextIndex < count) {
						const listener = listeners[nextIndex++]!
						listener(arg)
					}
				} else {
					while (nextIndex < count) {
						const listener = listeners[nextIndex++]!
						listener(...args)
					}
				}
			} catch (err) {
				this._onSyncError(err)
			}
		} while (nextIndex < count)
		return count
	}

	public emitAll(...args: EventArgs<D>): Promise<Awaited<EventResult<D>>[]> {
		return emitAllFromListeners(this.#listeners, args)
	}

	public emitSettled(
		...args: EventArgs<D>
	): Promise<EmitSettledRecord<EventListener<D>, Awaited<EventResult<D>>>[]> {
		return emitSettledFromListeners(this.#listeners, args)
	}

	public count(): number {
		return this.#listeners.length
	}

	public listeners(): EventListener<D>[] {
		return this.#listeners.slice()
	}

	public once(listener: EventListener<D>, options?: SubscriptionOptions): Unsubscribe {
		return this._add(listener, 1, POS_BACK, 0, undefined, subscriptionSignal(options))
	}

	public many(
		times: number,
		listener: EventListener<D>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		normalizeTimes(times)
		return this._add(listener, times, POS_BACK, 0, undefined, subscriptionSignal(options))
	}

	protected _scope(
		posKind: PositionKind,
		posValue: number | ((ctx: { count: number }) => number),
		predicate?: GuardPredicate<D>,
	): EvtChannelScope<D> {
		const add = (
			listener: EventListener<D>,
			times: number,
			scopePosKind: PositionKind,
			scopePosValue: number | ((ctx: { count: number }) => number),
			scopePredicate?: GuardPredicate<D>,
			signal?: AbortSignal,
		) => this._add(listener, times, scopePosKind, scopePosValue, scopePredicate, signal)
		return new ChannelListenerScope(add, posKind, posValue, predicate)
	}

	public when(predicate: GuardPredicate<D>): EvtChannelScope<D> {
		assertGuardPredicate(predicate)
		return this._scope(POS_BACK, 0, predicate)
	}

	public at(position: EvtChannelPosition): EvtChannelScope<D> {
		const [encodedKind, encodedValue] = encodeListenerPosition(position)
		return this._scope(encodedKind, encodedValue)
	}

	public waitFor(options?: WaitForOptions<D>): WaitForPromise<D> {
		const register = (listener: EventListener<D>, signal?: AbortSignal) =>
			this._append(listener, signal)
		return waitForSingle(register, options, 'channel')
	}

	public chain(...args: EventArgs<D>): Awaitable<ChainResult<D>> {
		return runChain<D>(this.#listeners, args)
	}

	public fire(...args: EventArgs<D>): Generator<FireSyncRecord<D>> {
		return fireFromListeners(this.#listeners, args)
	}

	public fireAsync(...args: EventArgs<D>): AsyncGenerator<FireAsyncRecord<D>> {
		return fireAsyncFromListeners(this.#listeners, args)
	}

	public waterfall(...args: WaterfallArgs<D>): WaterfallResult<D> {
		return runWaterfall<D>(this.#listeners, args)
	}
}
