import { formatPluginDefinitionReference, type PluginDefinitionAddress } from '@pluxel/core'
import type { OwnerInvocationLifetime } from '@pluxel/core/internal'
import { PermissionCatalog } from './catalog'
import { isSignalAborted, signalReason } from './context'
import { isActionName, readActionDefMeta } from './definition'
import { PermissionEngineError, type handleBrand, type Perm, type PermissionEngine } from './token'

export type InMemoryDecision = (subjectKey: string, action: PermissionEngine.Action) => boolean

export type ActionRegistration = {
	readonly owner: object
	readonly handle: Perm.Handle
	action: PermissionEngine.Action
}

export interface DirectoryProviderState {
	readonly lifetime: OwnerInvocationLifetime
}

export interface DirectoryState {
	catalog: PermissionCatalog
	activeProvider: DirectoryProviderState | undefined
}

export class ActionHandle implements Perm.Handle {
	declare readonly [handleBrand]: true
	readonly #registration: ActionRegistration
	readonly definition: Perm.Handle['definition']
	readonly action: string
	readonly defaultEffect: Perm.Handle['defaultEffect']

	private constructor(owner: object, descriptor: PermissionEngine.Action) {
		this.definition = descriptor.definition
		this.action = descriptor.action
		this.defaultEffect = descriptor.defaultEffect
		this.#registration = { owner, handle: this, action: descriptor }
		// Keep the public handle a frozen plain record with an unforgeable private registration.
		Object.setPrototypeOf(this, Object.prototype)
		Object.freeze(this)
	}

	static register(owner: object, action: PermissionEngine.Action): ActionRegistration {
		return new ActionHandle(owner, action).#registration
	}

	static read(owner: object, handle: Perm.Handle): ActionRegistration {
		if (typeof handle === 'object' && handle !== null && #registration in handle) {
			const registration = handle.#registration
			if (registration.owner === owner) return registration
		}
		throw new TypeError('Permission handle must belong to the calling Plugin generation')
	}

	static readOwn(owner: object, target: unknown): ActionRegistration | undefined {
		if (typeof target === 'object' && target !== null && #registration in target) {
			const registration = (target as ActionHandle).#registration
			if (registration.owner === owner) return registration
		}
		return undefined
	}

	static readAny(target: unknown): ActionRegistration | undefined {
		if (typeof target === 'object' && target !== null && #registration in target) {
			return (target as ActionHandle).#registration
		}
		return undefined
	}
}

export function assertCheckTarget(target: unknown): asserts target is Perm.CheckTarget {
	if (typeof target !== 'object' || target === null) {
		throw new TypeError('Expected a permission handle or action declaration')
	}
	if (ActionHandle.readAny(target) !== undefined || readActionDefMeta(target) !== undefined) return
	throw new TypeError('Expected a permission handle or action declaration')
}

export function resolveCrossPluginTarget(
	catalog: PermissionCatalog,
	target: object,
): PermissionEngine.Action | undefined {
	const cached = PermissionCatalog.lookupTarget(catalog, target)
	if (cached !== undefined) return cached ?? undefined
	const meta = readActionDefMeta(target)
	if (meta !== undefined) {
		return PermissionCatalog.cacheTarget(catalog, target, meta.owner().definitionKey, meta.action)
	}
	const foreign = ActionHandle.readAny(target)
	if (foreign !== undefined) {
		return PermissionCatalog.cacheTarget(
			catalog,
			target,
			formatPluginDefinitionReference(foreign.action.definition),
			foreign.action.action,
		)
	}
	throw new TypeError('Expected a permission handle or action declaration')
}

export function resolveCheckTarget(
	owner: object,
	catalog: PermissionCatalog,
	target: Perm.CheckTarget,
): PermissionEngine.Action | undefined {
	if (typeof target !== 'object' || target === null) {
		throw new TypeError('Expected a permission handle or action declaration')
	}
	const own = ActionHandle.readOwn(owner, target)
	if (own !== undefined) return own.action
	return resolveCrossPluginTarget(catalog, target)
}

export function observeAsyncRead(value: unknown): boolean {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
	const then = (value as { then?: unknown }).then
	if (typeof then !== 'function') return false
	// A faulty synchronous provider can reject after the Host has reported its contract error.
	void new Promise((resolve, reject) => {
		Reflect.apply(then, value, [resolve, reject])
	}).catch(() => {})
	return true
}

export function requireDecision(value: unknown): boolean {
	if (typeof value === 'boolean') return value
	observeAsyncRead(value)
	throw new TypeError('Permission engine returned an invalid decision')
}

