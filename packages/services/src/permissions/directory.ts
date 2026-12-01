import { formatPluginDefinitionReference, type Context, type PluginContext } from '@pluxel/core'
import {
	admitOwnerInvocation,
	ownerInvocationLifetime,
	releaseOwnerInvocation,
	type CoreCommitPublication,
	type CoreGenerationRejection,
	type CoreGenerationSettlement,
	type CorePluginLifecycleHooks,
	type OwnerInvocationLifetime,
} from '@pluxel/core/internal'
import { PermissionAccess } from './access'
import {
	readAddress,
	PermissionCatalog,
	sameAction,
	sameActions,
	type ActionIndex,
} from './catalog'
import { isWellFormedText, type ScopeValue } from './codec'
import {
	assertActionDeclaration,
	type ActionDeclaration,
	type ActionTable,
	type ScopeDefinition,
} from './definition'
import { ScopeRegistry, type ScopeRegistration } from './scope'
import { PermissionEngineError, type handleBrand, type Perm, type PermissionEngine } from './token'

type Registration = {
	readonly owner: Owner
	readonly handle: Perm.Handle
	action: PermissionEngine.Action
}

class ActionHandle implements Perm.Handle {
	declare readonly [handleBrand]: true
	readonly #registration: Registration
	readonly definition: Perm.Handle['definition']
	readonly action: string
	readonly defaultEffect: Perm.Handle['defaultEffect']

	private constructor(owner: Owner, descriptor: PermissionEngine.Action) {
		this.definition = descriptor.definition
		this.action = descriptor.action
		this.defaultEffect = descriptor.defaultEffect
		this.#registration = { owner, handle: this, action: descriptor }
		// Keep the public handle a frozen plain record with an unforgeable private registration.
		Object.setPrototypeOf(this, Object.prototype)
		Object.freeze(this)
	}

	static register(owner: Owner, action: PermissionEngine.Action): Registration {
		return new ActionHandle(owner, action).#registration
	}

	static read(owner: Owner, handle: Perm.Handle): Registration {
		if (typeof handle === 'object' && handle !== null && #registration in handle) {
			const registration = handle.#registration
			if (registration.owner === owner) return registration
		}
		throw new TypeError('Permission handle must belong to the calling Plugin generation')
	}
}

type Generation = {
	readonly ctx: PluginContext
	phase: 'initializing' | 'finalized' | 'committed'
	owner?: Owner
}

type Owner = {
	readonly generation: Generation
	readonly lifetime: OwnerInvocationLifetime
	readonly definitionKey: string
	readonly scopes: Map<string, ScopeRegistration>
	actions: Map<string, Registration>
	forwarding?: {
		readonly providerSignal: AbortSignal
		readonly signal: AbortSignal
		readonly requests: WeakMap<Perm.Context, Perm.Context>
	}
}

type Provider = Readonly<{
	owner: Owner
	runtime: PermissionEngine.Runtime
	cached: PermissionEngine.Runtime['cached']
}>
type ProviderView = Readonly<{
	provider: Provider
	view: PermissionEngine.View
	policyRevision: number
	expiresAt: number | null
}>
type ResolveAction<A> = (
	catalog: PermissionCatalog,
	target: A,
) => PermissionEngine.Action | undefined
type ScopeIndex = Map<string, ScopeRegistration>
type Prepared = {
	readonly publication: CoreCommitPublication
	readonly started: readonly Generation[]
	readonly actionOwners: ReadonlySet<Owner>
	readonly actions: ActionIndex
	readonly newScopes: ScopeIndex
	readonly bindings: readonly (readonly [Registration, PermissionEngine.Action])[]
	readonly provider?: Provider
	scopes: ScopeIndex
	catalog: PermissionCatalog
}

export type InMemoryDecision = (subjectKey: string, action: PermissionEngine.Action) => boolean

const READ_ATTEMPTS = 3
const SETTLED = Promise.resolve()

function forwardContext(
	owner: Owner,
	providerSignal: AbortSignal,
	context: Perm.Context,
): Perm.Context {
	let forwarding = owner.forwarding
	if (forwarding?.providerSignal !== providerSignal) {
		const signal =
			owner.lifetime.signal === providerSignal
				? owner.lifetime.signal
				: AbortSignal.any([owner.lifetime.signal, providerSignal])
		owner.forwarding = forwarding = { providerSignal, signal, requests: new WeakMap() }
	}
	if (!context.signal) return context.withSignal(forwarding.signal)
	const prior = forwarding.requests.get(context)
	if (prior) return prior
	const request = context.withSignal(forwarding.signal)
	forwarding.requests.set(context, request)
	return request
}

