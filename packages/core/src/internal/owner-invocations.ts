import type { Context } from '../context/Context'
import { contextState, type ContextState } from '../context/context-state'

export interface OwnerInvocationLease extends Disposable {
	readonly signal: AbortSignal
	dispose(): void
	[Symbol.dispose](): void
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
	private idle?: PromiseWithResolvers<void>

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
		this.idle ??= Promise.withResolvers<void>()
		return this.idle.promise
	}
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

	[Symbol.dispose](): void {
		this.dispose()
	}
}

const DEFAULT_CLOSE_REASON = Symbol('default owner invocation close reason')

function assertNotClosed(reason: unknown): void {
	if (reason !== undefined)
		throw reason === DEFAULT_CLOSE_REASON ? new Error('Plugin owner stopped') : reason
}

function requireOwnerInvocationGate(owner: Context): OwnerInvocationGate {
	const state = contextState(owner)
	assertNotClosed(state.ownerCloseReason)
	return (state.ownerGate ??= new OwnerInvocationGate())
}

/** The signal used for work admitted through this owner, even before the first call. */
export function ownerInvocationSignal(owner: Context): AbortSignal {
	return requireOwnerInvocationGate(owner).signal
}

/** Generation lifetime signal for `PluginContext.signal`; never throws if read after stop. */
export function ownerLifetimeSignal(owner: Context): AbortSignal {
	const state = contextState(owner)
	if (state.ownerGate) return state.ownerGate.signal
	if (state.ownerCloseReason !== undefined) {
		return (state.signal ??= AbortSignal.abort(
			state.ownerCloseReason === DEFAULT_CLOSE_REASON
				? new Error('Plugin owner stopped')
				: state.ownerCloseReason,
		))
	}
	return (state.ownerGate = new OwnerInvocationGate()).signal
}

/** A first access after withdrawal must not create a new lifetime for the stopped owner. */
export function openOwnerInvocationSignal(owner: Context): AbortSignal | undefined {
	if (contextState(owner).ownerCloseReason !== undefined) return undefined
	const gate = requireOwnerInvocationGate(owner)
	return gate.closed ? undefined : gate.signal
}

/** Observe generation closure synchronously without taking a drain lease. */
export function ownerInvocationLifetime(owner: Context): OwnerInvocationLifetime {
	return requireOwnerInvocationGate(owner)
}

/** @internal Reject stale access without retaining a drain lease. */
export function assertOwnerStateOpen(state: ContextState): void {
	assertNotClosed(state.ownerCloseReason)
	state.ownerGate?.assertOpen()
}

/** @internal Reject stale access without retaining a drain lease. */
export function assertOwnerInvocationOpen(owner: Context): void {
	assertOwnerStateOpen(contextState(owner))
}

/** @internal Admit one owner call without allocating a per-call lease object. */
export function admitOwnerState(state: ContextState): OwnerInvocationAdmission {
	assertNotClosed(state.ownerCloseReason)
	return (state.ownerGate ??= new OwnerInvocationGate()).admit()
}

/** @internal Admit one owner call without allocating a per-call lease object. */
export function admitOwnerInvocation(owner: Context): OwnerInvocationAdmission {
	return admitOwnerState(contextState(owner))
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
	const state = contextState(owner)
	if (state.ownerGate) return state.ownerGate.close(reason)
	state.ownerCloseReason = reason === undefined ? DEFAULT_CLOSE_REASON : reason
}

/** @internal Reject a dependency facade retained past its consumer generation. */
export function assertConsumerStateOpen(state: ContextState): void {
	assertNotClosed(state.consumerCloseReason)
	state.consumerGate?.assertOpen()
}

/** @internal Reject a dependency facade retained past its consumer generation. */
export function assertConsumerInvocationOpen(consumer: Context): void {
	assertConsumerStateOpen(contextState(consumer))
}

/** @internal Track a dependency call initiated by one consumer generation. */
export function admitConsumerState(state: ContextState): ConsumerInvocationAdmission {
	assertNotClosed(state.consumerCloseReason)
	return (state.consumerGate ??= new OwnerInvocationGate()).admit()
}

/** @internal Track a dependency call initiated by one consumer generation. */
export function admitConsumerInvocation(consumer: Context): ConsumerInvocationAdmission {
	return admitConsumerState(contextState(consumer))
}

/** @internal Release one consumer admission. */
export function releaseConsumerInvocation(admission: ConsumerInvocationAdmission): void {
	admission.release()
}

/** Drain work started before cancellation while leaving the provider usable by cleanup. */
export function waitConsumerInvocations(consumer: Context): void | Promise<void> {
	return contextState(consumer).consumerGate?.waitForIdle()
}

/** @internal Invalidate outgoing dependency facades after generation cleanup and drain calls. */
export function closeConsumerInvocations(
	consumer: Context,
	reason?: unknown,
): void | Promise<void> {
	const state = contextState(consumer)
	if (state.consumerGate)
		return state.consumerGate.close(reason ?? new Error('Plugin owner stopped'))
	state.consumerCloseReason = reason === undefined ? DEFAULT_CLOSE_REASON : reason
}

function abortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}
