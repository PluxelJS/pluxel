import type { PluginDefinitionAddress } from '@pluxel/core'
import type { ScopeValue, ScopeValueFor } from './codec'
import type {
	ActionDef,
	ActionDescription,
	ActionEffect,
	ActionTableDef,
	ActionTableShape,
	PluginPermissionDeclaration,
	ScopeDef,
	ScopeTableDef,
	ScopeTableInput,
} from './definition'
import type { OperationBody, OperationConfig, ProtectedOperation } from './operation'
import type { ScopeCatalog } from './scope'

export declare const contextBrand: unique symbol
export declare const handleBrand: unique symbol
declare const keyBrand: unique symbol
declare const selectorBrand: unique symbol

/** Declared actions and their decisions, owned by one Plugin generation. */
export abstract class Perm {
	static readonly access = 'all' as const

	/** Declare an owner-bound business operation. Its action is checked on each invocation. */
	abstract protect<F extends OperationBody>(config: OperationConfig<F>): ProtectedOperation<F>

	/** Register actions during construction or init. Handles belong to this generation. */
	abstract registerActions<const T extends ActionTableShape>(
		declaration: ActionTableDef<T>,
	): { readonly [K in keyof T]: Perm.Handle<T[K]['action']> }

	/** Register a dimension during initialization, or directly from the Host root. */
	abstract registerScope<T extends ScopeValue, K extends string = string>(
		definition: ScopeDef<T, K>,
	): Perm.ScopeKey<T, K>

	/** Register a table of Plugin-owned dimensions during construction or init. */
	abstract registerScopes<const T extends ScopeTableInput>(
		table: ScopeTableDef<T>,
	): { readonly [K in keyof T]: Perm.ScopeKey<ScopeValueFor<T[K]['type']>, T[K]['key']> }

	/** Register all scopes and actions from a Plugin permission declaration in one call. */
	abstract register<const S extends ScopeTableInput, const A extends ActionTableShape>(
		declaration: PluginPermissionDeclaration<S, A>,
	): {
		readonly scopes: {
			readonly [K in keyof S]: Perm.ScopeKey<ScopeValueFor<S[K]['type']>, S[K]['key']>
		}
		readonly actions: { readonly [K in keyof A]: Perm.Handle<A[K]['action']> }
	}

	/** Resolve true on permission and false on policy denial, withdrawal, or offline target. */
	abstract can(target: Perm.CheckTarget, context: Perm.Context): Promise<boolean>

	/** Read one policy version for synchronous checks on the same event. */
	abstract access(context: Perm.Context): Promise<Perm.Access<Perm.CheckTarget>>
}

export declare namespace Perm {
	export interface Context {
		readonly [contextBrand]: true
		readonly subjectKey: string
		readonly signal: AbortSignal | undefined
		with<Value extends ScopeValue>(key: ScopeRef<Value>, value: NoInfer<Value>): Context
		with(...entries: readonly ScopeEntry[]): Context
		get<Value extends ScopeValue>(key: ScopeRef<Value>): Value | undefined
		toScopes(): readonly ScopeResource[]
		withSignal(signal: AbortSignal): Context
	}

	export interface ScopeKey<Value extends ScopeValue, Key extends string = string> {
		readonly key: Key
		readonly definition: PluginDefinitionAddress | undefined
		readonly scopeId: string
		readonly [keyBrand]: (value: Value) => Value
		eq(value: Value): ScopeSelector
		oneOf(values: readonly Value[]): ScopeSelector
		of(value: Value): ScopeEntry
	}

	export type ScopeRef<Value extends ScopeValue = ScopeValue> = ScopeKey<Value> | ScopeDef<Value>

	export type ScopeEntry =
		| readonly [ScopeRef<string>, string]
		| readonly [ScopeRef<number>, number]
		| readonly [ScopeRef<bigint>, bigint]

	export type ScopeSelector = { readonly [selectorBrand]: true }

	export interface ScopeResource {
		readonly definition?: PluginDefinitionAddress
		readonly key: string
		readonly value: string
	}

	export interface Handle<A extends string = string> {
		readonly [handleBrand]: true
		readonly definition: PluginDefinitionAddress
		readonly action: A
		readonly defaultEffect: ActionEffect
	}

	export type CheckTarget = Handle | ActionDef

	export interface Access<in A = CheckTarget> {
		readonly subjectKey: string
		readonly policyRevision: number
		readonly catalogRevision: number
		/** Milliseconds since Unix epoch, or null if time alone cannot change the view. */
		readonly expiresAt: number | null
		readonly isFresh: boolean
		can(action: A): boolean
		canAll(actions: readonly A[]): boolean
		canAny(actions: readonly A[]): boolean
		checkMany(actions: readonly A[]): readonly boolean[]
		filterAllowed<T>(items: readonly T[], permissionOf: (item: T) => A): T[]
	}
}

/** The provider installation slot for the default permission service mode. */
export abstract class PermissionEngine {
	static readonly access = 'owner' as const

	/** Read the currently committed catalog snapshot. */
	abstract get catalog(): PermissionEngine.Catalog

	/** Reserve the slot during init. Address checks are available while this installation is active. */
	abstract provide(runtime: PermissionEngine.Runtime): PermissionEngine.Decisions
}

export declare namespace PermissionEngine {
	export interface Action {
		readonly definition: PluginDefinitionAddress
		/** Dense Host-root action ordinal, stable across restarts of the same definition and action. */
		readonly ordinal: number
		readonly action: string
		readonly description: ActionDescription
		readonly defaultEffect: ActionEffect
		/** Canonical scopeIds (formatScopeId) declared for this action. */
		readonly scopes?: readonly string[]
	}

	export type Address = Pick<Action, 'definition' | 'action'>

	export interface Decisions {
		can(address: Address, context: Perm.Context): Promise<boolean>
		access(context: Perm.Context): Promise<Perm.Access<Address>>
	}

	export type Scopes = ScopeCatalog
	export type ScopeSelectorDto = readonly {
		readonly definition?: PluginDefinitionAddress
		readonly key: string
		readonly values: readonly string[]
	}[]

	export interface Catalog {
		readonly catalogRevision: number
		readonly scopes: Scopes
		/** Definition keys use Core's formatPluginDefinitionReference. */
		action(definitionKey: string, action: string): Action | undefined
		actions(definitionKey?: string): Iterable<Action>
	}

	export interface Runtime {
		/**
		 * Optional synchronous reads from resident policy. Return undefined to request the
		 * regular read. The context belongs to the caller and must not be retained for I/O.
		 */
		readonly cached?: {
			can?(action: Action, context: Perm.Context): boolean | undefined
			access?(context: Perm.Context): View | undefined
		}
		can(action: Action, context: Perm.Context): Promise<boolean>
		access(context: Perm.Context): Promise<View>
	}

	export interface View {
		/** Non-negative safe integer identifying this policy revision. */
		readonly policyRevision: number
		/** A finite Unix timestamp in milliseconds, or null for no time-based expiry. */
		readonly expiresAt: number | null
		/** Pure synchronous freshness check for this policy snapshot. The Host also checks its catalog and expiresAt. */
		readonly isFresh: boolean
		/** Pure synchronous decision lookup against this policy snapshot. */
		can(action: Action): boolean
	}
}

/** Stable failure classification for service and provider reads. */
export class PermissionEngineError extends Error {
	constructor(
		readonly code: 'STALE_VIEW' | 'OVERLOADED' | 'POLICY_BUSY' | 'NOT_READY',
		message: string,
	) {
		super(message)
		this.name = 'PermissionEngineError'
	}
}
