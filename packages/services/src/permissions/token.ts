import type { PluginDefinitionAddress } from '@pluxel/core'
import type { ScopeValue } from './codec'
import type {
	ActionDef,
	ActionEffect,
	PermissionText,
	PluginPermissionDeclaration,
	ScopeDef,
	ScopeTypes,
} from './definition'
import type { ScopeCatalog } from './scope'

export declare const contextBrand: unique symbol
declare const scopeEntryBrand: unique symbol
declare const selectorBrand: unique symbol

/** Declared actions and their decisions, owned by one Plugin generation. */
export abstract class Perm {
	static readonly access = 'all' as const

	/** Register the declaration once during construction or init. */
	abstract register<Scopes extends ScopeTypes, Actions extends string | number>(
		declaration: PluginPermissionDeclaration<Scopes, Actions>,
	): void

	/** Resolve true on permission and false on policy denial, withdrawal, or offline target. */
	abstract can(target: ActionDef, context: Perm.Context): Promise<boolean>

	/** Read one policy version for synchronous checks on the same event. */
	abstract access(context: Perm.Context): Promise<Perm.Access<ActionDef>>
}

export declare namespace Perm {
	export interface Context {
		readonly [contextBrand]: true
		readonly subjectKey: string
		readonly signal: AbortSignal | undefined
		with<Value extends ScopeValue>(scope: ScopeDef<Value>, value: NoInfer<Value>): Context
		with(...entries: readonly ScopeEntry[]): Context
		get<Value extends ScopeValue>(scope: ScopeDef<Value>): Value | undefined
		toScopes(): readonly ScopeResource[]
		withSignal(signal: AbortSignal): Context
	}

	/** A normalized scope value constructed by ScopeDef.of. */
	export type ScopeEntry = { readonly [scopeEntryBrand]: true }

	export type ScopeSelector = { readonly [selectorBrand]: true }

	export interface ScopeResource {
		readonly definition?: PluginDefinitionAddress
		readonly key: string
		readonly value: string
	}

	export interface Access<in A = ActionDef> {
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
		readonly label?: PermissionText
		readonly description: PermissionText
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