export function checkProviderViewFresh(
	view: PermissionEngine.View,
	expiresAt: number | null,
): boolean {
	const fresh = view.isFresh
	if (fresh === true) return expiresAt === null || Date.now() < expiresAt
	if (fresh === false) return false
	observeAsyncRead(fresh)
	throw new TypeError('Permission engine returned invalid view freshness')
}

function staleView(): PermissionEngineError {
	return new PermissionEngineError('STALE_VIEW', 'Permission view is stale')
}

// The bound intrinsic avoids the per-index cost of Object.hasOwn in the Node 24 batch benchmark.
const hasOwnIndex: (array: readonly unknown[], index: number) => boolean =
	Function.prototype.call.bind(Object.prototype.hasOwnProperty)

function readBatchTarget<A>(targets: readonly A[], index: number, denseProto: boolean): A {
	const target = targets[index]
	if ((target === undefined || !denseProto) && !hasOwnIndex(targets, index)) {
		throw new TypeError(`Missing permission action at index ${index}`)
	}
	return target!
}

function resolveCachedAddress(
	catalog: PermissionCatalog,
	address: PermissionEngine.Address,
	lastDef: PluginDefinitionAddress | undefined,
	lastActions: ReadonlyMap<string, PermissionEngine.Action> | undefined,
): PermissionEngine.Action | undefined {
	if (address && typeof address === 'object' && address.definition === lastDef && lastActions) {
		const action = lastActions.get(address.action)
		if (action !== undefined) return action
		if (!isActionName(address.action)) throw new TypeError('Invalid permission action')
		return undefined
	}
	return PermissionCatalog.resolve(catalog, address)
}

export class PermissionAccess<A> implements Perm.Access<A> {
	readonly #state: DirectoryState
	readonly #catalog: PermissionCatalog
	readonly #ownerLifetime: OwnerInvocationLifetime
	readonly #handleOwner: object | undefined
	readonly #provider: DirectoryProviderState | undefined
	readonly #view: PermissionEngine.View | undefined
	readonly #inMemory: InMemoryDecision | undefined
	readonly #signal: AbortSignal | undefined
	readonly catalogRevision: number

	private constructor(
		state: DirectoryState,
		catalog: PermissionCatalog,
		ownerLifetime: OwnerInvocationLifetime,
		handleOwner: object | undefined,
		provider: DirectoryProviderState | undefined,
		view: PermissionEngine.View | undefined,
		inMemory: InMemoryDecision | undefined,
		readonly subjectKey: string,
		readonly policyRevision: number,
		readonly expiresAt: number | null,
		signal: AbortSignal | undefined,
	) {
		this.#state = state
		this.#catalog = catalog
		this.#ownerLifetime = ownerLifetime
		this.#handleOwner = handleOwner
		this.#provider = provider
		this.#view = view
		this.#inMemory = inMemory
		this.#signal = signal
		this.catalogRevision = catalog.catalogRevision
		Object.freeze(this)
	}

	static forInMemory(
		state: DirectoryState,
		catalog: PermissionCatalog,
		ownerLifetime: OwnerInvocationLifetime,
		handleOwner: object,
		inMemory: InMemoryDecision,
		context: Perm.Context,
	): PermissionAccess<Perm.CheckTarget> {
		return new PermissionAccess<Perm.CheckTarget>(
			state,
			catalog,
			ownerLifetime,
			handleOwner,
			undefined,
			undefined,
			inMemory,
			context.subjectKey,
			0,
			null,
			context.signal,
		)
	}

	static forProvider<A>(
		state: DirectoryState,
		catalog: PermissionCatalog,
		ownerLifetime: OwnerInvocationLifetime,
		handleOwner: object | undefined,
		provider: DirectoryProviderState,
		view: PermissionEngine.View,
		context: Perm.Context,
		policyRevision: number,
		expiresAt: number | null,
	): PermissionAccess<A> {
		return new PermissionAccess<A>(
			state,
			catalog,
			ownerLifetime,
			handleOwner,
			provider,
			view,
			undefined,
			context.subjectKey,
			policyRevision,
			expiresAt,
			context.signal,
		)
	}

	get isFresh(): boolean {
		const signal = this.#signal
		if (signal && isSignalAborted(signal)) return false
		return this.#isFresh()
	}

