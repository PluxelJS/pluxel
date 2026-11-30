import type { PluginDefinitionAddress } from '@pluxel/core'
import type { ScopeValue } from './codec'
import type {
	ActionDeclaration,
	ActionDefinition,
	ActionTable,
	ScopeDefinition,
} from './definition'
import type { ScopeCatalog } from './scope'

export declare const contextBrand: unique symbol
declare const handleBrand: unique symbol
declare const keyBrand: unique symbol
declare const selectorBrand: unique symbol

/** Declared actions and their decisions, owned by one Plugin generation. */
export abstract class Perm {
	static readonly access = 'all' as const

	/** Register actions during construction or init. Handles belong to this generation. */
	abstract registerActions<const T extends ActionTable>(
		declaration: ActionDeclaration<T>,
	): { readonly [K in keyof T]: Perm.Handle<T[K]['action']> }

	/** Register a dimension during initialization, or directly from the Host root. */
	abstract registerScope<T extends ScopeValue>(definition: ScopeDefinition<T>): Perm.ScopeKey<T>

	/** Resolve true on permission and false on policy denial or withdrawal of this handle. */
	abstract can(handle: Perm.Handle, context: Perm.Context): Promise<boolean>

	/** Read one policy version for synchronous checks on the same event. */
	abstract access(context: Perm.Context): Promise<Perm.Access>
}

export declare namespace Perm {
	export interface Context {
		readonly [contextBrand]: true
		readonly subjectKey: string
		readonly signal: AbortSignal | undefined
		with<Value extends ScopeValue>(key: ScopeKey<Value>, value: NoInfer<Value>): Context
		with(...entries: readonly ScopeEntry[]): Context
		get<Value extends ScopeValue>(key: ScopeKey<Value>): Value | undefined
		toScopes(): readonly ScopeResource[]
		withSignal(signal: AbortSignal): Context
	}

	export interface ScopeKey<Value extends ScopeValue> {
		readonly key: string
		readonly [keyBrand]: (value: Value) => Value
		eq(value: Value): ScopeSelector
		oneOf(values: readonly Value[]): ScopeSelector
	}

	export type ScopeEntry =
		| readonly [ScopeKey<string>, string]
		| readonly [ScopeKey<number>, number]
		| readonly [ScopeKey<bigint>, bigint]

	export type ScopeSelector = { readonly [selectorBrand]: true }

	export interface ScopeResource {
		readonly key: string
		readonly value: string
	}

	export interface Handle<A extends string = string> {
		readonly [handleBrand]: true
		readonly definition: PluginDefinitionAddress
		readonly action: A
		readonly defaultEffect: ActionDefinition['defaultEffect']
	}

	export interface Access {
		readonly subjectKey: string
		readonly policyRevision: number
		readonly catalogRevision: number
		/** Milliseconds since Unix epoch, or null if time alone cannot change the view. */
		readonly expiresAt: number | null
		readonly isFresh: boolean
		can(handle: Handle): boolean
		canAll(handles: readonly Handle[]): boolean
		canAny(handles: readonly Handle[]): boolean
		checkMany(handles: readonly Handle[]): readonly boolean[]
		filterAllowed<T>(items: readonly T[], permissionOf: (item: T) => Handle): T[]
	}
}

/** The provider installation slot for the default permission service mode. */
export abstract class PermissionEngine {
	static readonly access = 'owner' as const

	/** Read the currently committed catalog snapshot. */
	abstract get catalog(): PermissionEngine.Catalog

	/** Reserve the slot during init, before activating any policy store. */
	abstract provide(runtime: PermissionEngine.Runtime): void
}

export declare namespace PermissionEngine {
	export interface Action extends ActionDefinition {
		readonly definition: PluginDefinitionAddress
	}

	export type Scopes = ScopeCatalog
	export type ScopeSelectorDto = readonly {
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
		can(action: Action, context: Perm.Context): Promise<boolean>
		access(context: Perm.Context): Promise<View>
	}

	export interface View {
		readonly policyRevision: number
		readonly expiresAt: number | null
		readonly isFresh: boolean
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
