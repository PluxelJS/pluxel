import { ChannelListenerScope, type EvtChannelPosition, type EvtChannelScope } from './channelScope'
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
} from './core/registration'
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
	SubscriptionOptions,
	Unsubscribe,
} from './types'

export type { EvtChannelPosition, EvtChannelScope } from './channelScope'

export class EvtChannel<D extends EventDescriptor = EventDescriptor> {
	private readonly emptyListeners: EventListener<D>[] = []
	protected _listeners = this.emptyListeners
	private subscriptions?: Subscriptions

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
		const count = this._listeners.length
		const position = posKind === POS_FRONT ? 0 : resolveInsertIndex(count, posValue, { count })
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
		const count = this._listeners.length
		const index = position === undefined ? count : Math.min(position, count)
		const subscription = createSubscription(this.removeSubscription, undefined, signal)
		const next = insertListenerCopy(this._listeners, index, fn)
		this.subscriptions = insertSubscription(this.subscriptions, index, subscription)
		this._listeners = next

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
		let unsubscribe: Unsubscribe = () => {
			this._offRegistered(fn)
		}
		const fn = createLimitedListener(wrapped, times, predicate, () => unsubscribe())
		Object.defineProperty(fn, ORIGFUNC, { value: listener, writable: false })
		unsubscribe = this._insert(fn, posKind, posValue, signal)
		return unsubscribe
	}

	public on(listener: EventListener<D>, options?: SubscriptionOptions): Unsubscribe {
		return this._append(this._wrap(listener), options?.signal)
	}

	public off(listener: EventListener<D>): boolean {
		return this._offBy(listener, false)
	}

	protected _offRegistered(listener: EventListener<D>): boolean {
		return this._offBy(listener, true)
	}

	protected _offBy(listener: EventListener<D>, exact: boolean): boolean {
		const prev = this._listeners
		for (let i = 0; i < prev.length; i++) {
			const fn = prev[i] as any
			if (fn === listener || (!exact && fn[ORIGFUNC] === listener)) {
				const removed = registrationAt(this.subscriptions!, i)
				this.detachListener(i)
				endSubscription(removed)
				return true
			}
		}
		return false
	}

	private readonly removeSubscription = (_key: undefined, subscription: Subscription): void => {
		const index = locateSubscription(this.subscriptions, subscription)
		if (index >= 0) this.detachListener(index)
	}

	private detachListener(index: number): void {
		const handles = this.subscriptions!
		this._listeners =
			this._listeners.length === 1 ? this.emptyListeners : copyWithoutIndex(this._listeners, index)
		this.subscriptions = withoutSubscription(handles, index)
	}

	public clear(): void {
		const previous = this.subscriptions
		this._listeners = this.emptyListeners
		this.subscriptions = undefined
		if (previous) endSubscriptions(previous)
	}

	public emit(...args: EventArgs<D>): number {
		const fns: readonly ((...payload: any[]) => unknown)[] = this._listeners
		if (fns.length === 0) return 0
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

	public emitAll(...args: EventArgs<D>): Promise<Awaited<EventResult<D>>[]> {
		return emitAllFromListeners(this._listeners, args)
	}

	public emitSettled(
		...args: EventArgs<D>
	): Promise<EmitSettledRecord<EventListener<D>, Awaited<EventResult<D>>>[]> {
		return emitSettledFromListeners(this._listeners, args)
	}

	public count(): number {
		return this._listeners.length
	}

	public listeners(): EventListener<D>[] {
		return this._listeners.slice()
	}

	public once(listener: EventListener<D>, options?: SubscriptionOptions): Unsubscribe {
		return this._add(listener, 1, POS_BACK, 0, undefined, options?.signal)
	}

	public many(
		times: number,
		listener: EventListener<D>,
		options?: SubscriptionOptions,
	): Unsubscribe {
		normalizeTimes(times)
		return this._add(listener, times, POS_BACK, 0, undefined, options?.signal)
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
		return runChain<D>(this._listeners, args)
	}

	public fire(...args: EventArgs<D>): Generator<FireSyncRecord<D>> {
		return fireFromListeners(this._listeners, args)
	}

	public fireAsync(...args: EventArgs<D>): AsyncGenerator<FireAsyncRecord<D>> {
		return fireAsyncFromListeners(this._listeners, args)
	}

	public waterfall(...args: WaterfallArgs<D>): WaterfallResult<D> {
		return runWaterfall<D>(this._listeners, args)
	}
}
