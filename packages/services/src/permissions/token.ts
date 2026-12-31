import type { PluginDefinitionAddress, PluginDefinitionTarget, SERVICE_ACCESS } from '@pluxel/core'

export declare const contextBrand: unique symbol
declare const scopeEntryBrand: unique symbol
declare const selectorBrand: unique symbol
declare const scopeDefBrand: unique symbol
declare const actionDefBrand: unique symbol
declare const actionPatternBrand: unique symbol
declare const pluginDeclBrand: unique symbol

/** Declared actions and their decisions, owned by one Plugin generation. */
export interface Perm {
	readonly [SERVICE_ACCESS]?: 'owner'
}

/** Declared actions and their decisions, owned by one Plugin generation. */
export abstract class Perm {
	static readonly access = 'owner' as const

	/** Register declared scopes and actions during init(). Disjoint declarations merge incrementally. */
	abstract register<Scopes extends Perm.ScopeTypes, Actions extends string | number>(
		declaration: Perm.PluginDeclaration<Scopes, Actions>,
	): void

	/** Resolve true on permission and false on policy denial, withdrawal, or offline target. */
	abstract can(target: Perm.Action, context: Perm.Context): Promise<boolean>

	/** Read one policy version for synchronous checks on the same event. */
	abstract access(context: Perm.Context): Promise<Perm.Access<Perm.Action>>
}

export declare namespace Perm {
	export type ActionEffect = 'allow' | 'deny'
	export type Text = string | ((locale?: string) => string)

	export interface ScopeAddress {
		readonly definition?: PluginDefinitionAddress
		readonly key: string
	}

	export type ScopeValue = string | number | bigint
	export type ScopeType = StringConstructor | NumberConstructor | BigIntConstructor
	export type ScopeValueFor<Type extends ScopeType> = Type extends StringConstructor
		? string
		: Type extends NumberConstructor
			? number
			: bigint

	export interface ScopeOptions {
		readonly label?: Text
		readonly description?: Text
	}

	export interface ScopeInput<Type extends ScopeType = ScopeType> extends ScopeOptions {
		readonly type: Type
	}

	export interface RootScopeInput<
		Key extends string = string,
		Type extends ScopeType = ScopeType,
	> extends ScopeInput<Type> {
		readonly key: Key
	}

	export type ScopeTypes = Readonly<Record<string, ScopeType>>
	export type PermissionName<Key extends PropertyKey> = `${Key & (string | number)}`
	export type ScopeTableInput<Scopes extends ScopeTypes = ScopeTypes> = {
		readonly [Key in keyof Scopes]: ScopeInput<Scopes[Key]>
	}

	export interface PluginActionInput<LocalScopeName extends string = never> {
		readonly label?: Text
		readonly description: Text
		readonly defaultEffect: ActionEffect
		readonly scopes?: readonly (LocalScopeName | Scope<any>)[]
	}

	export type PluginActionTableInput<
		Actions extends string | number = string,
		LocalScopeName extends string = string,
	> = Readonly<Record<Actions, PluginActionInput<LocalScopeName>>>

	export interface Scope<Value extends ScopeValue = ScopeValue, Key extends string = string> {
		readonly key: Key
		readonly type: ScopeType
		readonly label?: Text
		readonly description?: Text
		readonly definition: PluginDefinitionAddress | undefined
		readonly scopeId: string
		readonly [scopeDefBrand]: (value: Value) => Value
		eq(value: Value): ScopeSelector
		oneOf(values: readonly Value[]): ScopeSelector
		of(value: Value): ScopeEntry
	}

	export type ScopeTableDef<Scopes extends ScopeTypes = ScopeTypes> = {
		readonly [Key in keyof Scopes as PermissionName<Key>]: Scope<
			ScopeValueFor<Scopes[Key]>,
			PermissionName<Key>
		>
	}

	export interface Action<Name extends string = string> {
		readonly action: Name
		readonly label?: Text
		readonly description: Text
		readonly defaultEffect: ActionEffect
		readonly scopes?: readonly Scope<any>[]
		readonly definition: PluginDefinitionAddress
		readonly [actionDefBrand]: true
	}

	export type ActionTableDef<Actions extends string | number = string> = {
		readonly [Name in Actions as PermissionName<Name>]: Action<PermissionName<Name>>
	}

	export interface ActionPattern {
		readonly definition: PluginDefinitionAddress
		readonly pattern: string
		readonly [actionPatternBrand]: true
	}

