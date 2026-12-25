import { formatPluginDefinitionReference, type Context, type PluginContext } from '@pluxel/core'
import {
	admitOwnerInvocation,
	coreContextScope,
	isPluginInitializing,
	ownerInvocationLifetime,
	releaseOwnerInvocation,
	type CoreCommitPublication,
	type CoreGenerationRejection,
	type CoreGenerationSettlement,
	type CorePluginLifecycleHooks,
	type OwnerInvocationLifetime,
} from '@pluxel/core/internal'
import {
	checkProviderViewFresh,
	observeAsyncRead,
	PermissionAccess,
	requireDecision,
	resolveActionDefinition,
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
	assertPermissionContext,
	isSignalAborted,
	replaceContextSignal,
	signalReason,
	throwIfSignalAborted,
} from './context'
import { actionOwners, declarationOwners, scopeIdentity } from './definition'
import { PermissionEngineError } from './errors'
import { CommittedScopeCatalog, type CommittedScope, type ScopeRegistration } from './scope'
import type { Perm, PermissionEngine } from './token'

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
	scopes: ScopeIndex
	actions: Map<string, PermissionEngine.Action>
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
type CommittedScopeIndex = Map<string, CommittedScope>
type Prepared = {
	readonly publication: CoreCommitPublication
	readonly started: readonly Generation[]
	readonly registeredOwners: ReadonlySet<Owner>
	readonly actions: ActionIndex
	readonly newOrdinals: readonly (readonly [string, string, number])[]
	readonly nextActionOrdinal: number
	readonly provider?: Provider
	readonly scopes: CommittedScopeIndex
	readonly catalog: PermissionCatalog
}

type ActionDefinitionTarget = { readonly kind: 'definition'; readonly target: Perm.Action }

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
	return new PermissionEngineError({
		reason: 'not_ready',
		message: 'Permission policy is unavailable',
	})
}

function policyBusy(): PermissionEngineError {
	return new PermissionEngineError({
		reason: 'policy_busy',
		message: 'Permission policy or catalog changed during the read',
	})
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
	businessRead: boolean,
): false {
	if (
		context.signal &&
		isSignalAborted(context.signal) &&
		Object.is(error, signalReason(context.signal))
	)
		throw error
	if (owner.lifetime.closed && Object.is(error, signalReason(owner.lifetime.signal))) {
		if (businessRead) return false
		throw notReady()
	}
	if (isSignalAborted(admissionSignal) && Object.is(error, signalReason(admissionSignal)))
		throw notReady()
	throw error
}

function scopeRegistration(definition: Perm.Scope<any>): ScopeRegistration {
	const { label, description } = definition
	return { scope: scopeIdentity(definition), label, description }
}

function scopeConflict(existing: ScopeRegistration, incoming: ScopeRegistration): TypeError {
	if (existing.scope.codec.name !== incoming.scope.codec.name) {
		return new TypeError(`Conflicting types for permission scope ${incoming.scope.scopeId}`)
	}
	return new TypeError(`Conflicting declarations for permission scope ${incoming.scope.scopeId}`)
}

function actionConflict(definition: string, action: string): TypeError {
	return new TypeError(`Conflicting declarations for permission ${definition} ${action}`)
}

function sameScope(left: ScopeRegistration, right: ScopeRegistration): boolean {
	return (
		left.scope.codec.name === right.scope.codec.name &&
		left.label === right.label &&
		left.description === right.description
	)
}

