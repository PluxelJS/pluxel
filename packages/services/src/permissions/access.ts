import type { PluginDefinitionAddress } from '@pluxel/core'
import type { OwnerInvocationLifetime } from '@pluxel/core/internal'
import { PermissionCatalog } from './catalog'
import { isSignalAborted, signalReason } from './context'
import { actionOwners, parsePermissionActionName } from './definition'
import { PermissionEngineError } from './errors'
import type { Perm, PermissionEngine } from './token'

export type InMemoryDecision = (subjectKey: string, action: PermissionEngine.Action) => boolean

export interface DirectoryProviderState {
	readonly lifetime: OwnerInvocationLifetime
}

export interface DirectoryState {
	catalog: PermissionCatalog
	activeProvider: DirectoryProviderState | undefined
}

export function resolveActionDefinition(
	catalog: PermissionCatalog,
	target: Perm.Action,
): PermissionEngine.Action | undefined {
	if (typeof target !== 'object' || target === null)
		throw new TypeError('Expected a permission action declaration')
	const cached = PermissionCatalog.lookupTarget(catalog, target)
	if (cached !== undefined) return cached ?? undefined
	const definitionKey = actionOwners.get(target)
	if (definitionKey === undefined) throw new TypeError('Expected a permission action declaration')
	return PermissionCatalog.cacheTarget(catalog, target, definitionKey, target.action)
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
	return new PermissionEngineError({ reason: 'stale_view', message: 'Permission view is stale' })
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
		parsePermissionActionName(address.action)
		return undefined
	}
	return PermissionCatalog.resolve(catalog, address)
}

export class PermissionAccess<A> implements Perm.Access<A> {
	readonly #state: DirectoryState
	readonly #catalog: PermissionCatalog
	readonly #ownerLifetime: OwnerInvocationLifetime
	readonly #businessTargets: boolean
	readonly #provider: DirectoryProviderState | undefined
	readonly #view: PermissionEngine.View | undefined
	readonly #inMemory: InMemoryDecision | undefined
	readonly #signal: AbortSignal | undefined
	readonly catalogRevision: number
	readonly subjectKey: string
	readonly policyRevision: number
	readonly expiresAt: number | null

	private constructor(
		state: DirectoryState,
		catalog: PermissionCatalog,
		ownerLifetime: OwnerInvocationLifetime,
		businessTargets: boolean,
		provider: DirectoryProviderState | undefined,
		view: PermissionEngine.View | undefined,
		inMemory: InMemoryDecision | undefined,
		subjectKey: string,
		policyRevision: number,
		expiresAt: number | null,
		signal: AbortSignal | undefined,
	) {
		this.#state = state
		this.#catalog = catalog
		this.#ownerLifetime = ownerLifetime
		this.#businessTargets = businessTargets
		this.#provider = provider
		this.#view = view
		this.#inMemory = inMemory
		this.#signal = signal
		this.catalogRevision = catalog.catalogRevision
		this.subjectKey = subjectKey
		this.policyRevision = policyRevision
		this.expiresAt = expiresAt
		Object.freeze(this)
	}

	static forInMemory(
		state: DirectoryState,
		catalog: PermissionCatalog,
		ownerLifetime: OwnerInvocationLifetime,
		inMemory: InMemoryDecision,
		context: Perm.Context,
	): PermissionAccess<Perm.Action> {
		return new PermissionAccess<Perm.Action>(
			state,
			catalog,
			ownerLifetime,
			true,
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
		businessTargets: boolean,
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
			businessTargets,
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
		const action = this.#businessTargets
			? resolveActionDefinition(this.#catalog, target as Perm.Action)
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
		const businessTargets = this.#businessTargets
		const view = this.#view
		const catalog = this.#catalog
		if (businessTargets) {
			if (view) {
				for (let i = 0; i < count; i++) {
					const target = readBatchTarget(targets, i, denseProto) as Perm.Action
					const action = resolveActionDefinition(catalog, target)
					result[i] = action !== undefined && requireDecision(view.can(action))
				}
			} else {
				const inMemory = this.#inMemory!
				const subjectKey = this.subjectKey
				for (let i = 0; i < count; i++) {
					const target = readBatchTarget(targets, i, denseProto) as Perm.Action
					const action = resolveActionDefinition(catalog, target)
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
		const businessTargets = this.#businessTargets
		const catalog = this.#catalog
		for (let i = 0; i < count; i++) {
			if (!(i in items)) continue
			const item = items[i]!
			const target = permissionOf(item)
			const action = businessTargets
				? resolveActionDefinition(catalog, target as Perm.Action)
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
		const businessTargets = this.#businessTargets
		const catalog = this.#catalog
		if (businessTargets) {
			for (let i = 0; i < count; i++) {
				const target = readBatchTarget(targets, i, denseProto) as Perm.Action
				const action = resolveActionDefinition(catalog, target)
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
