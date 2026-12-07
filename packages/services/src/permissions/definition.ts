import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	parsePluginDefinitionReference,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import type { ScopeCodec, ScopeType, ScopeValue, ScopeValueFor } from './codec.ts'
import type { Perm } from './token.ts'

export type ActionEffect = 'allow' | 'deny'
export type ActionDescription = string | ((locale?: string) => string)

const namePattern = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/

export function isActionName(value: unknown): value is string {
	return typeof value === 'string' && namePattern.test(value)
}

export function isScopeName(value: unknown): value is string {
	return typeof value === 'string' && namePattern.test(value)
}

export function isActionPattern(value: unknown): value is string {
	if (value === '*') return true
	if (typeof value === 'string' && value.endsWith('.*')) {
		return isActionName(value.slice(0, -2))
	}
	return isActionName(value)
}

export interface ScopeAddress {
	readonly definition?: PluginDefinitionAddress
	readonly key: string
}

/** Format a canonical permission scope identifier from an optional plugin owner and scope key. */
export function formatScopeId(
	definition: PluginDefinitionAddress | undefined,
	key: string,
): string {
	if (!isScopeName(key)) {
		throw new TypeError(`Invalid permission scope key: ${String(key)}`)
	}
	if (definition === undefined) return key
	const canonical = parsePluginDefinitionAddress(definition)
	return `${formatPluginDefinitionReference(canonical)}#${key}`
}

/** Parse a canonical permission scope identifier into its optional plugin owner and scope key. */
export function parseScopeId(scopeId: string): ScopeAddress {
	if (typeof scopeId !== 'string' || scopeId.length === 0) {
		throw new TypeError('Permission scope id must be a non-empty string')
	}
	const hashIndex = scopeId.indexOf('#')
	if (hashIndex === -1) {
		if (!isScopeName(scopeId)) {
			throw new TypeError(`Invalid permission scope id: ${scopeId}`)
		}
		return Object.freeze({ key: scopeId })
	}
	const key = scopeId.slice(hashIndex + 1)
	if (!isScopeName(key)) {
		throw new TypeError(`Invalid permission scope key in scope id: ${scopeId}`)
	}
	const definition = parsePluginDefinitionReference(scopeId.slice(0, hashIndex))
	return Object.freeze({ definition, key })
}

export type PluginOwnerTarget =
	| { address(): PluginDefinitionAddress }
	| { readonly definition: PluginDefinitionAddress }
	| PluginDefinitionAddress

export interface ResolvedOwner {
	readonly definition: PluginDefinitionAddress
	readonly definitionKey: string
}

export function createOwnerResolver(owner: PluginOwnerTarget): () => ResolvedOwner {
	if (owner === null || (typeof owner !== 'object' && typeof owner !== 'function')) {
		throw new TypeError('Permission owner must be a Plugin class, ref, or PluginDefinitionAddress')
	}
	let cached: ResolvedOwner | undefined
	const resolve = (): ResolvedOwner => {
		if (cached) return cached
		let raw: unknown
		if (typeof (owner as { address?: unknown }).address === 'function') {
			raw = (owner as { address(): PluginDefinitionAddress }).address()
		} else if ('definition' in owner) {
			raw = (owner as { readonly definition: PluginDefinitionAddress }).definition
		} else {
			raw = owner
		}
		const definition = parsePluginDefinitionAddress(raw)
		const definitionKey = formatPluginDefinitionReference(definition)
		cached = Object.freeze({ definition, definitionKey })
		return cached
	}
	if (typeof (owner as { address?: unknown }).address !== 'function') {
		if (!('definition' in owner) && !('entry' in owner && 'exportName' in owner)) {
			throw new TypeError(
				'Permission owner must be a Plugin class, ref, or PluginDefinitionAddress',
			)
		}
		resolve()
	}
	return resolve
}

export interface ScopeOptions {
	readonly label?: ActionDescription
	readonly description?: ActionDescription
}

export interface ScopeInput<
	Key extends string = string,
	Type extends ScopeType = ScopeType,
> extends ScopeOptions {
	readonly key: Key
	readonly type: Type
}

export type ScopeTableInput = Readonly<Record<string, ScopeInput>>

export interface ActionInput<Action extends string = string> {
	readonly action: Action
	readonly description: ActionDescription
	readonly defaultEffect: ActionEffect
	readonly scopes?: readonly ScopeDef<any>[]
}

export type ActionTableInput = Readonly<Record<string, ActionInput>>

export type ActionTableShape = Readonly<
	Record<
		string,
		{
			readonly action: string
			readonly description: ActionDescription
			readonly defaultEffect: ActionEffect
		}
	>
>

export interface PluginActionInput<
	LocalScopeKey extends string = never,
	Action extends string = string,
> {
	readonly action: Action
	readonly description: ActionDescription
	readonly defaultEffect: ActionEffect
	readonly scopes?: readonly (LocalScopeKey | ScopeDef<any>)[]
}

export type PluginActionTableInput<Scopes extends ScopeTableInput> = Readonly<
	Record<string, PluginActionInput<keyof Scopes & string>>
>

