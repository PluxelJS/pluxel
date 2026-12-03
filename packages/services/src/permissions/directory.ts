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
import {
	ActionHandle,
	checkProviderViewFresh,
	observeAsyncRead,
	PermissionAccess,
	requireDecision,
	type ActionRegistration,
	type DirectoryState,
	type InMemoryDecision,
} from './access'
import {
	PermissionCatalog,
	readAddress,
	sameAction,
	sameActions,
	type ActionIndex,
} from './catalog'
import { isWellFormedText, requireFields, type ScopeValue } from './codec'
import {
	isSignalAborted,
	replaceContextSignal,
	signalReason,
	throwIfSignalAborted,
} from './context'
import {
	assertActionDeclaration,
	type ActionDeclaration,
	type ActionTable,
	type ScopeDefinition,
} from './definition'
import { ScopeRegistry, type ScopeRegistration } from './scope'
import { PermissionEngineError, type Perm, type PermissionEngine } from './token'
import { ProtectedOperationConstructor } from './operation'
import { operationIssuer } from '../commands/operation'

export type { InMemoryDecision } from './access'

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
	actions: Map<string, ActionRegistration>
	forwarding?: {
		readonly providerSignal: AbortSignal
		readonly signal: AbortSignal
		readonly requests: WeakMap<Perm.Context, Perm.Context>
	}
}

type Provider = Readonly<{
	owner: Owner
	lifetime: OwnerInvocationLifetime
	runtime: PermissionEngine.Runtime
	cached: PermissionEngine.Runtime['cached']
}>

type ScopeIndex = Map<string, ScopeRegistration>
type Prepared = {
	readonly publication: CoreCommitPublication
	readonly started: readonly Generation[]
	readonly actionOwners: ReadonlySet<Owner>
	readonly actions: ActionIndex
	readonly newScopes: ScopeIndex
	readonly newOrdinals: readonly (readonly [string, string, number])[]
	readonly nextActionOrdinal: number
	readonly bindings: readonly (readonly [ActionRegistration, PermissionEngine.Action])[]
	readonly provider?: Provider
	scopes: ScopeIndex
	catalog: PermissionCatalog
}

const READ_ATTEMPTS = 3
const ALLOWED = Promise.resolve(true)
const DENIED = Promise.resolve(false)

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
	const callerSignal = context.signal
	if (!callerSignal) return replaceContextSignal(context, forwarding.signal)
	const prior = forwarding.requests.get(context)
	if (prior) return prior
	const combined =
		owner.lifetime.signal === providerSignal
			? AbortSignal.any([callerSignal, providerSignal])
			: AbortSignal.any([callerSignal, owner.lifetime.signal, providerSignal])
	const request = replaceContextSignal(context, combined)
	forwarding.requests.set(context, request)
	return request
}

function notReady(): PermissionEngineError {
	return new PermissionEngineError('NOT_READY', 'Permission policy is unavailable')
}

function policyBusy(): PermissionEngineError {
	return new PermissionEngineError(
		'POLICY_BUSY',
		'Permission policy or catalog changed during the read',
	)
}

function readCachedDecision(value: unknown): boolean {
	if (typeof value === 'boolean') return value
	if (observeAsyncRead(value)) {
		throw new TypeError('Cached permission reads must return synchronously')
	}
	throw new TypeError('Permission engine returned an invalid decision')
}

function normalizeColdReadError(
	error: unknown,
	owner: Owner,
	context: Perm.Context,
	admissionSignal: AbortSignal,
	handleRead: boolean,
): false {
	if (
		context.signal &&
		isSignalAborted(context.signal) &&
		Object.is(error, signalReason(context.signal))
	)
		throw error
	if (owner.lifetime.closed && Object.is(error, signalReason(owner.lifetime.signal))) {
		if (handleRead) return false
		throw notReady()
	}
	if (isSignalAborted(admissionSignal) && Object.is(error, signalReason(admissionSignal)))
		throw notReady()
	throw error
}

function scopeConflict(key: string): TypeError {
	return new TypeError(`Conflicting types for permission scope ${key}`)
}

