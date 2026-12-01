import { isSignalAborted } from './context'
import { PermissionEngineError, type Perm, type PermissionEngine } from './token'

// The bound intrinsic avoids the per-index cost of Object.hasOwn in the Node 24 batch benchmark.
const hasOwnIndex: (array: readonly unknown[], index: number) => boolean =
	Function.prototype.call.bind(Object.prototype.hasOwnProperty)

export class PermissionAccess<A> implements Perm.Access<A> {
	readonly #signal: AbortSignal | undefined
	readonly #bindingCurrent: () => boolean
	readonly #policyFresh: (() => boolean) | undefined
	readonly #actionFor: (target: A) => PermissionEngine.Action | undefined
	readonly #allowed: (action: PermissionEngine.Action) => boolean

	constructor(
		readonly subjectKey: string,
		readonly policyRevision: number,
		readonly catalogRevision: number,
		readonly expiresAt: number | null,
		signal: AbortSignal | undefined,
		bindingCurrent: () => boolean,
		policyFresh: (() => boolean) | undefined,
		actionFor: (target: A) => PermissionEngine.Action | undefined,
		allowed: (action: PermissionEngine.Action) => boolean,
	) {
		this.#signal = signal
		this.#bindingCurrent = bindingCurrent
		this.#policyFresh = policyFresh
		this.#actionFor = actionFor
		this.#allowed = allowed
		Object.freeze(this)
	}

	get isFresh(): boolean {
		try {
			return this.#checkFresh()
		} catch (error) {
			if (this.#signal && isSignalAborted(this.#signal) && Object.is(error, this.#signal.reason))
				return false
			throw error
		}
	}

	can(target: A): boolean {
		const action = this.#actionFor(target)
		this.#assertFresh()
		if (action === undefined) return false
		const allowed = this.#allowed(action)
		if (this.#policyFresh) this.#assertFresh()
		return allowed
	}

	canAll(targets: readonly A[]): boolean {
		return !this.#hasDecision(targets, false)
	}

	canAny(targets: readonly A[]): boolean {
		return this.#hasDecision(targets, true)
	}

	checkMany(targets: readonly A[]): readonly boolean[] {
		this.#assertFresh()
		if (!Array.isArray(targets)) throw new TypeError('Permission batch requires an array')
		const result = Array<boolean>(targets.length)
		for (let i = 0; i < result.length; i++) result[i] = this.#decide(this.#batchAction(targets, i))
		this.#assertFresh()
		return result
	}

	filterAllowed<T>(items: readonly T[], permissionOf: (item: T) => A): T[] {
		this.#assertFresh()
		if (!Array.isArray(items)) throw new TypeError('Permission batch requires an array')
		if (typeof permissionOf !== 'function') throw new TypeError('permissionOf must be a function')
		const result: T[] = []
		const count = items.length
		for (let i = 0; i < count; i++) {
			if (!(i in items)) continue
			const item = items[i]!
			const action = this.#actionFor(permissionOf(item))
			this.#assertFresh()
			if (this.#decide(action)) result.push(item)
		}
		this.#assertFresh()
		return result
	}

	#hasDecision(targets: readonly A[], decision: boolean): boolean {
		this.#assertFresh()
		if (!Array.isArray(targets)) throw new TypeError('Permission batch requires an array')
		const count = targets.length
		let found = false
		for (let i = 0; i < count; i++) {
			const action = this.#batchAction(targets, i)
			if (!found && this.#decide(action) === decision) found = true
		}
		this.#assertFresh()
		return found
	}

	#batchAction(targets: readonly A[], index: number): PermissionEngine.Action | undefined {
		if (!hasOwnIndex(targets, index))
			throw new TypeError(`Missing permission action at index ${index}`)
		return this.#actionFor(targets[index]!)
	}

	#decide(action: PermissionEngine.Action | undefined): boolean {
		return action !== undefined && this.#allowed(action)
	}

	#checkFresh(): boolean {
		const signal = this.#signal
		signal?.throwIfAborted()
		if (!this.#bindingCurrent()) return false
		if (!this.#policyFresh) return true
		// The provider's getter can synchronously cancel the event or change the Host binding.
		const fresh = this.#policyFresh()
		signal?.throwIfAborted()
		return fresh && this.#bindingCurrent()
	}

	#assertFresh(): void {
		if (!this.#checkFresh())
			throw new PermissionEngineError('STALE_VIEW', 'Permission view is stale')
	}
}
