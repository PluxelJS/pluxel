import type { Context } from '../context/Context'

export type OwnerInvocationLease = {
	readonly signal: AbortSignal
	dispose(): void
}

/**
 * Internal zero-allocation token for callers that only need owner admission and drain tracking.
 * The gate itself is shared; every successful admission must have exactly one matching release.
 */
export type OwnerInvocationAdmission = OwnerInvocationGate

export type OwnerInvocationLifetime = {
	readonly signal: AbortSignal
	readonly closed: boolean
}

/** Internal admission token for calls initiated by one consumer generation. */
export type ConsumerInvocationAdmission = OwnerInvocationGate

class OwnerInvocationGate {
	#controller: AbortController | undefined
	readonly #signal: AbortSignal
	private active = 0
	private idle?: Deferred<void>

	constructor() {
		this.#controller = new AbortController()
		this.#signal = this.#controller.signal
	}

	/** The owner lifetime signal is shared by every admission on this gate. */
	get signal(): AbortSignal {
		return this.#signal
	}

	get closed(): boolean {
		return this.#controller === undefined
	}

	assertOpen(callSignal?: AbortSignal): void {
		if (this.closed) throw abortReason(this.#signal)
		if (callSignal?.aborted) throw abortReason(callSignal)
	}

	admit(): OwnerInvocationAdmission {
		this.assertOpen()
		this.active += 1
		return this
	}

	release(): void {
		if (this.active === 0) {
			throw new Error('[pluxel/core] Owner invocation admission released without a match')
		}
		this.active -= 1
		if (this.active === 0 && this.idle) {
			this.idle.resolve()
			this.idle = undefined
		}
	}

	enter(callSignal?: AbortSignal): OwnerInvocationLease {
		this.assertOpen(callSignal)

		this.active += 1
		const signal = callSignal
			? callSignal === this.#signal
				? callSignal
				: AbortSignal.any([callSignal, this.#signal])
			: this.#signal
		return new OwnerInvocationLeaseImpl(signal, this)
	}

	close(reason?: unknown): void | Promise<void> {
		const controller = this.#controller
		if (controller) {
			// Abort listeners can reenter admission before abort() returns.
			this.#controller = undefined
			controller.abort(reason === undefined ? new Error('Plugin owner stopped') : reason)
		}
		return this.waitForIdle()
	}

	waitForIdle(): void | Promise<void> {
		if (this.active === 0) return
		this.idle ??= createDeferred<void>()
		return this.idle.promise
	}
}

type Deferred<T> = Readonly<{
	promise: Promise<T>
	resolve(value: T | PromiseLike<T>): void
}>

/**
 * The drain gate only creates this deferred once an owner is closing with active calls.
 * Keep it local instead of requiring a newer ambient Promise lib in every consumer's typecheck.
 */
function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise
	})
	return Object.freeze({ promise, resolve })
}

class OwnerInvocationLeaseImpl implements OwnerInvocationLease {
	private active = true

	constructor(
		readonly signal: AbortSignal,
		private readonly gate: OwnerInvocationGate,
	) {}

	dispose(): void {
		if (!this.active) return
		this.active = false
		this.gate.release()
	}
}

const ownerInvocations = new WeakMap<Context, OwnerInvocationGate>()
const closedOwners = new WeakMap<Context, unknown>()
const consumerInvocations = new WeakMap<Context, OwnerInvocationGate>()
const closedConsumers = new WeakMap<Context, unknown>()
const DEFAULT_CLOSE_REASON = Symbol('default owner invocation close reason')
const DEFAULT_CONSUMER_CLOSE_REASON = Symbol('default consumer invocation close reason')

function assertOwnerNotClosed(owner: Context): void {
	const gate = ownerInvocations.get(owner)
	if (gate) {
		gate.assertOpen()
		return
	}
	const closedReason = closedOwners.get(owner)
	if (closedReason !== undefined) {
		throw closedReason === DEFAULT_CLOSE_REASON ? new Error('Plugin owner stopped') : closedReason
	}
}