	can(target: A): boolean {
		const action = this.#handleOwner
			? resolveCheckTarget(this.#handleOwner, this.#catalog, target as Perm.CheckTarget)
			: PermissionCatalog.resolve(this.#catalog, target as PermissionEngine.Address)
		this.#assertFresh()
		if (action === undefined) return false
		return this.#evaluate(action)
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
		const count = targets.length
		const result = Array<boolean>(count)
		const denseProto = Object.getPrototypeOf(targets) === Array.prototype
		const handleOwner = this.#handleOwner
		const view = this.#view
		const catalog = this.#catalog
		if (handleOwner) {
			if (view) {
				for (let i = 0; i < count; i++) {
					const target = readBatchTarget(targets, i, denseProto) as Perm.CheckTarget
					const action = resolveCheckTarget(handleOwner, catalog, target)
					result[i] = action !== undefined && requireDecision(view.can(action))
				}
			} else {
				const inMemory = this.#inMemory!
				const subjectKey = this.subjectKey
				for (let i = 0; i < count; i++) {
					const target = readBatchTarget(targets, i, denseProto) as Perm.CheckTarget
					const action = resolveCheckTarget(handleOwner, catalog, target)
					result[i] = action !== undefined && inMemory(subjectKey, action)
				}
			}
		} else {
			let lastDef: PluginDefinitionAddress | undefined
			let lastActions: ReadonlyMap<string, PermissionEngine.Action> | undefined
			for (let i = 0; i < count; i++) {
				const address = readBatchTarget(targets, i, denseProto) as PermissionEngine.Address
				const action = resolveCachedAddress(catalog, address, lastDef, lastActions)
				if (address && typeof address === 'object' && address.definition !== lastDef) {
					const actions = PermissionCatalog.knownActions(catalog, address.definition)
					if (actions) {
						lastDef = address.definition
						lastActions = actions
					}
				}
				result[i] = action !== undefined && this.#evaluate(action)
			}
		}
		this.#assertFresh()
		return result
	}

	filterAllowed<T>(items: readonly T[], permissionOf: (item: T) => A): T[] {
		this.#assertFresh()
		if (!Array.isArray(items)) throw new TypeError('Permission batch requires an array')
		if (typeof permissionOf !== 'function') throw new TypeError('permissionOf must be a function')
		const result: T[] = []
		const count = items.length
		const handleOwner = this.#handleOwner
		const catalog = this.#catalog
		for (let i = 0; i < count; i++) {
			if (!(i in items)) continue
			const item = items[i]!
			const target = permissionOf(item)
			const action = handleOwner
				? resolveCheckTarget(handleOwner, catalog, target as Perm.CheckTarget)
				: PermissionCatalog.resolve(catalog, target as PermissionEngine.Address)
			this.#assertFresh()
			if (action !== undefined && this.#evaluate(action)) result.push(item)
		}
		this.#assertFresh()
		return result
	}

	#hasDecision(targets: readonly A[], decision: boolean): boolean {
		this.#assertFresh()
		if (!Array.isArray(targets)) throw new TypeError('Permission batch requires an array')
		const count = targets.length
		const denseProto = Object.getPrototypeOf(targets) === Array.prototype
		let found = false
		const handleOwner = this.#handleOwner
		const catalog = this.#catalog
		if (handleOwner) {
			for (let i = 0; i < count; i++) {
				const target = readBatchTarget(targets, i, denseProto) as Perm.CheckTarget
				const action = resolveCheckTarget(handleOwner, catalog, target)
				if (!found && (action !== undefined && this.#evaluate(action)) === decision) found = true
			}
		} else {
			let lastDef: PluginDefinitionAddress | undefined
			let lastActions: ReadonlyMap<string, PermissionEngine.Action> | undefined
			for (let i = 0; i < count; i++) {
				const address = readBatchTarget(targets, i, denseProto) as PermissionEngine.Address
				const action = resolveCachedAddress(catalog, address, lastDef, lastActions)
				if (address && typeof address === 'object' && address.definition !== lastDef) {
					const actions = PermissionCatalog.knownActions(catalog, address.definition)
					if (actions) {
						lastDef = address.definition
						lastActions = actions
					}
				}
				if (!found && (action !== undefined && this.#evaluate(action)) === decision) found = true
			}
		}
		this.#assertFresh()
		return found
	}

	#evaluate(action: PermissionEngine.Action): boolean {
		const view = this.#view
		return view ? requireDecision(view.can(action)) : this.#inMemory!(this.subjectKey, action)
	}

	#isFresh(): boolean {
		if (this.#catalog !== this.#state.catalog || this.#ownerLifetime.closed) return false
		const provider = this.#provider
		if (!provider) return true
		if (provider !== this.#state.activeProvider || provider.lifetime.closed) return false
		return checkProviderViewFresh(this.#view!, this.expiresAt)
	}

	#assertFresh(): void {
		const signal = this.#signal
		if (signal && isSignalAborted(signal)) throw signalReason(signal)
		if (!this.#isFresh()) throw staleView()
	}
}
