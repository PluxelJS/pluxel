import type { ReadonlyStore, Subscription } from '@pluxel/core/store'
import { RpcStub, RpcTarget } from 'capnweb'
import type {
	WorkbenchInternalStoreBridge,
	WorkbenchInternalStoreObserver,
} from '../../workbench/client-protocol.ts'
import {
	validateWorkbenchPortableValue,
	type WorkbenchPortableValue,
} from '../../workbench/portable-value.ts'
import { waitForObserver } from './observer-delivery.ts'

type Frame = { revision: number; value: WorkbenchPortableValue }
const stateTargetStart = new WeakMap<
	WorkbenchStateTarget,
	(input: unknown) => WorkbenchPortableValue
>()

export function readWorkbenchStore(
	input: unknown,
): Pick<ReadonlyStore<unknown>, 'get' | 'subscribe'> {
	if (
		!input ||
		typeof input !== 'object' ||
		typeof Reflect.get(input, 'get') !== 'function' ||
		typeof Reflect.get(input, 'subscribe') !== 'function'
	)
		throw new TypeError('[workbench] expected a Store with get() and subscribe()')
	return input as ReadonlyStore<unknown>
}

/** Owned by the same entry lease as the optional command root. */
export class WorkbenchStateTarget extends RpcTarget implements WorkbenchInternalStoreBridge {
	readonly #closed = Promise.withResolvers<void>()
	readonly #onFailure: (error: unknown) => void
	#subscription?: Subscription
	#observer?: RpcStub<WorkbenchInternalStoreObserver>
	#pending?: Frame
	#revision = 0
	#ready = false
	#active = true
	#sending = false

	constructor(onFailure: (error: unknown) => void) {
		super()
		this.#onFailure = onFailure
		stateTargetStart.set(this, (input) => this.#start(input))
	}

	#start(input: unknown): WorkbenchPortableValue {
		const store = readWorkbenchStore(input)
		const subscription = store.subscribe({
			next: (value) => {
				if (!this.#active || !this.#ready) return
				try {
					this.#pending = { revision: ++this.#revision, value: capture(value) }
					if (this.#observer && !this.#sending) void this.#drain()
				} catch (error) {
					this.#onFailure(error)
				}
			},
			error: (error) => this.#onFailure(error),
		})
		if (!subscription || typeof subscription.unsubscribe !== 'function')
			throw new TypeError('[workbench] Store subscribe() must return an unsubscribe handle')
		if (!this.#active) {
			subscription.unsubscribe()
			throw new Error('[workbench] State View closed during subscription')
		}
		this.#subscription = subscription
		const initial = capture(store.get())
		this.#ready = true
		return initial
	}

	attach(observer: WorkbenchInternalStoreObserver): Promise<void> {
		if (!this.#active) throw new Error('[workbench] State View is closed')
		if (this.#observer) throw new TypeError('[workbench] State View already has an observer')
		if (!(observer instanceof RpcStub) || typeof observer !== 'function')
			throw new TypeError('[workbench] State View observer must be an RPC callback')
		this.#observer = (observer as RpcStub<WorkbenchInternalStoreObserver>).dup()
		if (this.#pending) void this.#drain()
		return this.#closed.promise
	}

	[Symbol.dispose](): void {
		if (!this.#active) return
		this.#active = false
		this.#ready = false
		this.#pending = undefined
		this.#closed.resolve()
		try {
			this.#subscription?.unsubscribe()
		} finally {
			this.#subscription = undefined
			this.#observer?.[Symbol.dispose]()
			this.#observer = undefined
		}
	}

	async #drain(): Promise<void> {
		this.#sending = true
		try {
			while (this.#observer && this.#pending) {
				const { revision, value } = this.#pending
				this.#pending = undefined
				using invocation = this.#observer(revision, value)
				await waitForObserver(invocation, this.#closed.promise)
			}
		} catch (error) {
			if (this.#active) this.#onFailure(error)
		} finally {
			this.#sending = false
		}
	}
}

export function readInitialWorkbenchState(
	target: WorkbenchStateTarget,
	store: unknown,
): WorkbenchPortableValue {
	const start = stateTargetStart.get(target)
	if (!start) throw new TypeError('[workbench] invalid State View target')
	return start(store)
}

function capture(value: unknown): WorkbenchPortableValue {
	// The queued frame belongs to the lease, including when the producer owns a mutable Store.
	return structuredClone(
		validateWorkbenchPortableValue(value, 'Workbench View state'),
	) as WorkbenchPortableValue
}
