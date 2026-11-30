import { formatPluginDefinitionReference, type Context, type PluginContext } from '@pluxel/core'
import {
	admitOwnerInvocation,
	ownerInvocationSignal,
	releaseOwnerInvocation,
	type CoreCommitPublication,
	type CoreGenerationRejection,
	type CoreGenerationSettlement,
	type CorePluginLifecycleHooks,
} from '@pluxel/core/internal'
import { PermissionAccess } from './access'
import {
	actionAt,
	addressKey,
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
import { PermissionEngineError, type Perm, type PermissionEngine } from './token'

type Registration = {
	readonly owner: Owner
	readonly handle: Perm.Handle
	action: PermissionEngine.Action
}

type Generation = {
	readonly ctx: PluginContext
	phase: 'initializing' | 'finalized' | 'committed'
	owner?: Owner
}

type Owner = {
	readonly generation: Generation
	readonly signal: AbortSignal
	readonly definitionKey: string
	readonly scopes: Map<string, ScopeRegistration>
	actions: Map<string, Registration>
	forwarding?: { readonly providerSignal: AbortSignal; readonly signal: AbortSignal }
}

type Provider = Readonly<{ owner: Owner; runtime: PermissionEngine.Runtime }>
type AddressKey = ReturnType<typeof addressKey>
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

function notReady(): PermissionEngineError {
	return new PermissionEngineError('NOT_READY', 'Permission policy is unavailable')
}

function resolveSingle(catalog: PermissionCatalog, target: Registration | AddressKey) {
	if ('handle' in target) return target.action
	return catalog.action(target.definitionKey, target.action)
}

function requireDecision(value: unknown): boolean {
	if (typeof value !== 'boolean')
		throw new TypeError('Permission engine returned an invalid decision')
	return value
}

function requireView(value: boolean | PermissionEngine.View): PermissionEngine.View {
	if (
		!value ||
		typeof value !== 'object' ||
		typeof value.can !== 'function' ||
		!Number.isSafeInteger(value.policyRevision) ||
		value.policyRevision < 0 ||
		(value.expiresAt !== null && !Number.isFinite(value.expiresAt))
	) {
		throw new TypeError('Permission engine returned an invalid access view')
	}
	return value
}

function viewIsFresh(view: PermissionEngine.View, expiresAt: number | null): boolean {
	const fresh = view.isFresh
	if (typeof fresh !== 'boolean')
		throw new TypeError('Permission engine returned invalid view freshness')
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
	readonly #handles = new WeakMap<Perm.Handle, Registration>()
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
				const provider = { owner, runtime }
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
			if (provider !== this.#activeProvider || owner.signal.aborted) throw notReady()
			this.#assertCommitted(owner, scopeStatus)
		}
		return Object.freeze<PermissionEngine.Decisions>({
			can: async (address, context) => {
				const key = addressKey(address)
				assertActive(context)
				return this.#providerRead(owner, context, key)
			},
			access: async (context) => {
				assertActive(context)
				return this.#providerRead(owner, context, actionAt)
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
		const signal = ownerInvocationSignal(ctx)
		const owner: Owner = {
			generation,
			signal,
			definitionKey: formatPluginDefinitionReference(ctx.pluginInfo.definitionAddress),
			actions: new Map(),
			scopes: new Map(),
		}
		signal.addEventListener(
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
		if (owner.signal.aborted || owner.generation.phase !== 'initializing') {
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
				const handle = Object.freeze({ definition, action, defaultEffect }) as Perm.Handle
				entry = { owner, handle, action: Object.freeze({ definition, ...input }) }
				actions.set(action, entry)
				this.#handles.set(handle, entry)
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
			if (!owner.signal.aborted && reserved && reserved !== scope) throw scopeConflict(scope.name)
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
		const prior: Iterable<Owner> =
			this.#settled?.operation === settlement.operation ? this.#settled.owners : []
		const stopped = new Set(settlement.stopped)
		const scopes = new Map(this.#scopes)
		const actions: ActionIndex = new Map()
		for (const owner of this.#actionOwners) {
			if (!stopped.has(owner.generation.ctx)) indexActions(actions, owner)
		}
		const accepted = new Set<Owner>()
		for (const owner of prior) {
			if (owner.signal.aborted || stopped.has(owner.generation.ctx)) continue
			accepted.add(owner)
			indexActions(actions, owner)
			for (const [name, scope] of owner.scopes) scopes.set(name, scope)
		}
		const rejected: CoreGenerationRejection[] = []
		for (const ctx of settlement.started) {
			const owner = this.#generations.get(ctx)?.owner
			if (!owner) continue
			try {
				for (const [name, scope] of owner.scopes) {
					const existing = scopes.get(name)
					if (existing && existing !== scope) throw scopeConflict(name)
				}
				const definition = actions.get(owner.definitionKey)
				for (const [name, { action }] of owner.actions) {
					const existing = definition?.get(name)
					if (existing && !sameAction(existing, action))
						throw actionConflict(owner.definitionKey, name)
				}
			} catch (error) {
				rejected.push({ ctx, error })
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
		const stopped = new Set(publication.stopped)
		const actionOwners = new Set<Owner>()
		const newScopes: ScopeIndex = new Map()
		for (const owner of this.#actionOwners) {
			if (!stopped.has(owner.generation.ctx)) actionOwners.add(owner)
		}
		for (const { owner } of started) {
			if (!owner) continue
			if (owner.actions.size > 0) actionOwners.add(owner)
			for (const [name, scope] of owner.scopes) {
				if (!this.#scopes.has(name)) newScopes.set(name, scope)
			}
		}
		const actions: ActionIndex = new Map()
		for (const owner of actionOwners) indexActions(actions, owner, this.#actions)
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
			actionOwners,
			actions: sameActions(this.#actions, actions) ? this.#actions : actions,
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

	#registration(owner: Owner, handle: Perm.Handle): Registration {
		const registration = this.#handles.get(handle)
		if (registration?.owner !== owner) {
			throw new TypeError('Permission handle must belong to the calling Plugin generation')
		}
		return registration
	}

	#assertCommitted(owner: Owner, scopeStatus: 'ready' | 'pending'): void {
		if (owner.generation.phase !== 'committed' || scopeStatus === 'pending') throw notReady()
	}

	#can(
		candidate: Owner | undefined,
		handle: Perm.Handle,
		context: Perm.Context,
	): boolean | Promise<boolean> {
		const owner = this.#requireOwner(candidate)
		const registration = this.#registration(owner, handle)
		const scopeStatus = this.#registry.contextStatus(context)
		context.signal?.throwIfAborted()
		if (owner.signal.aborted) return false
		this.#assertCommitted(owner, scopeStatus)
		if (this.inMemory) return this.inMemory(context.subjectKey, registration.action)
		return this.#providerRead(owner, context, registration)
	}

	#access(candidate: Owner | undefined, context: Perm.Context): Perm.Access | Promise<Perm.Access> {
		const owner = this.#requireOwner(candidate)
		const scopeStatus = this.#registry.contextStatus(context)
		context.signal?.throwIfAborted()
		if (owner.signal.aborted) throw notReady()
		this.#assertCommitted(owner, scopeStatus)
		const resolve: ResolveAction<Perm.Handle> = (_, handle) =>
			this.#registration(owner, handle).action
		if (this.inMemory) return this.#view(owner, context, this.#catalog, resolve)
		return this.#providerRead(owner, context, resolve)
	}

	#providerRead(
		owner: Owner,
		context: Perm.Context,
		target: Registration | AddressKey,
	): Promise<boolean>
	#providerRead<A>(
		owner: Owner,
		context: Perm.Context,
		resolve: ResolveAction<A>,
	): Promise<Perm.Access<A>>
	async #providerRead<A>(
		owner: Owner,
		context: Perm.Context,
		query: Registration | AddressKey | ResolveAction<A>,
	): Promise<boolean | Perm.Access<A>> {
		const single = typeof query === 'function' ? undefined : query
		const handleRead = single !== undefined && 'handle' in single
		const provider = this.#activeProvider
		if (!provider || provider.owner.signal.aborted) throw notReady()
		const admission = admitOwnerInvocation(provider.owner.generation.ctx)
		try {
			let forwarding = owner.forwarding
			if (forwarding?.providerSignal !== admission.signal) {
				const signal =
					owner.signal === admission.signal
						? owner.signal
						: AbortSignal.any([owner.signal, admission.signal])
				owner.forwarding = forwarding = { providerSignal: admission.signal, signal }
			}
			const request = context.withSignal(forwarding.signal)
			for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#catalog
				const action = single && resolveSingle(catalog, single)
				const result = action
					? await provider.runtime.can(action, request)
					: await provider.runtime.access(request)
				context.signal?.throwIfAborted()
				if (owner.signal.aborted && handleRead) return false
				if (owner.signal.aborted || admission.signal.aborted || provider !== this.#activeProvider)
					throw notReady()
				if (catalog !== this.#catalog) continue
				if (action) return requireDecision(result)
				const view = requireView(result)
				if (!viewIsFresh(view, view.expiresAt)) continue
				if (typeof query === 'function')
					return this.#view(owner, context, catalog, query, { provider, view })
				// A valid address is offline. The snapshot confirmed that the engine is ready.
				return false
			}
			throw new PermissionEngineError(
				'POLICY_BUSY',
				'Permission policy or catalog changed during the read',
			)
		} catch (error) {
			if (context.signal?.aborted && error === context.signal.reason) throw error
			if (owner.signal.aborted && error === owner.signal.reason) {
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
		policy?: { provider: Provider; view: PermissionEngine.View },
	): Perm.Access<A> {
		const expiresAt = policy ? policy.view.expiresAt : null
		return new PermissionAccess(
			context.subjectKey,
			policy ? policy.view.policyRevision : 0,
			catalog.catalogRevision,
			expiresAt,
			context.signal,
			() =>
				!owner.signal.aborted &&
				catalog === this.#catalog &&
				(!policy ||
					(policy.provider === this.#activeProvider &&
						!policy.provider.owner.signal.aborted &&
						viewIsFresh(policy.view, expiresAt))),
			(target: A) => resolve(catalog, target),
			policy
				? (action) => requireDecision(policy.view.can(action))
				: (action) => this.inMemory!(context.subjectKey, action),
		)
	}
}
