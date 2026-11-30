import { PermissionEngineError, type Perm, type PermissionEngine } from './token'

export class PermissionAccess implements Perm.Access {
	readonly #signal: AbortSignal | undefined
	readonly #fresh: () => boolean
	readonly #actionFor: (handle: Perm.Handle) => PermissionEngine.Action
	readonly #allowed: (action: PermissionEngine.Action) => boolean

	constructor(
		readonly subjectKey: string,
		readonly policyRevision: number,
		readonly catalogRevision: number,
		readonly expiresAt: number | null,
		signal: AbortSignal | undefined,
		fresh: () => boolean,
		actionFor: (handle: Perm.Handle) => PermissionEngine.Action,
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

	can(handle: Perm.Handle): boolean {
		const action = this.#actionFor(handle)
		this.#assertFresh()
		return this.#allowed(action)
	}

	canAll(handles: readonly Perm.Handle[]): boolean {
		return !this.#hasDecision(handles, false)
	}

	canAny(handles: readonly Perm.Handle[]): boolean {
		return this.#hasDecision(handles, true)
	}

	checkMany(handles: readonly Perm.Handle[]): readonly boolean[] {
		this.#assertFresh()
		if (!Array.isArray(handles)) throw new TypeError('Permission batch requires an array')
		const result = Array<boolean>(handles.length)
		for (let i = 0; i < result.length; i++) result[i] = this.#allowed(this.#batchAction(handles, i))
		this.#assertFresh()
		return result
	}

	filterAllowed<T>(items: readonly T[], permissionOf: (item: T) => Perm.Handle): T[] {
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
			if (this.#allowed(action)) result.push(item)
		}
		this.#assertFresh()
		return result
	}

	#hasDecision(handles: readonly Perm.Handle[], decision: boolean): boolean {
		this.#assertFresh()
		if (!Array.isArray(handles)) throw new TypeError('Permission batch requires an array')
		const count = handles.length
		let found = false
		for (let i = 0; i < count; i++) {
			const action = this.#batchAction(handles, i)
			if (!found && this.#allowed(action) === decision) found = true
		}
		this.#assertFresh()
		return found
	}

	#batchAction(handles: readonly Perm.Handle[], index: number): PermissionEngine.Action {
		if (!Object.hasOwn(handles, index))
			throw new TypeError(`Missing permission handle at index ${index}`)
		return this.#actionFor(handles[index]!)
	}

	#assertFresh(): void {
		this.#signal?.throwIfAborted()
		if (!this.#fresh()) throw new PermissionEngineError('STALE_VIEW', 'Permission view is stale')
	}
}
