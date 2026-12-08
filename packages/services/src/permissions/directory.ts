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
	assertCheckTarget,
	checkProviderViewFresh,
	observeAsyncRead,
	PermissionAccess,
	requireDecision,
	resolveCrossPluginTarget,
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
import { isWellFormedText } from './codec'
import {
	isSignalAborted,
	replaceContextSignal,
	signalReason,
	throwIfSignalAborted,
} from './context'
import {
	assertPluginDeclaration,
	type ActionTableDef,
	type PluginPermissionDeclaration,
	type ScopeDef,
	type ScopeOptions,
	type ScopeTableDef,
	type ScopeTypes,
} from './definition'
import { ScopeRegistry, type ScopeRegistration } from './scope'
import {
	PermissionEngineError,
	type Perm,
	type PermissionEngine,
	type RegisteredPermissions,
} from './token'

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
	registered: boolean
	scopes: ScopeIndex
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
	readonly registeredOwners: ReadonlySet<Owner>
	readonly actions: ActionIndex
	readonly newScopes: ScopeIndex
	readonly newOrdinals: readonly (readonly [string, string, number])[]
	readonly nextActionOrdinal: number
	readonly bindings: readonly (readonly [ActionRegistration, PermissionEngine.Action])[]
	readonly provider?: Provider
	readonly scopes: ScopeIndex
	readonly catalog: PermissionCatalog
}

type CrossPluginTarget = { readonly kind: 'cross-plugin'; readonly target: object }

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

function scopeConflict(existing: ScopeRegistration, incoming: ScopeRegistration): TypeError {
	if (existing.type !== incoming.type) {
		return new TypeError(`Conflicting types for permission scope ${incoming.scopeId}`)
	}
	return new TypeError(`Conflicting declarations for permission scope ${incoming.scopeId}`)
}

function actionConflict(definition: string, action: string): TypeError {
	return new TypeError(`Conflicting declarations for permission ${definition} ${action}`)
}

function sameScope(left: ScopeRegistration, right: ScopeRegistration): boolean {
	return (
		left.key === right.key && left.label === right.label && left.description === right.description
	)
}