	export interface PluginDeclaration<
		Scopes extends ScopeTypes = ScopeTypes,
		Actions extends string | number = string,
	> {
		readonly definition: PluginDefinitionAddress
		readonly scopes: ScopeTableDef<Scopes>
		readonly actions: ActionTableDef<Actions>
		pattern(pattern: string): ActionPattern
		readonly all: ActionPattern
		readonly [pluginDeclBrand]: true
	}

	export interface Subject<Value extends ScopeValue> {
		readonly prefix: string
		key(value: Value): string
		parse(text: string): Value | undefined
	}

	export interface ContextOptions {
		readonly scopes?: readonly ScopeEntry[]
		readonly signal?: AbortSignal
	}

	export interface Context {
		readonly [contextBrand]: true
		readonly subjectKey: string
		readonly signal: AbortSignal | undefined
		with<Value extends Perm.ScopeValue>(scope: Perm.Scope<Value>, value: NoInfer<Value>): Context
		with(...entries: readonly ScopeEntry[]): Context
		get<Value extends Perm.ScopeValue>(scope: Perm.Scope<Value>): Value | undefined
		toScopes(): readonly ScopeResource[]
		withSignal(signal: AbortSignal): Context
	}

	/** A normalized scope value constructed by Perm.Scope.of. */
	export type ScopeEntry = { readonly [scopeEntryBrand]: true }

	export type ScopeSelector = { readonly [selectorBrand]: true }

	export interface ScopeResource {
		readonly definition?: PluginDefinitionAddress
		readonly key: string
		readonly value: string
	}

	export interface Access<in A = Perm.Action> {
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
export interface PermissionEngine {
	readonly [SERVICE_ACCESS]?: 'owner'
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
	export type ScopeCodecName = 'stringId' | 'integerId' | 'bigintId'

	export interface ScopeCatalogEntry {
		readonly scopeId: string
		readonly definition?: PluginDefinitionAddress
		readonly key: string
		readonly ordinal: number
		readonly codec: Readonly<{
			name: ScopeCodecName
			encodeText(value: Perm.ScopeValue): string
			decodeText(text: string): Perm.ScopeValue
		}>
		readonly label?: Perm.Text
		readonly description?: Perm.Text
	}

	export interface ScopeCatalogListEntry {
		readonly scopeId: string
		readonly definition?: PluginDefinitionAddress
		readonly key: string
		readonly codec: ScopeCodecName
		readonly label?: Perm.Text
		readonly description?: Perm.Text
	}

	export interface ContextDtoOptions {
		readonly scopes?: readonly Perm.ScopeResource[]
		readonly signal?: AbortSignal
	}

	export interface ScopeCatalog {
		list(): readonly ScopeCatalogListEntry[]
		scope(address: string | Perm.ScopeAddress): ScopeCatalogEntry | undefined
		serialize(selector?: Perm.ScopeSelector): ScopeSelectorDto
		selectorFromDto(selector: ScopeSelectorDto): Perm.ScopeSelector
		resource(input: Perm.ScopeEntry | Perm.ScopeResource): Perm.ScopeResource
		contextFromDto(subjectKey: string, options?: ContextDtoOptions): Perm.Context
		contextValues(context: Perm.Context): ScopeContextValues
	}

	export interface ResolvedScopeValue {
		readonly ordinal: number
		readonly value: Perm.ScopeValue
	}

	export interface ScopeContextValues {
		readonly size: number
		at(index: number): ResolvedScopeValue
		get(ordinal: number): Perm.ScopeValue | undefined
	}

	export interface Action {
		readonly definition: PluginDefinitionAddress
		/** Dense Host-root action ordinal, stable across restarts of the same definition and action. */
		readonly ordinal: number
		readonly action: string
		readonly label?: Perm.Text
		readonly description: Perm.Text
		readonly defaultEffect: Perm.ActionEffect
		/** Canonical scopeIds (formatPermissionScopeId) declared for this action. */
		readonly scopes?: readonly string[]
	}

	export type Address = Pick<Action, 'definition' | 'action'>

	export interface Decisions {
		can(address: Address, context: Perm.Context): Promise<boolean>
		access(context: Perm.Context): Promise<Perm.Access<Address>>
	}

	export type ScopeSelectorDto = readonly {
		readonly definition?: PluginDefinitionAddress
		readonly key: string
		readonly values: readonly string[]
	}[]

	export interface Catalog {
		readonly catalogRevision: number
		readonly scopes: ScopeCatalog
		action(definition: PluginDefinitionTarget, action: string): Action | undefined
		actions(definition?: PluginDefinitionTarget): Iterable<Action>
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
