import type { ListenerPosition, SubscriptionOptions, Unsubscribe } from '../types'

const SYMBOL_DISPOSE: symbol | undefined = (Symbol as any).dispose

export const POS_BACK = 0
export const POS_FRONT = 1
export const POS_INDEX = 2
export const POS_RESOLVE = 3
export type PositionKind =
	| typeof POS_BACK
	| typeof POS_FRONT
	| typeof POS_INDEX
	| typeof POS_RESOLVE
export type EncodedPosition<Ctx> = [PositionKind, number | ((ctx: Ctx) => number)]

export function subscriptionSignal(
	options: SubscriptionOptions | undefined,
): AbortSignal | undefined {
	if (options === undefined) return undefined
	if (options === null || typeof options !== 'object')
		throw new TypeError('Subscription options must be an object')
	const prototype = Object.getPrototypeOf(options)
	if (prototype !== null && Object.getPrototypeOf(prototype) !== null)
		throw new TypeError('Subscription options must be a plain object')
	for (const key of Reflect.ownKeys(options)) {
		if (key !== 'signal') throw new TypeError(`Unknown subscription option '${String(key)}'`)
	}
	const { signal } = options
	if (
		signal !== undefined &&
		(typeof signal?.aborted !== 'boolean' ||
			typeof signal.addEventListener !== 'function' ||
			typeof signal.removeEventListener !== 'function')
	) {
		throw new TypeError('Subscription signal must be an AbortSignal')
	}
	return signal
}

function finitePosition(value: number): number {
	if (!Number.isFinite(value)) throw new RangeError('Listener position must be a finite number')
	return value
}

export function encodeListenerPosition<Ctx>(position: ListenerPosition<Ctx>): EncodedPosition<Ctx> {
	switch (position) {
		case 'front':
			return [POS_FRONT, 0]
		case 'back':
			return [POS_BACK, 0]
		default:
			if (typeof position === 'function') return [POS_RESOLVE, position]
			if (typeof position !== 'number')
				throw new TypeError('Listener position must be front, back, a number or a resolver')
			return [POS_INDEX, finitePosition(position)]
	}
}

export function resolveListenerPosition<Ctx>(
	at: number | ((ctx: Ctx) => number),
	ctx: Ctx,
): number {
	const raw = typeof at === 'function' ? finitePosition(at(ctx)) : at
	// Registration clamps this index to the live list after a resolver returns.
	return Math.max(0, Math.trunc(raw))
}

export function normalizeMaxListeners(count: number): number {
	if (count !== Number.POSITIVE_INFINITY && (!Number.isInteger(count) || count < 0)) {
		throw new RangeError('maxListeners must be a non-negative integer or Infinity')
	}
	return count
}

export function attachDispose<T extends () => void>(unsub: T): T & Unsubscribe {
	if (SYMBOL_DISPOSE) (unsub as any)[SYMBOL_DISPOSE] = unsub
	return unsub as T & Unsubscribe
}

// Both package entry points can observe a handle created by the other.
const LIFETIME: unique symbol = Symbol.for('eventure:lifetime') as never
const CHANGE_LIFETIME: unique symbol = Symbol.for('eventure:change-lifetime') as never
export type Subscription = Unsubscribe & {
	[LIFETIME](command: typeof CHANGE_LIFETIME, observer?: () => void): void
}
export type Subscriptions = Subscription | Subscription[]

export const noopSubscription: Unsubscribe = Object.assign(
	attachDispose(() => {}),
	{
		[LIFETIME](_command: typeof CHANGE_LIFETIME, observer?: () => void) {
			observer?.()
		},
	},
)

// Keep the signal outside the handle's closure so an ended handle can release it.
function bindAbort(signal: AbortSignal, off: Subscription): void {
	signal.addEventListener('abort', off, { once: true })
	off[LIFETIME](CHANGE_LIFETIME, () => signal.removeEventListener('abort', off))
}

/** Complete every detached registration or observer, even when a previous cleanup throws. */
export function finishAll<T>(items: Iterable<T>, finish: (item: T) => void): void {
	let errors: unknown[] | undefined
	for (const item of items) {
		try {
			finish(item)
		} catch (error) {
			errors ??= []
			errors.push(error)
		}
	}
	if (errors?.length === 1) throw errors[0]
	if (errors) throw new AggregateError(errors, 'Subscription cleanup failed')
}

const notify = (observer: () => void) => observer()

export function createSubscription<K>(
	remove: ((key: K, subscription: Subscription) => void) | undefined,
	key: K,
	signal?: AbortSignal,
): Subscription {
	let observers: (() => void) | (() => void)[] | undefined
	const off = attachDispose((command?: unknown, observer?: () => void) => {
		// AbortSignal calls off with an Event. Ordinary calls remove exactly this occurrence.
		if (command !== CHANGE_LIFETIME) {
			if (!remove) return
			remove(key, off)
		} else if (observer) {
			if (!remove) observer()
			else if (observers === undefined) observers = observer
			else if (typeof observers === 'function') observers = [observers, observer]
			else observers.push(observer)
			return
		}
		remove = undefined
		if (observers !== undefined) {
			const pending = observers
			observers = undefined
			if (typeof pending === 'function') pending()
			else finishAll(pending, notify)
		}
	}) as Subscription
	off[LIFETIME] = off
	if (signal !== undefined) bindAbort(signal, off)
	return off
}

/** @internal Integrations use this to release ownership when the underlying registration ends. */
export function observeSubscriptionEnd(unsubscribe: Unsubscribe, observer: () => void): void {
	const handle: Partial<Subscription> = unsubscribe
	handle[LIFETIME]?.(CHANGE_LIFETIME, observer)
}

export function insertSubscription(
	previous: Subscriptions | undefined,
	index: number,
	subscription: Subscription,
): Subscriptions {
	if (previous === undefined) return subscription
	if (typeof previous === 'function') {
		return index === 0 ? [subscription, previous] : [previous, subscription]
	}
	previous.splice(index, 0, subscription)
	return previous
}

export function locateSubscription(
	previous: Subscriptions | undefined,
	subscription: Subscription,
): number {
	if (previous === undefined) return -1
	if (typeof previous === 'function') return previous === subscription ? 0 : -1
	return previous.indexOf(subscription)
}

export function registrationAt(previous: Subscriptions, index: number): Subscription {
	return typeof previous === 'function' ? previous : previous[index]!
}

export function withoutSubscription(
	previous: Subscriptions,
	index: number,
): Subscriptions | undefined {
	if (typeof previous === 'function') return undefined
	if (previous.length === 2) return previous[1 - index]!
	previous.splice(index, 1)
	return previous
}

export function endSubscription(subscription: Subscription): void {
	subscription[LIFETIME](CHANGE_LIFETIME)
}

export function endSubscriptions(previous: Subscriptions): void {
	if (typeof previous === 'function') previous[LIFETIME](CHANGE_LIFETIME)
	else finishAll(previous, endSubscription)
}
