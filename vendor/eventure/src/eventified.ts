// eventified.ts

import {
	copyWithoutIndex,
	insertListenerCopy,
	createWrapHelper,
	resolveEventureOptions,
	ORIGFUNC,
	onSyncError,
} from './core/listener'
import {
	encodeListenerPosition,
	normalizeMaxListeners,
	noopSubscription,
	POS_BACK,
	POS_FRONT,
	type PositionKind,
	resolveInsertIndex,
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
import { createLimitedListener, type GuardPredicate, normalizeTimes } from './ext/limitSingle'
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

const EMPTY_LISTENERS: readonly EventListener<any>[] = []

interface ListenerGroup {
	listeners: ((...args: any[]) => any)[]
	subscriptions: Subscriptions
}

export class Eventure<E extends IEventMap<E> = Record<string | symbol, EventDescriptor>> {
	// 事件 → 监听器列表（不可变写入，emit 避免 slice）
	private _listeners = new Map<keyof E, ListenerGroup>()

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

	protected _readListeners<K extends keyof E>(event: K): EventListener<E[K]>[] {
		return (this._listeners.get(event)?.listeners ?? EMPTY_LISTENERS) as EventListener<E[K]>[]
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
		const count = this._listeners.get(event)?.listeners.length ?? 0
		const position =
			posKind === POS_FRONT ? 0 : resolveInsertIndex(count, posValue, { count, event })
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
		const live = this._listeners.get(event)
		const count = live?.listeners.length ?? 0
		const index = position === undefined ? count : Math.min(position, count)
		const subscription = createSubscription(this.removeSubscription, event, signal)
		const next = insertListenerCopy(live?.listeners, index, fn)
		if (live) {
			live.listeners = next
			live.subscriptions = insertSubscription(live.subscriptions, index, subscription)
		} else {
			this._listeners.set(event, { listeners: next, subscriptions: subscription })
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
		let unsubscribe: Unsubscribe = () => {
			this._offRegistered(event, fn)
		}
		const fn = createLimitedListener(wrapped, times, predicate, () => unsubscribe())
		Object.defineProperty(fn, ORIGFUNC, { value: listener, writable: false })
		unsubscribe = this._insert(event, fn, posKind, posValue, signal)
		return unsubscribe
	}

	public on<K extends keyof E>(
		event: K,
		listener: EventListener<E[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		return this._append(event, this._wrap(listener), options?.signal)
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
		const group = this._listeners.get(event)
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
		const live = this._listeners.get(event)
		if (!live) return
		const index = locateSubscription(live.subscriptions, subscription)
		if (index >= 0) this.detachListener(event, live, index)
	}

	private detachListener(event: keyof E, live: ListenerGroup, index: number): void {
		if (live.listeners.length === 1) this._listeners.delete(event)
		else {
			live.listeners = copyWithoutIndex(live.listeners, index)
			live.subscriptions = withoutSubscription(live.subscriptions, index)!
		}
	}

	public clear(event?: keyof E): void {
		if (event === undefined) {
			const previous = this._listeners
			this._listeners = new Map()
			finishAll(previous.values(), (group) => endSubscriptions(group.subscriptions))
		} else {
			const previous = this._listeners.get(event)
			this._listeners.delete(event)
			if (previous) endSubscriptions(previous.subscriptions)
		}
	}

	/** —— emit ——（读取不可变快照，热路径零分配 & 无 slice） */
	public emit<K extends keyof E>(event: K, ...args: EventArgs<E[K]>): number {
		const fns: readonly ((...payload: any[]) => unknown)[] | undefined =
			this._listeners.get(event)?.listeners
		if (!fns || fns.length === 0) return 0

		const len = fns.length
		switch (args.length) {
			case 0:
				for (let i = 0; i < len; i++) {
					try {
						const fn = fns[i]!
						fn()
					} catch (err) {
						this._onSyncError(err)
					}
				}
				break
			case 1: {
				const arg0 = args[0]!
				for (let i = 0; i < len; i++) {
					try {
						const fn = fns[i]!
						fn(arg0)
					} catch (err) {
						this._onSyncError(err)
					}
				}
				break
			}
			case 2: {
				const arg0 = args[0]!
				const arg1 = args[1]!
				for (let i = 0; i < len; i++) {
					try {
						const fn = fns[i]!
						fn(arg0, arg1)
					} catch (err) {
						this._onSyncError(err)
					}
				}
				break
			}
			case 3: {
				const arg0 = args[0]!
				const arg1 = args[1]!
				const arg2 = args[2]!
				for (let i = 0; i < len; i++) {
					try {
						const fn = fns[i]!
						fn(arg0, arg1, arg2)
					} catch (err) {
						this._onSyncError(err)
					}
				}
				break
			}
			case 4: {
				const arg0 = args[0]!
				const arg1 = args[1]!
				const arg2 = args[2]!
				const arg3 = args[3]!
				for (let i = 0; i < len; i++) {
					try {
						const fn = fns[i]!
						fn(arg0, arg1, arg2, arg3)
					} catch (err) {
						this._onSyncError(err)
					}
				}
				break
			}
			default:
				for (let i = 0; i < len; i++) {
					try {
						Reflect.apply(fns[i]!, undefined, args)
					} catch (err) {
						this._onSyncError(err)
					}
				}
		}
		return len
	}

	public emitAll<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): Promise<Awaited<EventResult<E[K]>>[]> {
		return emitAllFromListeners(this._listeners.get(event)?.listeners, args)
	}

	public emitSettled<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): Promise<EmitSettledRecord<EventListener<E[K]>, Awaited<EventResult<E[K]>>>[]> {
		return emitSettledFromListeners(this._listeners.get(event)?.listeners, args)
	}

	/** 观测/诊断工具：保持只读快照 */
	public count(event: keyof E): number {
		return this._listeners.get(event)?.listeners.length ?? 0
	}
	public events(): (keyof E)[] {
		return Array.from(this._listeners.keys())
	}
	public listeners<K extends keyof E>(event: K): EventListener<E[K]>[] {
		return this._listeners.get(event)?.listeners.slice() ?? []
	}

	public once<K extends keyof E>(
		event: K,
		listener: EventListener<E[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		return this._add(event, listener, 1, POS_BACK, 0, undefined, options?.signal)
	}

	public many<K extends keyof E>(
		event: K,
		times: number,
		listener: EventListener<E[K]>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		normalizeTimes(times)
		return this._add(event, listener, times, POS_BACK, 0, undefined, options?.signal)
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
		return runChain<E[K]>(this._readListeners(event), args)
	}

	public fire<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): Generator<FireSyncRecord<E[K]>> {
		return fireFromListeners(this._readListeners(event), args)
	}

	public fireAsync<K extends keyof E>(
		event: K,
		...args: EventArgs<E[K]>
	): AsyncGenerator<FireAsyncRecord<E[K]>> {
		return fireAsyncFromListeners(this._readListeners(event), args)
	}

	public waterfall<K extends WFKeys<E>>(
		event: K,
		...args: WaterfallArgs<E[K]>
	): WaterfallResult<E[K]> {
		return runWaterfall<E[K]>(this._readListeners(event), args)
	}
}
