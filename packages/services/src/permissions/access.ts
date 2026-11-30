import { PermissionEngineError, type Perm, type PermissionEngine } from './token'

export class PermissionAccess<A> implements Perm.Access<A> {
	readonly #signal: AbortSignal | undefined
	readonly #fresh: () => boolean
	readonly #actionFor: (target: A) => PermissionEngine.Action | undefined
	readonly #allowed: (action: PermissionEngine.Action) => boolean

	constructor(
		readonly subjectKey: string,
		readonly policyRevision: number,
		readonly catalogRevision: number,
		readonly expiresAt: number | null,
		signal: AbortSignal | undefined,
		fresh: () => boolean,
		actionFor: (target: A) => PermissionEngine.Action | undefined,
		allowed: (action: PermissionEngine.Action) => boolean,
	) {
		this.#signal = signal
		this.#fresh = fresh
		this.#actionFor = actionFor
		this.#allowed = allowed
		Object.freeze(this)
	}

	get isFresh(): boolean {
		return !this.#signal?.aborted && this.#fresh()
	}

	can(target: A): boolean {
		const action = this.#actionFor(target)
		this.#assertFresh()
		return this.#decide(action)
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
		if (!Object.hasOwn(targets, index))
			throw new TypeError(`Missing permission action at index ${index}`)
		return this.#actionFor(targets[index]!)
	}

	#decide(action: PermissionEngine.Action | undefined): boolean {
		return action !== undefined && this.#allowed(action)
	}

	#assertFresh(): void {
		this.#signal?.throwIfAborted()
		if (!this.#fresh()) throw new PermissionEngineError('STALE_VIEW', 'Permission view is stale')
	}
}