function actionConflict(definition: string, action: string): TypeError {
	return new TypeError(`Conflicting declarations for permission ${definition} ${action}`)
}

function indexActions(
	index: ActionIndex,
	owner: Owner,
	previous?: ActionIndex,
	assignOrdinal?: (definitionKey: string, action: string) => number,
): void {
	if (owner.actions.size === 0) return
	const key = owner.definitionKey
	let actions = index.get(key)
	if (!actions) index.set(key, (actions = new Map()))
	for (const [name, { action }] of owner.actions) {
		if (actions.has(name)) continue
		const prior = previous?.get(key)?.get(name)
		if (prior && sameAction(prior, action)) {
			actions.set(name, prior)
		} else if (assignOrdinal) {
			actions.set(
				name,
				Object.freeze({
					definition: action.definition,
					ordinal: assignOrdinal(key, name),
					action: action.action,
					description: action.description,
					defaultEffect: action.defaultEffect,
				}),
			)
		} else {
			actions.set(name, action)
		}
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
	readonly #actionOrdinals = new Map<string, Map<string, number>>()
	#nextActionOrdinal = 0
	#actionOwners: ReadonlySet<Owner> = new Set()
	#actions: ActionIndex = new Map()
	#scopes: ScopeIndex = new Map()
	readonly #state: DirectoryState = {
		catalog: new PermissionCatalog(0, this.#registry.snapshot(this.#scopes), this.#actions),
		activeProvider: undefined,
	}
	#reservation?: Provider
	#settled?: {
		readonly operation: CoreGenerationSettlement['operation']
		readonly owners: Set<Owner>
	}
	#prepared?: Prepared

	constructor(private readonly inMemory: InMemoryDecision | undefined) {}

	perm(ctx: Context): Perm {
		const owner = ctx.pluginInfo ? this.#owner(ctx as PluginContext) : undefined
		return Object.freeze<Perm>({
			protect: (config) => {
				const publisher = this.#requireOwner(owner)
				this.#assertInitializing(publisher)
				requireFields(config, ['action', 'scope', 'execute'], 'Protected operation')
				const { action, scope, execute } = config
				if (scope !== undefined)
					requireFields(scope, ['key', 'fromInput'], 'Protected operation scope')
				const resource = scope && { ...scope }
				ActionHandle.read(publisher, action)
				if (resource) this.#registry.assertKey(resource.key)
				return new ProtectedOperationConstructor(
					operationIssuer,
					publisher.generation.ctx,
					{ action, scope: resource, execute },
					(caller) => this.#accessHandle(publisher, caller),
				)
			},
			registerActions: (declaration) => this.#registerActions(owner, declaration),
			registerScope: (definition) => this.#registerScope(owner, definition),
			can: (handle, context) => {
				try {
					return this.#canHandle(owner, handle, context)
				} catch (error) {
					return Promise.reject(error)
				}
			},
			access: (context) => {
				try {
					return this.#accessHandle(owner, context)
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
				const provider: Provider = { owner, lifetime: owner.lifetime, runtime, cached }
				this.#reservation = provider
				return this.#decisions(provider)
			},
		}
		return Object.freeze(
			Object.defineProperty(slot, 'catalog', {
				enumerable: true,
				get: () => this.#state.catalog,
			}),
		) as PermissionEngine
	}

	#decisions(provider: Provider): PermissionEngine.Decisions {
		return Object.freeze<PermissionEngine.Decisions>({
			can: (address, context) => {
				try {
					return this.#canAddress(provider, address, context)
				} catch (error) {
					return Promise.reject(error)
				}
			},
			access: (context) => {
				try {
					return this.#accessAddress(provider, context)
				} catch (error) {
					return Promise.reject(error)
				}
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
				entry = ActionHandle.register(owner, Object.freeze({ definition, ordinal: -1, ...input }))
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
			this.#state.catalog.catalogRevision + 1,
			this.#registry.snapshot(scopes),
			this.#actions,
		)
		this.#registry.commit(scope)
		this.#scopes = scopes
		this.#state.catalog = catalog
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
		const newOrdinals: [string, string, number][] = []
		let nextActionOrdinal = this.#nextActionOrdinal
		if (actionOwners) {
			const stagedOrdinals = new Map<string, Map<string, number>>()
			const assignOrdinal = (definitionKey: string, name: string): number => {
				const existing =
					this.#actionOrdinals.get(definitionKey)?.get(name) ??
					stagedOrdinals.get(definitionKey)?.get(name)
				if (existing !== undefined) return existing
				const ordinal = nextActionOrdinal++
				if (ordinal > 0xffff_ffff) throw new Error('Permission catalog exhausted its ordinal space')
				let staged = stagedOrdinals.get(definitionKey)
				if (!staged) stagedOrdinals.set(definitionKey, (staged = new Map()))
				staged.set(name, ordinal)
				newOrdinals.push([definitionKey, name, ordinal])
				return ordinal
			}
			const next: ActionIndex = new Map()
			for (const owner of actionOwners) {
				const key = owner.definitionKey
				if (changedDefinitions.has(key)) indexActions(next, owner, this.#actions, assignOrdinal)
				else if (!next.has(key)) next.set(key, this.#actions.get(key)!)
			}
			if (!sameActions(this.#actions, next)) actions = next
		}
		const bindings: [ActionRegistration, PermissionEngine.Action][] = []
		for (const { owner } of started) {
			if (!owner) continue
			for (const [name, registration] of owner.actions) {
				bindings.push([registration, actions.get(owner.definitionKey)!.get(name)!])
			}
		}
		const reservation = this.#reservation
		const provider =
			reservation &&
			(reservation === this.#state.activeProvider || started.includes(reservation.owner.generation))
				? reservation
				: undefined
		const prepared: Prepared = {
			publication,
			started,
			actionOwners: actionOwners ?? this.#actionOwners,
			actions,
			newScopes,
			newOrdinals,
			nextActionOrdinal,
			bindings,
			provider,
			scopes: this.#scopes,
			catalog: this.#state.catalog,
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
				? this.#state.catalog
				: new PermissionCatalog(
						this.#state.catalog.catalogRevision + 1,
						prepared.scopes === this.#scopes
							? this.#state.catalog.scopes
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
		for (const [definitionKey, name, ordinal] of prepared.newOrdinals) {
			let known = this.#actionOrdinals.get(definitionKey)
			if (!known) this.#actionOrdinals.set(definitionKey, (known = new Map()))
			known.set(name, ordinal)
		}
		this.#nextActionOrdinal = prepared.nextActionOrdinal
		for (const [registration, action] of prepared.bindings) registration.action = action
		for (const generation of prepared.started) generation.phase = 'committed'
		this.#actionOwners = prepared.actionOwners
		this.#actions = prepared.actions
		this.#scopes = prepared.scopes
		this.#state.catalog = prepared.catalog
		this.#state.activeProvider = prepared.provider
		this.#prepared = undefined
		this.#settled = undefined
		return undefined
	}

	#assertCommitted(owner: Owner, scopeStatus: 'ready' | 'pending'): void {
		if (owner.generation.phase !== 'committed' || scopeStatus === 'pending') throw notReady()
	}

	#ownersLive(owner: Owner, provider: Provider): boolean {
		return (
			!owner.lifetime.closed && provider === this.#state.activeProvider && !provider.lifetime.closed
		)
	}

	#canHandle(
		candidate: Owner | undefined,
		handle: Perm.Handle,
		context: Perm.Context,
	): Promise<boolean> {
		const owner = this.#requireOwner(candidate)
		const registration = ActionHandle.read(owner, handle)
		const scopeStatus = this.#registry.contextStatus(context)
		throwIfSignalAborted(context.signal)
		if (owner.lifetime.closed) return DENIED
		this.#assertCommitted(owner, scopeStatus)
		if (this.inMemory)
			return this.inMemory(context.subjectKey, registration.action) ? ALLOWED : DENIED
		const provider = this.#state.activeProvider as Provider | undefined
		if (!provider || provider.lifetime.closed) throw notReady()
		const cachedCan = provider.cached?.can
		if (cachedCan) {
			for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#state.catalog
				const cached = cachedCan(registration.action, context)
				if (cached === undefined) {
					return this.#providerCanCold(owner, provider, context, registration, attempt)
				}
				const decision = readCachedDecision(cached)
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) {
					if (owner.lifetime.closed) return DENIED
					throw notReady()
				}
				if (catalog === this.#state.catalog) return decision ? ALLOWED : DENIED
			}
			throw policyBusy()
		}
		return this.#providerCanCold(owner, provider, context, registration, 0)
	}

	#canAddress(
		provider: Provider,
		address: PermissionEngine.Address,
		context: Perm.Context,
	): Promise<boolean> {
		const { owner } = provider
		const catalog = this.#state.catalog
		const action = PermissionCatalog.resolve(catalog, address)
		const scopeStatus = this.#registry.contextStatus(context)
		throwIfSignalAborted(context.signal)
		if (provider !== this.#state.activeProvider || owner.lifetime.closed) throw notReady()
		this.#assertCommitted(owner, scopeStatus)
		if (action === undefined) return DENIED
		const cachedCan = provider.cached?.can
		if (cachedCan) {
			const cached = cachedCan(action, context)
			if (cached !== undefined) {
				const decision = readCachedDecision(cached)
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) throw notReady()
				if (catalog === this.#state.catalog) return decision ? ALLOWED : DENIED
				return this.#providerCanAddressRetry(owner, provider, context, readAddress(address), 1)
			}
		}
		return this.#providerCanCold(owner, provider, context, readAddress(address), 0)
	}

	#providerCanAddressRetry(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		target: PermissionEngine.Address,
		startAttempt: number,
	): Promise<boolean> {
		const cachedCan = provider.cached!.can!
		for (let attempt = startAttempt; attempt < READ_ATTEMPTS; attempt++) {
			const catalog = this.#state.catalog
			const action = PermissionCatalog.resolve(catalog, target)
			if (action === undefined) return DENIED
			const cached = cachedCan(action, context)
			if (cached === undefined) {
				return this.#providerCanCold(owner, provider, context, target, attempt)
			}
			const decision = readCachedDecision(cached)
			throwIfSignalAborted(context.signal)
			if (!this.#ownersLive(owner, provider)) throw notReady()
			if (catalog === this.#state.catalog) return decision ? ALLOWED : DENIED
		}
		throw policyBusy()
	}

	async #providerCanCold(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		target: ActionRegistration | PermissionEngine.Address,
		startAttempt: number,
	): Promise<boolean> {
		const handleRead = 'handle' in target
		if (!this.#ownersLive(owner, provider)) {
			if (handleRead && owner.lifetime.closed) return false
			throw notReady()
		}
		const admission = admitOwnerInvocation(provider.owner.generation.ctx)
		try {
			const request = forwardContext(owner, admission.signal, context)
			for (let attempt = startAttempt; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#state.catalog
				const action = handleRead ? target.action : PermissionCatalog.resolve(catalog, target)
				if (action === undefined) return false
				throwIfSignalAborted(request.signal)
				const result = await provider.runtime.can(action, request)
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) {
					if (handleRead && owner.lifetime.closed) return false
					throw notReady()
				}
				if (catalog !== this.#state.catalog) continue
				return requireDecision(result)
			}
			throw policyBusy()
		} catch (error) {
			return normalizeColdReadError(error, owner, context, admission.signal, handleRead)
		} finally {
			releaseOwnerInvocation(admission)
		}
	}

	#accessHandle(candidate: Owner | undefined, context: Perm.Context): Promise<Perm.Access> {
		const owner = this.#requireOwner(candidate)
		const scopeStatus = this.#registry.contextStatus(context)
		throwIfSignalAborted(context.signal)
		if (owner.lifetime.closed) throw notReady()
		this.#assertCommitted(owner, scopeStatus)
		if (this.inMemory) {
			return Promise.resolve(
				PermissionAccess.forInMemory(
					this.#state,
					this.#state.catalog,
					owner.lifetime,
					owner,
					this.inMemory,
					context,
				),
			)
		}
		const provider = this.#state.activeProvider as Provider | undefined
		if (!provider || provider.lifetime.closed) throw notReady()
		return this.#providerAccess(owner, provider, context, owner)
	}

	#accessAddress(
		provider: Provider,
		context: Perm.Context,
	): Promise<Perm.Access<PermissionEngine.Address>> {
		const { owner } = provider
		const scopeStatus = this.#registry.contextStatus(context)
		throwIfSignalAborted(context.signal)
		if (provider !== this.#state.activeProvider || owner.lifetime.closed) throw notReady()
		this.#assertCommitted(owner, scopeStatus)
		return this.#providerAccess(owner, provider, context, undefined)
	}

	#providerAccess<A>(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		handleOwner: Owner | undefined,
	): Promise<Perm.Access<A>> {
		const cachedAccess = provider.cached?.access
		if (cachedAccess) {
			for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#state.catalog
				const cached = cachedAccess(context)
				if (cached === undefined) {
					return this.#providerAccessCold(owner, provider, context, handleOwner, attempt)
				}
				if (observeAsyncRead(cached)) {
					throw new TypeError('Cached permission reads must return synchronously')
				}
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) throw notReady()
				if (catalog !== this.#state.catalog) continue
				const access = this.#buildProviderAccess<A>(
					owner,
					provider,
					context,
					catalog,
					handleOwner,
					cached,
				)
				if (access) return Promise.resolve(access)
			}
			throw policyBusy()
		}
		return this.#providerAccessCold(owner, provider, context, handleOwner, 0)
	}

	async #providerAccessCold<A>(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		handleOwner: Owner | undefined,
		startAttempt: number,
	): Promise<Perm.Access<A>> {
		if (!this.#ownersLive(owner, provider)) throw notReady()
		const admission = admitOwnerInvocation(provider.owner.generation.ctx)
		try {
			const request = forwardContext(owner, admission.signal, context)
			for (let attempt = startAttempt; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#state.catalog
				throwIfSignalAborted(request.signal)
				const result = await provider.runtime.access(request)
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) throw notReady()
				if (catalog !== this.#state.catalog) continue
				const access = this.#buildProviderAccess<A>(
					owner,
					provider,
					context,
					catalog,
					handleOwner,
					result,
				)
				if (access) return access
			}
			throw policyBusy()
		} catch (error) {
			normalizeColdReadError(error, owner, context, admission.signal, false)
			throw error
		} finally {
			releaseOwnerInvocation(admission)
		}
	}

	#buildProviderAccess<A>(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		catalog: PermissionCatalog,
		handleOwner: Owner | undefined,
		result: unknown,
	): PermissionAccess<A> | undefined {
		if (
			!result ||
			typeof result !== 'object' ||
			typeof (result as PermissionEngine.View).can !== 'function'
		) {
			throw new TypeError('Permission engine returned an invalid access view')
		}
		const view = result as PermissionEngine.View
		const { policyRevision, expiresAt } = view
		if (
			!Number.isSafeInteger(policyRevision) ||
			policyRevision < 0 ||
			(expiresAt !== null && !Number.isFinite(expiresAt))
		) {
			observeAsyncRead(policyRevision)
			observeAsyncRead(expiresAt)
			throw new TypeError('Permission engine returned an invalid access view')
		}
		throwIfSignalAborted(context.signal)
		const fresh =
			catalog === this.#state.catalog &&
			this.#ownersLive(owner, provider) &&
			checkProviderViewFresh(view, expiresAt)
		throwIfSignalAborted(context.signal)
		if (!this.#ownersLive(owner, provider)) throw notReady()
		if (!fresh || catalog !== this.#state.catalog) return undefined
		return PermissionAccess.forProvider<A>(
			this.#state,
			catalog,
			owner.lifetime,
			handleOwner,
			provider,
			view,
			context,
			policyRevision,
			expiresAt,
		)
	}
}
