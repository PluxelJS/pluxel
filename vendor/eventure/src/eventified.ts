// eventified.ts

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
	finishAll,
} from './core/registration'
import { EventureListenerScope, type EventurePosition, type EventureScope } from './eventureScope'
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
	IEventMap,
	SubscriptionOptions,
	Unsubscribe,
} from './types'

type WFKeys<E extends IEventMap<E>> = {
	[K in keyof E]: WaterfallArgs<E[K]> extends never ? never : K
}[keyof E]

export type { EventurePosition, EventureScope } from './eventureScope'

interface ListenerGroup {
	listeners: readonly ((...args: any[]) => any)[]
	subscriptions: Subscriptions
}

export class Eventure<E extends IEventMap<E> = Record<string | symbol, EventDescriptor>> {
	// 事件 → 监听器列表（不可变写入，emit 避免 slice）
	#listeners = new Map<keyof E, ListenerGroup>()

	protected _maxListeners = 10
	get maxListeners() {
		return this._maxListeners
	}
	set maxListeners(count: number) {
		this._maxListeners = normalizeMaxListeners(count)
	}

	protected _logger: Logger
	protected _errorPolicy: ErrorPolicy
	/** 预构建包装器，热路径零分配 */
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

	#readListeners<K extends keyof E>(event: K): readonly EventListener<E[K]>[] {
		return this.#listeners.get(event)?.listeners ?? EMPTY_LISTENERS
	}

	protected _insert<K extends keyof E>(
		event: K,
		fn: EventListener<E[K]>,
		posKind: PositionKind,
		posValue: number | ((ctx: { count: number; event: K }) => number),
		signal?: AbortSignal,
	): Unsubscribe {
		if (posKind === POS_BACK) return this._append(event, fn, signal)
		if (signal?.aborted === true) return noopSubscription
		const count = this.#listeners.get(event)?.listeners.length ?? 0
		const position = posKind === POS_FRONT ? 0 : resolveListenerPosition(posValue, { count, event })
		return this.registerListener(event, fn, position, signal)
	}

	protected _append<K extends keyof E>(
		event: K,
		fn: EventListener<E[K]>,
		signal?: AbortSignal,
	): Unsubscribe {
		return this.registerListener(event, fn, undefined, signal)
	}

	private registerListener<K extends keyof E>(
		event: K,
		fn: EventListener<E[K]>,
		position: number | undefined,
		signal?: AbortSignal,
	): Unsubscribe {
		if (signal?.aborted === true) return noopSubscription
		const live = this.#listeners.get(event)
		const count = live?.listeners.length ?? 0
		const index = position === undefined ? count : Math.min(position, count)
		const subscription = createSubscription(this.removeSubscription, event, signal)
		const next = insertListenerCopy(live?.listeners, index, fn)
		if (live) {
			live.listeners = next
			live.subscriptions = insertSubscription(live.subscriptions, index, subscription)
		} else {
			this.#listeners.set(event, { listeners: next, subscriptions: subscription })
		}

		const maxListeners = this._maxListeners
		if (maxListeners !== 0 && next.length > maxListeners) {
			try {
				this._logger.warn(
					`MaxListenersExceededWarning(remind memory leak): '${String(event)}' has ${next.length} listeners that exceed ${this._maxListeners}`,
				)
			} catch (error) {
				subscription()
				throw error
			}
		}

		return subscription
	}

	protected _add<K extends keyof E>(
		event: K,
		listener: EventListener<E[K]>,
		times: number,
		posKind: PositionKind,
		posValue: number | ((ctx: { count: number; event: K }) => number),
		predicate?: GuardPredicate<E[K]>,
		signal?: AbortSignal,
	): Unsubscribe {
		if (signal !== undefined && signal.aborted) return noopSubscription

		const wrapped = this._wrap(listener)
		if (times === 0 && predicate === undefined) {
			return posKind === POS_BACK
				? this._append(event, wrapped, signal)
				: this._insert(event, wrapped, posKind, posValue, signal)
		}

		// A warning can emit before the registration method hands back its unsubscribe handle.
		let unsubscribe = () => {
			this._offRegistered(event, fn)
		}
		const fn = createLimitedListener(wrapped, times, predicate, () => unsubscribe())
		Object.defineProperty(fn, ORIGFUNC, { value: listener, writable: false })
		const subscription = this._insert(event, fn, posKind, posValue, signal)
		unsubscribe = subscription
		return subscription
	}

	public on<K extends keyof E>(
		event: K,
		listener: EventListener<E[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		return this._append(event, this._wrap(listener), subscriptionSignal(options))
	}

	/** 移除单个监听器；返回是否真的移除了一个条目 */
	public off<K extends keyof E>(event: K, listener: EventListener<E[K]>): boolean {
		return this._offBy(event, listener, false)
	}

	protected _offRegistered<K extends keyof E>(event: K, listener: EventListener<E[K]>): boolean {
		return this._offBy(event, listener, true)
	}

	protected _offBy<K extends keyof E>(
		event: K,
		listener: EventListener<E[K]>,
		exact: boolean,
	): boolean {
		const group = this.#listeners.get(event)
		if (!group) return false
		const prev = group.listeners
		for (let i = 0; i < prev.length; i++) {
			const fn = prev[i] as any
			if (fn === listener || (!exact && fn[ORIGFUNC] === listener)) {
				const removed = registrationAt(group.subscriptions, i)
				this.detachListener(event, group, i)
				endSubscription(removed)
				return true
			}
		}
		return false
	}

	private readonly removeSubscription = (event: keyof E, subscription: Subscription): void => {
		const live = this.#listeners.get(event)
		if (!live) return
		const index = locateSubscription(live.subscriptions, subscription)
		if (index >= 0) this.detachListener(event, live, index)
	}

	private detachListener(event: keyof E, live: ListenerGroup, index: number): void {
		if (live.listeners.length === 1) this.#listeners.delete(event)
		else {
			live.listeners = copyWithoutIndex(live.listeners, index)
			live.subscriptions = withoutSubscription(live.subscriptions, index)!
		}
	}

	public clear(event?: keyof E): void {
		if (event === undefined) {
			const previous = this.#listeners
			this.#listeners = new Map()
			finishAll(previous.values(), (group) => endSubscriptions(group.subscriptions))
		} else {
			const previous = this.#listeners.get(event)
			this.#listeners.delete(event)
			if (previous) endSubscriptions(previous.subscriptions)
		}
	}

	public emit<K extends keyof E>(event: K, ...args: EventArgs<E[K]>): number {
		const listeners: readonly ((...payload: any[]) => unknown)[] | undefined =
			this.#listeners.get(event)?.listeners
		if (!listeners || listeners.length === 0) return 0

		const count = listeners.length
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

	public emitAll<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): Promise<Awaited<EventResult<E[K]>>[]> {
		return emitAllFromListeners(this.#listeners.get(event)?.listeners, args)
	}

	public emitSettled<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): Promise<EmitSettledRecord<EventListener<E[K]>, Awaited<EventResult<E[K]>>>[]> {
		return emitSettledFromListeners(this.#listeners.get(event)?.listeners, args)
	}

	public count(event: keyof E): number {
		return this.#listeners.get(event)?.listeners.length ?? 0
	}
	public events(): (keyof E)[] {
		return Array.from(this.#listeners.keys())
	}
	public listeners<K extends keyof E>(event: K): EventListener<E[K]>[] {
		return this.#listeners.get(event)?.listeners.slice() ?? []
	}

	public once<K extends keyof E>(
		event: K,
		listener: EventListener<E[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		return this._add(event, listener, 1, POS_BACK, 0, undefined, subscriptionSignal(options))
	}

	public many<K extends keyof E>(
		event: K,
		times: number,
		listener: EventListener<E[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		normalizeTimes(times)
		return this._add(event, listener, times, POS_BACK, 0, undefined, subscriptionSignal(options))
	}

	protected _scope<K extends keyof E>(
		event: K,
		posKind: PositionKind,
		posValue: number | ((ctx: { count: number; event: K }) => number),
		predicate?: GuardPredicate<E[K]>,
	): EventureScope<E, K> {
		const add = (
			listener: EventListener<E[K]>,
			times: number,
			scopePosKind: PositionKind,
			scopePosValue: number | ((ctx: { count: number; event: K }) => number),
			scopePredicate?: GuardPredicate<E[K]>,
			signal?: AbortSignal,
		) => this._add(event, listener, times, scopePosKind, scopePosValue, scopePredicate, signal)
		return new EventureListenerScope(add, posKind, posValue, predicate)
	}

	public when<K extends keyof E>(event: K, predicate: GuardPredicate<E[K]>): EventureScope<E, K> {
		assertGuardPredicate(predicate)
		return this._scope(event, POS_BACK, 0, predicate)
	}

	public at<K extends keyof E>(event: K, position: EventurePosition<E, K>): EventureScope<E, K> {
		const [encodedKind, encodedValue] = encodeListenerPosition(position)
		return this._scope(event, encodedKind, encodedValue)
	}

	public waitFor<K extends keyof E>(
		event: K,
		options?: WaitForOptions<E[K]>,
	): WaitForPromise<E[K]> {
		const register = (listener: EventListener<E[K]>, signal?: AbortSignal) =>
			this._append(event, listener, signal)
		return waitForSingle(register, options, String(event))
	}

	public chain<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): Awaitable<ChainResult<E[K]>> {
		return runChain<E[K]>(this.#readListeners(event), args)
	}

	public fire<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): Generator<FireSyncRecord<E[K]>> {
		return fireFromListeners(this.#readListeners(event), args)
	}

	public fireAsync<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): AsyncGenerator<FireAsyncRecord<E[K]>> {
		return fireAsyncFromListeners(this.#readListeners(event), args)
	}

	public waterfall<K extends WFKeys<E>>(
		event: K,
		...args: WaterfallArgs<E[K]>
	): WaterfallResult<E[K]> {
		return runWaterfall<E[K]>(this.#readListeners(event), args)
	}
}