function validateDefaultTexts({ label, description }: Perm.ScopeOptions, target: string): void {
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
	for (const [name, action] of owner.actions) {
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
	readonly #actionOrdinals = new Map<string, Map<string, number>>()
	#nextActionOrdinal = 0
	#registeredOwners: ReadonlySet<Owner> = new Set()
	#actions: ActionIndex = new Map()
	#scopes: CommittedScopeIndex = new Map()
	readonly #state: DirectoryState
	#reservation?: Provider
	#settled?: {
		readonly operation: CoreGenerationSettlement['operation']
		readonly owners: Set<Owner>
	}
	#prepared?: Prepared
	private readonly inMemory: InMemoryDecision | undefined

	constructor(inMemory: InMemoryDecision | undefined, rootScopes: readonly Perm.Scope<any>[]) {
		this.inMemory = inMemory
		for (const definition of rootScopes) {
			validateDefaultTexts(definition, `permission scope ${definition.scopeId}`)
			this.#scopes.set(definition.scopeId, {
				...scopeRegistration(definition),
				ordinal: this.#scopes.size,
			})
		}
		this.#state = {
			catalog: new PermissionCatalog(0, new CommittedScopeCatalog(this.#scopes), this.#actions),
			activeProvider: undefined,
		}
	}

	perm(ctx: Context): Perm {
		const scope = coreContextScope(ctx)
		if (!scope.pluginInfo) throw new TypeError('Permission actions require a Plugin generation')
		const owner = this.#owner(scope as PluginContext)
		return Object.freeze<Perm>({
			register: (declaration) => this.#register(ctx, owner, declaration),
			can: (target, context) => {
				try {
					return this.#canTarget(owner, target, context)
				} catch (error) {
					return Promise.reject(error)
				}
			},
			access: (context) => {
				try {
					return this.#accessAction(owner, context)
				} catch (error) {
					return Promise.reject(error)
				}
			},
		})
	}

	engine(ctx: Context): PermissionEngine {
		const scope = coreContextScope(ctx)
		if (!scope.pluginInfo) throw new TypeError('Permission engines require a Plugin generation')
		const owner = this.#owner(scope as PluginContext)
		const slot = {
			provide: (runtime: PermissionEngine.Runtime) => {
				this.#assertInitializing(ctx, owner)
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
				owner.scopes.clear()
				owner.forwarding = undefined
				if (this.#reservation?.owner === owner) this.#reservation = undefined
			},
			{ once: true },
		)
		generation.owner = owner
		return owner
	}

	#assertInitializing(caller: Context, owner: Owner): void {
		if (
			owner.lifetime.closed ||
			owner.generation.phase !== 'initializing' ||
			!isPluginInitializing(caller)
		) {
			throw new TypeError('Permission registrations require an active Plugin or Part init() window')
		}
	}

	#requireOwner(owner: Owner | undefined): Owner {
		if (!owner) throw new TypeError('Permission actions require a Plugin generation')
		return owner
	}

	#register<Scopes extends Perm.ScopeTypes, Actions extends string | number>(
		caller: Context,
		owner: Owner,
		declaration: Perm.PluginDeclaration<Scopes, Actions>,
	): void {
		this.#assertInitializing(caller, owner)

		const declaredOwner = declarationOwners.get(declaration)
		if (declaredOwner === undefined) {
			throw new TypeError('Expected a permission declaration from definePluginPermissions')
		}
		if (declaredOwner !== owner.definitionKey) {
			throw new TypeError(
				`Plugin ${owner.definitionKey} cannot register permissions owned by ${declaredOwner}`,
			)
		}

		const scopeDefs = Object.values(declaration.scopes as Perm.ScopeTableDef)
		const actionDefs = Object.values(declaration.actions as Perm.ActionTableDef)
		for (const scope of scopeDefs) {
			validateDefaultTexts(scope, `permission scope ${scope.scopeId}`)
		}
		for (const action of actionDefs) {
			validateDefaultTexts(action, `permission ${owner.definitionKey} ${action.action}`)
		}
		this.#assertInitializing(caller, owner)

		const addedScopes: ScopeIndex = new Map()
		for (const definition of scopeDefs) {
			const scope = scopeRegistration(definition)
			const { scopeId } = scope.scope
			if (owner.scopes.has(scopeId) || addedScopes.has(scopeId)) {
				throw new TypeError(`Duplicate permission scope ${scopeId} in ${owner.definitionKey}`)
			}
			const existing = this.#scopes.get(scopeId)
			if (existing && existing.scope.codec.name !== scope.scope.codec.name) {
				throw scopeConflict(existing, scope)
			}
			addedScopes.set(scopeId, scope)
		}

		const definition = owner.generation.ctx.pluginInfo.definitionAddress
		const addedActions = new Map<string, PermissionEngine.Action>()
		for (const input of actionDefs) {
			const { action, label, description, defaultEffect } = input
			if (owner.actions.has(action) || addedActions.has(action)) {
				throw new TypeError(
					`Duplicate permission action ${owner.definitionKey} ${action} in same generation`,
				)
			}
			const scopeIds =
				input.scopes && Object.freeze([...new Set(input.scopes.map((scope) => scope.scopeId))])
			addedActions.set(
				action,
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
		}
		this.#assertInitializing(caller, owner)
		for (const [scopeId, scope] of addedScopes) owner.scopes.set(scopeId, scope)
		for (const [name, action] of addedActions) owner.actions.set(name, action)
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
					if (installed && installed.scope.codec.name !== scope.scope.codec.name) {
						throw scopeConflict(installed, scope)
					}
					const active = scopes.get(scopeId)
					if (active && !sameScope(active, scope)) throw scopeConflict(active, scope)
				}
				const definition = actions.get(owner.definitionKey)
				for (const [name, action] of owner.actions) {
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
				scopes.set(scopeId, { ...scope, ordinal: previous?.ordinal ?? scopes.size })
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
						scopes === this.#scopes
							? this.#state.catalog.scopes
							: new CommittedScopeCatalog(scopes),
						actions,
					)
		this.#prepared = {
			publication,
			started,
			registeredOwners: registeredOwners ?? this.#registeredOwners,
			actions,
			newOrdinals,
			nextActionOrdinal,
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
		for (const [definitionKey, name, ordinal] of prepared.newOrdinals) {
			let known = this.#actionOrdinals.get(definitionKey)
			if (!known) this.#actionOrdinals.set(definitionKey, (known = new Map()))
			known.set(name, ordinal)
		}
		this.#nextActionOrdinal = prepared.nextActionOrdinal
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

	#assertCommitted(owner: Owner): void {
		if (owner.generation.phase !== 'committed') throw notReady()
	}

	#ownersLive(owner: Owner, provider: Provider): boolean {
		return (
			!owner.lifetime.closed && provider === this.#state.activeProvider && !provider.lifetime.closed
		)
	}

	#canTarget(
		candidate: Owner | undefined,
		target: Perm.Action,
		context: Perm.Context,
	): Promise<boolean> {
		const owner = this.#requireOwner(candidate)
		if (typeof target !== 'object' || target === null) {
			throw new TypeError('Expected a permission action declaration')
		}
		const initialCatalog = this.#state.catalog
		const cachedTarget = PermissionCatalog.lookupTarget(initialCatalog, target)
		if (cachedTarget === undefined && !actionOwners.has(target)) {
			throw new TypeError('Expected a permission action declaration')
		}
		assertPermissionContext(context)
		throwIfSignalAborted(context.signal)
		if (owner.lifetime.closed) return DENIED
		this.#assertCommitted(owner)
		const catalog = this.#state.catalog
		const action =
			cachedTarget !== undefined && catalog === initialCatalog
				? (cachedTarget ?? undefined)
				: resolveActionDefinition(catalog, target)
		if (action === undefined) return DENIED
		if (this.inMemory) {
			catalog.scopes.contextValues(context)
			return this.inMemory(context.subjectKey, action) ? ALLOWED : DENIED
		}
		const provider = this.#state.activeProvider as Provider | undefined
		if (!provider || provider.lifetime.closed) throw notReady()
		const cachedCan = provider.cached?.can
		if (cachedCan) {
			catalog.scopes.contextValues(context)
			const cached = cachedCan(action, context)
			if (cached !== undefined) {
				const decision = readCachedDecision(cached)
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) {
					if (owner.lifetime.closed) return DENIED
					throw notReady()
				}
				if (catalog === this.#state.catalog) return decision ? ALLOWED : DENIED
				return this.#providerCanDefinitionRetry(owner, provider, context, target, 1)
			}
			return this.#providerCanCold(owner, provider, context, { kind: 'definition', target }, 0)
		}
		return this.#providerCanCold(owner, provider, context, { kind: 'definition', target }, 0)
	}

	#providerCanDefinitionRetry(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		target: Perm.Action,
		startAttempt: number,
	): Promise<boolean> {
		const cachedCan = provider.cached!.can!
		for (let attempt = startAttempt; attempt < READ_ATTEMPTS; attempt++) {
			const catalog = this.#state.catalog
			const action = resolveActionDefinition(catalog, target)
			if (action === undefined) return DENIED
			catalog.scopes.contextValues(context)
			const cached = cachedCan(action, context)
			if (cached === undefined) {
				return this.#providerCanCold(
					owner,
					provider,
					context,
					{ kind: 'definition', target },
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

	#canAddress(
		provider: Provider,
		address: PermissionEngine.Address,
		context: Perm.Context,
	): Promise<boolean> {
		const { owner } = provider
		const catalog = this.#state.catalog
		const action = PermissionCatalog.resolve(catalog, address)
		assertPermissionContext(context)
		throwIfSignalAborted(context.signal)
		if (provider !== this.#state.activeProvider || owner.lifetime.closed) throw notReady()
		this.#assertCommitted(owner)
		if (action === undefined) return DENIED
		const cachedCan = provider.cached?.can
		if (cachedCan) {
			catalog.scopes.contextValues(context)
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
			catalog.scopes.contextValues(context)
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
		target: ActionDefinitionTarget | PermissionEngine.Address,
		startAttempt: number,
	): Promise<boolean> {
		const businessRead = 'kind' in target
		if (!this.#ownersLive(owner, provider)) {
			if (businessRead && owner.lifetime.closed) return false
			throw notReady()
		}
		const admission = admitOwnerInvocation(provider.owner.generation.ctx)
		try {
			const request = forwardContext(owner, admission.signal, context)
			for (let attempt = startAttempt; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#state.catalog
				const action = businessRead
					? resolveActionDefinition(catalog, target.target)
					: PermissionCatalog.resolve(catalog, target)
				if (action === undefined) return false
				throwIfSignalAborted(request.signal)
				catalog.scopes.contextValues(context)
				const result = await provider.runtime.can(action, request)
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) {
					if (businessRead && owner.lifetime.closed) return false
					throw notReady()
				}
				if (catalog !== this.#state.catalog) continue
				return requireDecision(result)
			}
			throw policyBusy()
		} catch (error) {
			return normalizeColdReadError(error, owner, context, admission.signal, businessRead)
		} finally {
			releaseOwnerInvocation(admission)
		}
	}

	#accessAction(
		candidate: Owner | undefined,
		context: Perm.Context,
	): Promise<Perm.Access<Perm.Action>> {
		const owner = this.#requireOwner(candidate)
		assertPermissionContext(context)
		throwIfSignalAborted(context.signal)
		if (owner.lifetime.closed) throw notReady()
		this.#assertCommitted(owner)
		if (this.inMemory) {
			const catalog = this.#state.catalog
			catalog.scopes.contextValues(context)
			return Promise.resolve(
				PermissionAccess.forInMemory(this.#state, catalog, owner.lifetime, this.inMemory, context),
			)
		}
		const provider = this.#state.activeProvider as Provider | undefined
		if (!provider || provider.lifetime.closed) throw notReady()
		return this.#providerAccess(owner, provider, context, true)
	}

	#accessAddress(
		provider: Provider,
		context: Perm.Context,
	): Promise<Perm.Access<PermissionEngine.Address>> {
		const { owner } = provider
		assertPermissionContext(context)
		throwIfSignalAborted(context.signal)
		if (provider !== this.#state.activeProvider || owner.lifetime.closed) throw notReady()
		this.#assertCommitted(owner)
		return this.#providerAccess(owner, provider, context, false)
	}

	#providerAccess<A>(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		businessTargets: boolean,
	): Promise<Perm.Access<A>> {
		const cachedAccess = provider.cached?.access
		if (cachedAccess) {
			for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#state.catalog
				catalog.scopes.contextValues(context)
				const cached = cachedAccess(context)
				if (cached === undefined) {
					return this.#providerAccessCold(owner, provider, context, businessTargets, attempt)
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
					businessTargets,
					cached,
				)
				if (access) return Promise.resolve(access)
			}
			throw policyBusy()
		}
		return this.#providerAccessCold(owner, provider, context, businessTargets, 0)
	}

	async #providerAccessCold<A>(
		owner: Owner,
		provider: Provider,
		context: Perm.Context,
		businessTargets: boolean,
		startAttempt: number,
	): Promise<Perm.Access<A>> {
		if (!this.#ownersLive(owner, provider)) throw notReady()
		const admission = admitOwnerInvocation(provider.owner.generation.ctx)
		try {
			const request = forwardContext(owner, admission.signal, context)
			for (let attempt = startAttempt; attempt < READ_ATTEMPTS; attempt++) {
				const catalog = this.#state.catalog
				throwIfSignalAborted(request.signal)
				catalog.scopes.contextValues(context)
				const result = await provider.runtime.access(request)
				throwIfSignalAborted(context.signal)
				if (!this.#ownersLive(owner, provider)) throw notReady()
				if (catalog !== this.#state.catalog) continue
				const access = this.#buildProviderAccess<A>(
					owner,
					provider,
					context,
					catalog,
					businessTargets,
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
		businessTargets: boolean,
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
			businessTargets,
			provider,
			view,
			context,
			policyRevision,
			expiresAt,
		)
	}
}