function requireOwnerInvocationGate(owner: Context): OwnerInvocationGate {
	let gate = ownerInvocations.get(owner)
	if (gate) return gate
	assertOwnerNotClosed(owner)
	gate = new OwnerInvocationGate()
	ownerInvocations.set(owner, gate)
	return gate
}

/** The signal used for work admitted through this owner, even before the first call. */
export function ownerInvocationSignal(owner: Context): AbortSignal {
	return requireOwnerInvocationGate(owner).signal
}

/** A first access after withdrawal must not create a new lifetime for the stopped owner. */
export function openOwnerInvocationSignal(owner: Context): AbortSignal | undefined {
	if (closedOwners.has(owner)) return undefined
	const gate = requireOwnerInvocationGate(owner)
	return gate.closed ? undefined : gate.signal
}

/** Observe generation closure synchronously without taking a drain lease. */
export function ownerInvocationLifetime(owner: Context): OwnerInvocationLifetime {
	return requireOwnerInvocationGate(owner)
}

/** @internal Reject stale access without retaining a drain lease. */
export function assertOwnerInvocationOpen(owner: Context): void {
	assertOwnerNotClosed(owner)
}

/** @internal Admit one owner call without allocating a per-call lease object. */
export function admitOwnerInvocation(owner: Context): OwnerInvocationAdmission {
	return requireOwnerInvocationGate(owner).admit()
}

/** @internal Release one admission obtained from `admitOwnerInvocation`. */
export function releaseOwnerInvocation(admission: OwnerInvocationAdmission): void {
	admission.release()
}

/**
 * Admit work for the lifetime of this owner generation. A stopped owner or
 * cancelled caller rejects admission synchronously. Forward the lease signal to
 * the work and dispose in a finally block so owner shutdown can finish draining.
 */
export function enterOwnerInvocation(
	owner: Context,
	callSignal?: AbortSignal,
): OwnerInvocationLease {
	return requireOwnerInvocationGate(owner).enter(callSignal)
}

/** @internal Stop admission, cancel active calls, and wait until their leases are released. */
export function closeOwnerInvocations(owner: Context, reason?: unknown): void | Promise<void> {
	const gate = ownerInvocations.get(owner)
	if (gate) return gate.close(reason)
	closedOwners.set(owner, reason === undefined ? DEFAULT_CLOSE_REASON : reason)
}

function assertConsumerNotClosed(consumer: Context): void {
	const gate = consumerInvocations.get(consumer)
	if (gate) {
		gate.assertOpen()
		return
	}
	const closedReason = closedConsumers.get(consumer)
	if (closedReason !== undefined) {
		throw closedReason === DEFAULT_CONSUMER_CLOSE_REASON
			? new Error('Plugin owner stopped')
			: closedReason
	}
}

function requireConsumerInvocationGate(consumer: Context): OwnerInvocationGate {
	let gate = consumerInvocations.get(consumer)
	if (gate) return gate
	assertConsumerNotClosed(consumer)
	gate = new OwnerInvocationGate()
	consumerInvocations.set(consumer, gate)
	return gate
}

/** @internal Reject a dependency facade retained past its consumer generation. */
export function assertConsumerInvocationOpen(consumer: Context): void {
	assertConsumerNotClosed(consumer)
}

/** @internal Track a dependency call initiated by one consumer generation. */
export function admitConsumerInvocation(consumer: Context): ConsumerInvocationAdmission {
	return requireConsumerInvocationGate(consumer).admit()
}

/** @internal Release one consumer admission. */
export function releaseConsumerInvocation(admission: ConsumerInvocationAdmission): void {
	admission.release()
}

/** Drain work started before cancellation while leaving the provider usable by cleanup. */
export function waitConsumerInvocations(consumer: Context): void | Promise<void> {
	return consumerInvocations.get(consumer)?.waitForIdle()
}

/** @internal Invalidate outgoing dependency facades after generation cleanup and drain calls. */
export function closeConsumerInvocations(
	consumer: Context,
	reason?: unknown,
): void | Promise<void> {
	const gate = consumerInvocations.get(consumer)
	if (gate) return gate.close(reason ?? new Error('Plugin owner stopped'))
	closedConsumers.set(consumer, reason === undefined ? DEFAULT_CONSUMER_CLOSE_REASON : reason)
}

function abortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}