function notReady(): PermissionEngineError {
	return new PermissionEngineError('NOT_READY', 'Permission policy is unavailable')
}

function resolveSingle(
	catalog: PermissionCatalog,
	target: Registration | PermissionEngine.Address,
) {
	if ('handle' in target) return target.action
	return PermissionCatalog.resolve(catalog, target)
}

function observeAsyncRead(value: unknown): boolean {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
	const then = (value as { then?: unknown }).then
	if (typeof then !== 'function') return false
	// A faulty synchronous provider can reject after the Host has reported its contract error.
	void new Promise((resolve, reject) => {
		Reflect.apply(then, value, [resolve, reject])
	}).catch(() => {})
	return true
}

function requireDecision(value: unknown): boolean {
	if (typeof value === 'boolean') return value
	observeAsyncRead(value)
	throw new TypeError('Permission engine returned an invalid decision')
}

function readProviderView(provider: Provider, view: boolean | PermissionEngine.View): ProviderView {
	if (view && typeof view === 'object' && typeof view.can === 'function') {
		const { policyRevision, expiresAt } = view
		if (
			Number.isSafeInteger(policyRevision) &&
			policyRevision >= 0 &&
			(expiresAt === null || Number.isFinite(expiresAt))
		) {
			return { provider, view, policyRevision, expiresAt }
		}
		observeAsyncRead(policyRevision)
		observeAsyncRead(expiresAt)
	}
	throw new TypeError('Permission engine returned an invalid access view')
}

function viewIsFresh({ view, expiresAt }: ProviderView): boolean {
	const fresh = view.isFresh
	if (typeof fresh !== 'boolean') {
		observeAsyncRead(fresh)
		throw new TypeError('Permission engine returned invalid view freshness')
	}
	return fresh && (expiresAt === null || Date.now() < expiresAt)
}

function scopeConflict(key: string): TypeError {
	return new TypeError(`Conflicting types for permission scope ${key}`)
}

function actionConflict(definition: string, action: string): TypeError {
	return new TypeError(`Conflicting declarations for permission ${definition} ${action}`)
}

function indexActions(index: ActionIndex, owner: Owner, previous?: ActionIndex): void {
	if (owner.actions.size === 0) return
	const key = owner.definitionKey
	let actions = index.get(key)
	if (!actions) index.set(key, (actions = new Map()))
	for (const [name, { action }] of owner.actions) {
		if (actions.has(name)) continue
		const prior = previous?.get(key)?.get(name)
		actions.set(name, prior && sameAction(prior, action) ? prior : action)
	}
}

/** One directory and provider slot per Host root. Core owns the publication sequence. */
export class PermissionDirectory {
	readonly lifecycleHooks: CorePluginLifecycleHooks = {
		finalizeGeneration: ({ ctx }) => {
			this.#generation(ctx).phase = 'finalized'
		},
		settleGenerations: (settlement) => this.#settle(settlement),
		prepareCommit: (publication) => this.#prepare(publication),
		publishCommit: (publication) => this.#publish(publication),
	}