declare const scopeDefBrand: unique symbol
declare const scopeTableBrand: unique symbol
declare const actionDefBrand: unique symbol
declare const actionTableBrand: unique symbol
declare const actionPatternBrand: unique symbol
declare const pluginDeclBrand: unique symbol

export interface ScopeDef<Value extends ScopeValue = ScopeValue, Key extends string = string> {
	readonly key: Key
	readonly type: ScopeType
	readonly label?: ActionDescription
	readonly description?: ActionDescription
	readonly definition: PluginDefinitionAddress | undefined
	readonly scopeId: string
	readonly [scopeDefBrand]: (value: Value) => Value
	eq(value: Value): Perm.ScopeSelector
	oneOf(values: readonly Value[]): Perm.ScopeSelector
	of(value: Value): Perm.ScopeEntry
}

export type ScopeTableDef<Table extends ScopeTableInput = ScopeTableInput> = {
	readonly [Member in keyof Table]: ScopeDef<
		ScopeValueFor<Table[Member]['type']>,
		Table[Member]['key']
	>
} & { readonly [scopeTableBrand]: true }

export interface ActionDef<Action extends string = string> {
	readonly action: Action
	readonly description: ActionDescription
	readonly defaultEffect: ActionEffect
	readonly scopes?: readonly ScopeDef<any>[]
	readonly definition: PluginDefinitionAddress
	readonly [actionDefBrand]: true
}

export type ActionTableDef<Table extends ActionTableShape = ActionTableShape> = {
	readonly [Member in keyof Table]: ActionDef<Table[Member]['action']>
} & { readonly [actionTableBrand]: true }

export interface ActionPatternDef {
	readonly definition: PluginDefinitionAddress
	readonly pattern: string
	readonly [actionPatternBrand]: true
}

export interface PluginPermissionDeclaration<
	Scopes extends ScopeTableInput = ScopeTableInput,
	Actions extends ActionTableShape = ActionTableShape,
> {
	readonly scopes: ScopeTableDef<Scopes>
	readonly actions: ActionTableDef<Actions>
	pattern(pattern: string): ActionPatternDef
	readonly all: ActionPatternDef
	readonly [pluginDeclBrand]: true
}

export interface SubjectDefinition<Value extends ScopeValue> {
	readonly prefix: string
	key(value: Value): string
	parse(text: string): Value | undefined
}

export interface ScopeDefMeta {
	readonly codec: ScopeCodec
	readonly owner: (() => ResolvedOwner) | undefined
}

export interface ActionDefMeta {
	readonly owner: () => ResolvedOwner
	readonly action: string
}

export interface ActionTableMeta {
	readonly owner: () => ResolvedOwner
}

export interface ScopeTableMeta {
	readonly owner: () => ResolvedOwner
}

export interface ActionPatternMeta {
	readonly owner: () => ResolvedOwner
	readonly pattern: string
}

export interface PluginDeclarationMeta {
	readonly owner: () => ResolvedOwner
}

export const scopeDefinitions = /* @__PURE__ */ new WeakMap<object, ScopeDefMeta>()
export const scopeTableDeclarations = /* @__PURE__ */ new WeakMap<object, ScopeTableMeta>()
export const actionDefs = /* @__PURE__ */ new WeakMap<object, ActionDefMeta>()
export const actionDeclarations = /* @__PURE__ */ new WeakMap<object, ActionTableMeta>()
export const actionPatternDefs = /* @__PURE__ */ new WeakMap<object, ActionPatternMeta>()
export const pluginDeclarations = /* @__PURE__ */ new WeakMap<object, PluginDeclarationMeta>()

export function readScopeDefMeta(definition: unknown): ScopeDefMeta | undefined {
	if (!definition || typeof definition !== 'object') return undefined
	return scopeDefinitions.get(definition)
}

export function requireScopeDefMeta(definition: unknown): ScopeDefMeta {
	const meta = readScopeDefMeta(definition)
	if (!meta) {
		throw new TypeError(
			'Expected a scope declaration from definePerm.scope or definePerm.rootScope',
		)
	}
	return meta
}

export function definitionCodec(definition: unknown): ScopeCodec {
	return requireScopeDefMeta(definition).codec
}

export function assertScopeTableDeclaration(input: unknown): ScopeTableMeta {
	const meta = input && typeof input === 'object' ? scopeTableDeclarations.get(input) : undefined
	if (!meta) {
		throw new TypeError('Expected a scope table from definePerm.scopes or definePerm.plugin')
	}
	return meta
}

export function readActionDefMeta(input: unknown): ActionDefMeta | undefined {
	if (!input || typeof input !== 'object') return undefined
	return actionDefs.get(input)
}

export function assertActionDeclaration(input: unknown): ActionTableMeta {
	const meta = input && typeof input === 'object' ? actionDeclarations.get(input) : undefined
	if (!meta) {
		throw new TypeError('Expected an action table from definePerm.actions or definePerm.plugin')
	}
	return meta
}

export function assertPluginDeclaration(input: unknown): PluginDeclarationMeta {
	const meta = input && typeof input === 'object' ? pluginDeclarations.get(input) : undefined
	if (!meta) {
		throw new TypeError('Expected a permission declaration from definePerm.plugin')
	}
	return meta
}