function validateDefaultTexts({ label, description }: ScopeOptions, target: string): void {
	for (const [field, text] of Object.entries({ label, description })) {
		if (typeof text !== 'function') continue
		try {
			const resolved = text()
			if (isWellFormedText(resolved)) continue
			observeAsyncRead(resolved)
			throw new TypeError('Expected a non-empty, well-formed string')
		} catch (cause) {
			throw new TypeError(`Invalid default ${field} for ${target}`, { cause })
		}
	}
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
			actions.set(name, Object.freeze({ ...action, ordinal: assignOrdinal(key, name) }))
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
	#registeredOwners: ReadonlySet<Owner> = new Set()
	#actions: ActionIndex = new Map()
	#scopes: ScopeIndex = new Map()
	readonly #state: DirectoryState
	#reservation?: Provider
	#settled?: {
		readonly operation: CoreGenerationSettlement['operation']
		readonly owners: Set<Owner>
	}
	#prepared?: Prepared

	constructor(
		private readonly inMemory: InMemoryDecision | undefined,
		rootScopes: readonly ScopeDef<any>[],
	) {
		for (const definition of rootScopes) {
			validateDefaultTexts(definition, `permission scope ${definition.scopeId}`)
			const scope = this.#registry.reserve(definition)
			this.#registry.commit(scope)
			this.#scopes.set(scope.scopeId, scope)
		}
		this.#state = {
			catalog: new PermissionCatalog(0, this.#registry.snapshot(this.#scopes), this.#actions),
			activeProvider: undefined,
		}
	}

	perm(ctx: Context): Perm {
		const owner = ctx.pluginInfo ? this.#owner(ctx as PluginContext) : undefined
		return Object.freeze<Perm>({
			register: (declaration) => this.#register(owner, declaration),
			can: (target, context) => {
				try {
					return this.#canTarget(owner, target, context)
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
			registered: false,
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

	#register<Scopes extends ScopeTypes, Actions extends string | number>(
		candidate: Owner | undefined,
		declaration: PluginPermissionDeclaration<Scopes, Actions>,
	): RegisteredPermissions<Scopes, Actions> {
		const owner = this.#requireOwner(candidate)
		this.#assertInitializing(owner)
		if (owner.registered) {
			throw new TypeError(
				`Plugin ${owner.definitionKey} may register permissions only once per generation`,
			)
		}

		const scopes: ScopeIndex = new Map()
		owner.registered = true
		try {
			const declaredOwner = assertPluginDeclaration(declaration).owner()
			if (declaredOwner.definitionKey !== owner.definitionKey) {
				throw new TypeError(
					`Plugin ${owner.definitionKey} cannot register permissions owned by ${declaredOwner.definitionKey}`,
				)
			}

			const scopeDefs = Object.values(declaration.scopes as ScopeTableDef)
			const actionDefs = Object.values(declaration.actions as ActionTableDef)
			for (const scope of scopeDefs) {
				validateDefaultTexts(scope, `permission scope ${scope.scopeId}`)
			}
			for (const action of actionDefs) {
				validateDefaultTexts(action, `permission ${owner.definitionKey} ${action.action}`)
			}
			this.#assertInitializing(owner)

			const keys: [string, ScopeRegistration['key']][] = []
			for (const definition of scopeDefs) {
				const scope = this.#registry.reserve(definition)
				scopes.set(scope.scopeId, scope)
				const existing = this.#scopes.get(scope.scopeId)
				if (existing && existing.key !== scope.key) throw scopeConflict(existing, scope)
				keys.push([definition.key, scope.key])
			}

			const definition = owner.generation.ctx.pluginInfo.definitionAddress
			const actions = new Map<string, ActionRegistration>()
			const handles: [string, Perm.Handle][] = []
			for (const input of actionDefs) {
				const { action, label, description, defaultEffect } = input
				const scopeIds =
					input.scopes && Object.freeze([...new Set(input.scopes.map((scope) => scope.scopeId))])
				const entry = ActionHandle.register(
					owner,
					Object.freeze({
						definition,
						ordinal: -1,
						action,
						description,
						defaultEffect,
						...(label !== undefined && { label }),
						...(scopeIds !== undefined && { scopes: scopeIds }),
					}),
				)
				actions.set(action, entry)
				handles.push([action, entry.handle])
			}
			this.#assertInitializing(owner)
			const registered = Object.freeze({
				scopes: Object.freeze(Object.fromEntries(keys)),
				actions: Object.freeze(Object.fromEntries(handles)),
			})
			owner.scopes = scopes
			owner.actions = actions
			return registered as RegisteredPermissions<Scopes, Actions>
		} catch (error) {
			for (const scope of scopes.values()) this.#registry.release(scope)
			owner.registered = false
			throw error
		}
	}

	#settle(settlement: CoreGenerationSettlement): readonly CoreGenerationRejection[] {
		const stopped = new Set(settlement.stopped)
		const candidates: Owner[] = []
		const definitions = new Set<string>()
		for (const ctx of settlement.started) {
			const owner = this.#generations.get(ctx)?.owner
			if (!owner || (owner.actions.size === 0 && owner.scopes.size === 0)) continue
			candidates.push(owner)
			definitions.add(owner.definitionKey)
		}
		const scopes: ScopeIndex = new Map()
		const actions: ActionIndex = new Map()
		const indexOwner = (owner: Owner) => {
			if (!definitions.has(owner.definitionKey)) return
			indexActions(actions, owner)
			for (const [scopeId, scope] of owner.scopes) scopes.set(scopeId, scope)
		}
		if (definitions.size > 0) {
			for (const owner of this.#registeredOwners) {
				if (!owner.lifetime.closed && !stopped.has(owner.generation.ctx)) indexOwner(owner)
			}
		}
		const accepted = new Set<Owner>()
		const prior: Iterable<Owner> =
			this.#settled?.operation === settlement.operation ? this.#settled.owners : []
		for (const owner of prior) {
			if (owner.lifetime.closed || stopped.has(owner.generation.ctx)) continue
			accepted.add(owner)
			indexOwner(owner)
		}
		const rejected: CoreGenerationRejection[] = []
		for (const owner of candidates) {
			try {
				for (const [scopeId, scope] of owner.scopes) {
					const installed = this.#scopes.get(scopeId)
					if (installed && installed.key !== scope.key) throw scopeConflict(installed, scope)
					const active = scopes.get(scopeId)
					if (active && !sameScope(active, scope)) throw scopeConflict(active, scope)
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
			indexOwner(owner)
		}
		this.#settled = { operation: settlement.operation, owners: accepted }
		return rejected
	}

	#prepare(publication: CoreCommitPublication): void {
		const started = publication.started.map((ctx) => this.#generation(ctx))
		let registeredOwners: Set<Owner> | undefined
		const changedDefinitions = new Set<string>()
		const newScopes: ScopeIndex = new Map()
		let scopes = this.#scopes
		for (const ctx of publication.stopped) {
			const owner = this.#generations.get(ctx)?.owner
			if (owner && this.#registeredOwners.has(owner)) {
				registeredOwners ??= new Set(this.#registeredOwners)
				registeredOwners.delete(owner)
				if (owner.actions.size > 0) changedDefinitions.add(owner.definitionKey)
			}
		}
		for (const { owner } of started) {
			if (!owner || (owner.actions.size === 0 && owner.scopes.size === 0)) continue
			registeredOwners ??= new Set(this.#registeredOwners)
			registeredOwners.add(owner)
			if (owner.actions.size > 0) changedDefinitions.add(owner.definitionKey)
			for (const [scopeId, scope] of owner.scopes) {
				const previous = scopes.get(scopeId)
				if (previous && sameScope(previous, scope)) continue
				if (scopes === this.#scopes) scopes = new Map(scopes)
				scopes.set(scopeId, scope)
				if (!previous) newScopes.set(scopeId, scope)
			}
		}
		let actions = this.#actions
		const newOrdinals: [string, string, number][] = []
		let nextActionOrdinal = this.#nextActionOrdinal
		if (registeredOwners && changedDefinitions.size > 0) {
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
			for (const owner of registeredOwners) {
				if (owner.actions.size === 0) continue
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
		const catalog =
			actions === this.#actions && scopes === this.#scopes
				? this.#state.catalog
				: new PermissionCatalog(
						this.#state.catalog.catalogRevision + 1,
						scopes === this.#scopes ? this.#state.catalog.scopes : this.#registry.snapshot(scopes),
						actions,
					)
		this.#prepared = {
			publication,
			started,
			registeredOwners: registeredOwners ?? this.#registeredOwners,
			actions,
			newScopes,
			newOrdinals,
			nextActionOrdinal,
			bindings,
			provider,
			scopes,
			catalog,
		}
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
		this.#registeredOwners = prepared.registeredOwners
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

	#canTarget(
		candidate: Owner | undefined,
		target: Perm.CheckTarget,
		context: Perm.Context,
	): Promise<boolean> {
		const owner = this.#requireOwner(candidate)
		const own = ActionHandle.readOwn(owner, target)
		if (own !== undefined) {
			return this.#canOwnHandle(owner, own, context)
		}
		if (typeof target !== 'object' || target === null) {
			throw new TypeError('Expected a permission handle or action declaration')
		}
		const initialCatalog = this.#state.catalog
		const cachedTarget = PermissionCatalog.lookupTarget(initialCatalog, target)
		if (cachedTarget === undefined) {
			assertCheckTarget(target)
		}
		const scopeStatus = this.#registry.contextStatus(context)
		throwIfSignalAborted(context.signal)
		if (owner.lifetime.closed) return DENIED
		this.#assertCommitted(owner, scopeStatus)
		const catalog = this.#state.catalog
		const action =
			cachedTarget !== undefined && catalog === initialCatalog
				? (cachedTarget ?? undefined)
				: resolveCrossPluginTarget(catalog, target)
		if (this.inMemory) {
			if (action === undefined) return DENIED
			return this.inMemory(context.subjectKey, action) ? ALLOWED : DENIED
		}
		const provider = this.#state.activeProvider as Provider | undefined
		if (!provider || provider.lifetime.closed) throw notReady()
		const cachedCan = provider.cached?.can
		if (cachedCan) {
			if (action === undefined) return DENIED
			const cached = cachedCan(action, context)
			if (cached !== undefined) {
				const decision = readCachedDecision(cached)
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) {
					if (owner.lifetime.closed) return DENIED
					throw notReady()
				}
				if (catalog === this.#state.catalog) return decision ? ALLOWED : DENIED
				return this.#providerCanCrossRetry(owner, provider, context, target, 1)
			}
			return this.#providerCanCold(owner, provider, context, { kind: 'cross-plugin', target }, 0)
		}
		if (action === undefined) return DENIED
		return this.#providerCanCold(owner, provider, context, { kind: 'cross-plugin', target }, 0)
	}

	#providerCanCrossRetry(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		target: object,
		startAttempt: number,
	): Promise<boolean> {
		const cachedCan = provider.cached!.can!
		for (let attempt = startAttempt; attempt < READ_ATTEMPTS; attempt++) {
			const catalog = this.#state.catalog
			const action = resolveCrossPluginTarget(catalog, target)
			if (action === undefined) return DENIED
			const cached = cachedCan(action, context)
			if (cached === undefined) {
				return this.#providerCanCold(
					owner,
					provider,
					context,
					{ kind: 'cross-plugin', target },
					attempt,
				)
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

	#canOwnHandle(
		owner: Owner,
		registration: ActionRegistration,
		context: Perm.Context,
	): Promise<boolean> {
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
		target: ActionRegistration | CrossPluginTarget | PermissionEngine.Address,
		startAttempt: number,
	): Promise<boolean> {
		const isOwn = 'handle' in target
		const isCrossPlugin = 'kind' in target
		const handleRead = isOwn || isCrossPlugin
		if (!this.#ownersLive(owner, provider)) {
			if (handleRead && owner.lifetime.closed) return false
			throw notReady()
		}
		const admission = admitOwnerInvocation(provider.owner.generation.ctx)
		try {
			const request = forwardContext(owner, admission.signal, context)
			for (let attempt = startAttempt; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#state.catalog
				const action = isOwn
					? target.action
					: isCrossPlugin
						? resolveCrossPluginTarget(catalog, target.target)
						: PermissionCatalog.resolve(catalog, target)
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

	#accessHandle(
		candidate: Owner | undefined,
		context: Perm.Context,
	): Promise<Perm.Access<Perm.CheckTarget>> {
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