	readonly #generations = new WeakMap<Context, Generation>()
	readonly #registry = new ScopeRegistry()
	#actionOwners: ReadonlySet<Owner> = new Set()
	#actions: ActionIndex = new Map()
	#scopes: ScopeIndex = new Map()
	#catalog = new PermissionCatalog(0, this.#registry.snapshot(this.#scopes), this.#actions)
	#reservation?: Provider
	#activeProvider?: Provider
	#settled?: {
		readonly operation: CoreGenerationSettlement['operation']
		readonly owners: Set<Owner>
	}
	#prepared?: Prepared

	constructor(private readonly inMemory: InMemoryDecision | undefined) {}

	perm(ctx: Context): Perm {
		const owner = ctx.pluginInfo ? this.#owner(ctx as PluginContext) : undefined
		return Object.freeze<Perm>({
			registerActions: (declaration) => this.#registerActions(owner, declaration),
			registerScope: (definition) => this.#registerScope(owner, definition),
			can: (handle, context) => {
				try {
					return Promise.resolve(this.#can(owner, handle, context))
				} catch (error) {
					return Promise.reject(error)
				}
			},
			access: (context) => {
				try {
					return Promise.resolve(this.#access(owner, context))
				} catch (error) {
					return Promise.reject(error)
				}
			},
		})
	}

	engine(ctx: Context): PermissionEngine {
		if (!ctx.pluginInfo) throw new TypeError('Permission engines require a Plugin generation')
		const owner = this.#owner(ctx as PluginContext)
		const slot = {
			provide: (runtime: PermissionEngine.Runtime) => {
				this.#assertInitializing(owner)
				if (this.#reservation) throw new TypeError('A permission engine is already reserved')
				if (!runtime || typeof runtime.can !== 'function' || typeof runtime.access !== 'function')
					throw new TypeError('Permission engine must implement can and access')
				const { cached } = runtime
				if (
					cached !== undefined &&
					(!cached ||
						typeof cached !== 'object' ||
						(cached.can !== undefined && typeof cached.can !== 'function') ||
						(cached.access !== undefined && typeof cached.access !== 'function'))
				)
					throw new TypeError('Cached permission reads must be synchronous methods')
				const provider = { owner, runtime, cached }
				this.#reservation = provider
				return this.#decisions(provider)
			},
		}
		return Object.freeze(
			Object.defineProperty(slot, 'catalog', {
				enumerable: true,
				get: () => this.#catalog,
			}),
		) as PermissionEngine
	}

	#decisions(provider: Provider): PermissionEngine.Decisions {
		const { owner } = provider
		const assertActive = (context: Perm.Context) => {
			const scopeStatus = this.#registry.contextStatus(context)
			context.signal?.throwIfAborted()
			if (provider !== this.#activeProvider || owner.lifetime.closed) throw notReady()
			this.#assertCommitted(owner, scopeStatus)
		}
		return Object.freeze<PermissionEngine.Decisions>({
			can: async (address, context) => {
				const target = readAddress(address)
				assertActive(context)
				return this.#providerRead(owner, context, target)
			},
			access: async (context) => {
				assertActive(context)
				return this.#providerRead(owner, context, PermissionCatalog.resolve)
			},
		})
	}

	#generation(ctx: PluginContext): Generation {
		let generation = this.#generations.get(ctx)
		if (!generation) {
			generation = { ctx, phase: 'initializing' }
			this.#generations.set(ctx, generation)
		}
		return generation
	}

	#owner(ctx: PluginContext): Owner {
		const generation = this.#generation(ctx)
		if (generation.owner) return generation.owner
		const lifetime = ownerInvocationLifetime(ctx)
		const owner: Owner = {
			generation,
			lifetime,
			definitionKey: formatPluginDefinitionReference(ctx.pluginInfo.definitionAddress),
			actions: new Map(),
			scopes: new Map(),
		}
		lifetime.signal.addEventListener(
			'abort',
			() => {
				for (const scope of owner.scopes.values()) this.#registry.release(scope)
				owner.scopes.clear()
				owner.forwarding = undefined
				if (this.#reservation?.owner === owner) this.#reservation = undefined
			},
			{ once: true },
		)
		generation.owner = owner
		return owner
	}

	#assertInitializing(owner: Owner): void {
		if (owner.lifetime.closed || owner.generation.phase !== 'initializing') {
			throw new TypeError('Permission registrations require an initializing Plugin generation')
		}
	}

	#requireOwner(owner: Owner | undefined): Owner {
		if (!owner) throw new TypeError('Permission actions require a Plugin generation')
		return owner
	}

	#registerActions<const T extends ActionTable>(
		candidate: Owner | undefined,
		declaration: ActionDeclaration<T>,
	): { readonly [K in keyof T]: Perm.Handle<T[K]['action']> } {
		const owner = this.#requireOwner(candidate)
		this.#assertInitializing(owner)
		assertActionDeclaration(declaration)
		const entries = Object.entries(declaration as ActionDeclaration)
		for (const [, { action, description }] of entries) {
			if (typeof description !== 'function' || owner.actions.has(action)) continue
			try {
				if (isWellFormedText(description())) continue
				throw new TypeError('Description must be a non-empty, well-formed string')
			} catch (cause) {
				throw new TypeError(
					`Invalid default description for permission ${owner.definitionKey} ${action}`,
					{
						cause,
					},
				)
			}
		}
		const actions = new Map(owner.actions)
		const handles: [string, Perm.Handle][] = []
		for (const [member, input] of entries) {
			const { action, defaultEffect } = input
			let entry = actions.get(action)
			if (entry) {
				if (
					entry.action.defaultEffect !== defaultEffect ||
					entry.action.description !== input.description
				)
					throw actionConflict(owner.definitionKey, action)
			} else {
				const definition = owner.generation.ctx.pluginInfo.definitionAddress
				entry = ActionHandle.register(owner, Object.freeze({ definition, ...input }))
				actions.set(action, entry)
			}
			handles.push([member, entry.handle])
		}
		owner.actions = actions
		return Object.freeze(Object.fromEntries(handles)) as {
			readonly [K in keyof T]: Perm.Handle<T[K]['action']>
		}
	}

	#registerScope<T extends ScopeValue>(
		owner: Owner | undefined,
		definition: ScopeDefinition<T>,
	): Perm.ScopeKey<T> {
		if (owner) this.#assertInitializing(owner)
		const scope = this.#registry.reserve(definition)
		let retained = false
		try {
			const existing = this.#scopes.get(scope.name)
			if (existing && existing !== scope) throw scopeConflict(scope.name)
			if (owner) {
				const prior = owner.scopes.get(scope.name)
				if (prior && prior !== scope) throw scopeConflict(scope.name)
				if (!prior) {
					owner.scopes.set(scope.name, scope)
					retained = true
				}
			} else if (!existing) {
				this.#registerRootScope(scope)
			}
			return scope.key
		} finally {
			if (!retained) this.#registry.release(scope)
		}
	}

	#registerRootScope(scope: ScopeRegistration): void {
		for (const owner of this.#settled?.owners ?? []) {
			const reserved = owner.scopes.get(scope.name)
			if (!owner.lifetime.closed && reserved && reserved !== scope) throw scopeConflict(scope.name)
		}
		const scopes = new Map(this.#scopes).set(scope.name, scope)
		const catalog = new PermissionCatalog(
			this.#catalog.catalogRevision + 1,
			this.#registry.snapshot(scopes),
			this.#actions,
		)
		this.#registry.commit(scope)
		this.#scopes = scopes
		this.#catalog = catalog
		if (this.#prepared) this.#prepareCatalog(this.#prepared)
	}

	#settle(settlement: CoreGenerationSettlement): readonly CoreGenerationRejection[] {
		const stopped = new Set(settlement.stopped)
		const candidates: Owner[] = []
		const definitions = new Set<string>()
		for (const ctx of settlement.started) {
			const owner = this.#generations.get(ctx)?.owner
			if (!owner || (owner.actions.size === 0 && owner.scopes.size === 0)) continue
			candidates.push(owner)
			if (owner.actions.size > 0) definitions.add(owner.definitionKey)
		}
		const scopes: ScopeIndex = new Map()
		const actions: ActionIndex = new Map()
		if (definitions.size > 0) {
			for (const owner of this.#actionOwners) {
				if (definitions.has(owner.definitionKey) && !stopped.has(owner.generation.ctx))
					indexActions(actions, owner)
			}
		}
		const accepted = new Set<Owner>()
		const prior: Iterable<Owner> =
			this.#settled?.operation === settlement.operation ? this.#settled.owners : []
		for (const owner of prior) {
			if (owner.lifetime.closed || stopped.has(owner.generation.ctx)) continue
			accepted.add(owner)
			if (definitions.has(owner.definitionKey)) indexActions(actions, owner)
			for (const [name, scope] of owner.scopes) scopes.set(name, scope)
		}
		const rejected: CoreGenerationRejection[] = []
		for (const owner of candidates) {
			try {
				for (const [name, scope] of owner.scopes) {
					const existing = scopes.get(name) ?? this.#scopes.get(name)
					if (existing && existing !== scope) throw scopeConflict(name)
				}
				const definition = actions.get(owner.definitionKey)
				for (const [name, { action }] of owner.actions) {
					const existing = definition?.get(name)
					if (existing && !sameAction(existing, action))
						throw actionConflict(owner.definitionKey, name)
				}
			} catch (error) {
				rejected.push({ ctx: owner.generation.ctx, error })
				continue
			}
			accepted.add(owner)
			indexActions(actions, owner)
			for (const [name, scope] of owner.scopes) scopes.set(name, scope)
		}
		this.#settled = { operation: settlement.operation, owners: accepted }
		return rejected
	}

	#prepare(publication: CoreCommitPublication): void {
		const started = publication.started.map((ctx) => this.#generation(ctx))
		let actionOwners: Set<Owner> | undefined
		const changedDefinitions = new Set<string>()
		const newScopes: ScopeIndex = new Map()
		for (const ctx of publication.stopped) {
			const owner = this.#generations.get(ctx)?.owner
			if (owner && this.#actionOwners.has(owner)) {
				actionOwners ??= new Set(this.#actionOwners)
				actionOwners.delete(owner)
				changedDefinitions.add(owner.definitionKey)
			}
		}
		for (const { owner } of started) {
			if (!owner) continue
			if (owner.actions.size > 0) {
				actionOwners ??= new Set(this.#actionOwners)
				actionOwners.add(owner)
				changedDefinitions.add(owner.definitionKey)
			}
			for (const [name, scope] of owner.scopes) {
				if (!this.#scopes.has(name)) newScopes.set(name, scope)
			}
		}
		let actions = this.#actions
		if (actionOwners) {
			const next: ActionIndex = new Map()
			for (const owner of actionOwners) {
				const key = owner.definitionKey
				if (changedDefinitions.has(key)) indexActions(next, owner, this.#actions)
				else if (!next.has(key)) next.set(key, this.#actions.get(key)!)
			}
			if (!sameActions(this.#actions, next)) actions = next
		}
		const bindings: [Registration, PermissionEngine.Action][] = []
		for (const { owner } of started) {
			if (!owner) continue
			for (const [name, registration] of owner.actions) {
				bindings.push([registration, actions.get(owner.definitionKey)!.get(name)!])
			}
		}
		const reservation = this.#reservation
		const provider =
			reservation &&
			(reservation === this.#activeProvider || started.includes(reservation.owner.generation))
				? reservation
				: undefined
		const prepared: Prepared = {
			publication,
			started,
			actionOwners: actionOwners ?? this.#actionOwners,
			actions,
			newScopes,
			bindings,
			provider,
			scopes: this.#scopes,
			catalog: this.#catalog,
		}
		this.#prepareCatalog(prepared)
		this.#prepared = prepared
	}

	#prepareCatalog(prepared: Prepared): void {
		// A root registration between preparation and publication updates both projections.
		const pending = [...prepared.newScopes].filter(([name]) => !this.#scopes.has(name))
		prepared.scopes = pending.length > 0 ? new Map([...this.#scopes, ...pending]) : this.#scopes
		prepared.catalog =
			prepared.actions === this.#actions && prepared.scopes === this.#scopes
				? this.#catalog
				: new PermissionCatalog(
						this.#catalog.catalogRevision + 1,
						prepared.scopes === this.#scopes
							? this.#catalog.scopes
							: this.#registry.snapshot(prepared.scopes),
						prepared.actions,
					)
	}

	#publish(publication: CoreCommitPublication): undefined {
		const prepared = this.#prepared
		if (!prepared || prepared.publication !== publication) {
			throw new Error('Permission publication was not prepared')
		}
		for (const scope of prepared.newScopes.values()) this.#registry.commit(scope)
		for (const [registration, action] of prepared.bindings) registration.action = action
		for (const generation of prepared.started) generation.phase = 'committed'
		this.#actionOwners = prepared.actionOwners
		this.#actions = prepared.actions
		this.#scopes = prepared.scopes
		this.#catalog = prepared.catalog
		this.#activeProvider = prepared.provider
		this.#prepared = undefined
		this.#settled = undefined
		return undefined
	}

	#assertCommitted(owner: Owner, scopeStatus: 'ready' | 'pending'): void {
		if (owner.generation.phase !== 'committed' || scopeStatus === 'pending') throw notReady()
	}

	#ownersLive(owner: Owner, provider: Provider | undefined): boolean {
		return (
			!owner.lifetime.closed &&
			(!provider || (provider === this.#activeProvider && !provider.owner.lifetime.closed))
		)
	}

	#bindingCurrent(
		owner: Owner,
		provider: Provider | undefined,
		catalog: PermissionCatalog,
	): boolean {
		return catalog === this.#catalog && this.#ownersLive(owner, provider)
	}

	#can(
		candidate: Owner | undefined,
		handle: Perm.Handle,
		context: Perm.Context,
	): boolean | Promise<boolean> {
		const owner = this.#requireOwner(candidate)
		const registration = ActionHandle.read(owner, handle)
		const scopeStatus = this.#registry.contextStatus(context)
		context.signal?.throwIfAborted()
		if (owner.lifetime.closed) return false
		this.#assertCommitted(owner, scopeStatus)
		if (this.inMemory) return this.inMemory(context.subjectKey, registration.action)
		return this.#providerRead(owner, context, registration)
	}

	#access(candidate: Owner | undefined, context: Perm.Context): Perm.Access | Promise<Perm.Access> {
		const owner = this.#requireOwner(candidate)
		const scopeStatus = this.#registry.contextStatus(context)
		context.signal?.throwIfAborted()
		if (owner.lifetime.closed) throw notReady()
		this.#assertCommitted(owner, scopeStatus)
		const resolve: ResolveAction<Perm.Handle> = (_, handle) =>
			ActionHandle.read(owner, handle).action
		if (this.inMemory) return this.#view(owner, context, this.#catalog, resolve)
		return this.#providerRead(owner, context, resolve)
	}

	#providerRead(
		owner: Owner,
		context: Perm.Context,
		target: Registration | PermissionEngine.Address,
	): Promise<boolean>
	#providerRead<A>(
		owner: Owner,
		context: Perm.Context,
		resolve: ResolveAction<A>,
	): Promise<Perm.Access<A>>
	async #providerRead<A>(
		owner: Owner,
		context: Perm.Context,
		query: Registration | PermissionEngine.Address | ResolveAction<A>,
	): Promise<boolean | Perm.Access<A>> {
		const single = typeof query === 'function' ? undefined : query
		const handleRead = single !== undefined && 'handle' in single
		const provider = this.#activeProvider
		if (!provider || provider.owner.lifetime.closed) throw notReady()
		const admission = admitOwnerInvocation(provider.owner.generation.ctx)
		try {
			let request: Perm.Context | undefined
			for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#catalog
				const action = single && resolveSingle(catalog, single)
				const cached = action
					? provider.cached?.can?.(action, context)
					: provider.cached?.access?.(context)
				let result: boolean | PermissionEngine.View
				if (cached === undefined) {
					request ??= forwardContext(owner, admission.signal, context)
					request.signal?.throwIfAborted()
					result = action
						? await provider.runtime.can(action, request)
						: await provider.runtime.access(request)
				} else {
					if (typeof cached !== 'boolean' && observeAsyncRead(cached)) {
						throw new TypeError('Cached permission reads must return synchronously')
					}
					result = cached
					// A caller may cancel or a generation may close before the public promise settles.
					await SETTLED
				}
				context.signal?.throwIfAborted()
				if (!this.#ownersLive(owner, provider)) {
					if (handleRead && owner.lifetime.closed) return false
					throw notReady()
				}
				if (catalog !== this.#catalog) continue
				if (action) return requireDecision(result)
				const policy = readProviderView(provider, result)
				context.signal?.throwIfAborted()
				const fresh = this.#bindingCurrent(owner, provider, catalog) && viewIsFresh(policy)
				context.signal?.throwIfAborted()
				if (!this.#ownersLive(owner, provider)) throw notReady()
				if (!fresh || catalog !== this.#catalog) continue
				if (typeof query === 'function') return this.#view(owner, context, catalog, query, policy)
				// A valid address is offline. The snapshot confirmed that the engine is ready.
				return false
			}
			throw new PermissionEngineError(
				'POLICY_BUSY',
				'Permission policy or catalog changed during the read',
			)
		} catch (error) {
			if (context.signal?.aborted && error === context.signal.reason) throw error
			if (owner.lifetime.closed && error === owner.lifetime.signal.reason) {
				if (handleRead) return false
				throw notReady()
			}
			if (admission.signal.aborted && error === admission.signal.reason) throw notReady()
			throw error
		} finally {
			releaseOwnerInvocation(admission)
		}
	}

	#view<A>(
		owner: Owner,
		context: Perm.Context,
		catalog: PermissionCatalog,
		resolve: ResolveAction<A>,
		policy?: ProviderView,
	): Perm.Access<A> {
		const signal = context.signal
		const provider = policy?.provider
		return new PermissionAccess(
			context.subjectKey,
			policy?.policyRevision ?? 0,
			catalog.catalogRevision,
			policy?.expiresAt ?? null,
			signal,
			() => this.#bindingCurrent(owner, provider, catalog),
			policy && (() => viewIsFresh(policy)),
			(target: A) => resolve(catalog, target),
			policy
				? (action) => requireDecision(policy.view.can(action))
				: (action) => this.inMemory!(context.subjectKey, action),
		)
	}
}
