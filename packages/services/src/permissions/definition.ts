import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	parsePluginDefinitionReference,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import type { ScopeCodec, ScopeType, ScopeValue, ScopeValueFor } from './codec.ts'
import type { Perm } from './token.ts'

export type ActionEffect = 'allow' | 'deny'
export type PermissionText = string | ((locale?: string) => string)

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
	readonly label?: PermissionText
	readonly description?: PermissionText
}

export interface ScopeInput<Type extends ScopeType = ScopeType> extends ScopeOptions {
	readonly type: Type
}

export type ScopeTypes = Readonly<Record<string, ScopeType>>
export type PermissionName<Key extends PropertyKey> = `${Key & (string | number)}`
export type ScopeTableInput<Scopes extends ScopeTypes = ScopeTypes> = {
	readonly [Key in keyof Scopes]: ScopeInput<Scopes[Key]>
}

export interface PluginActionInput<LocalScopeName extends string = never> {
	readonly label?: PermissionText
	readonly description: PermissionText
	readonly defaultEffect: ActionEffect
	readonly scopes?: readonly (LocalScopeName | ScopeDef<any>)[]
}

export type PluginActionTableInput<
	Actions extends string | number = string,
	LocalScopeName extends string = string,
> = Readonly<Record<Actions, PluginActionInput<LocalScopeName>>>

declare const scopeDefBrand: unique symbol
declare const actionDefBrand: unique symbol
declare const actionPatternBrand: unique symbol
declare const pluginDeclBrand: unique symbol

export interface ScopeDef<Value extends ScopeValue = ScopeValue, Key extends string = string> {
	readonly key: Key
	readonly type: ScopeType
	readonly label?: PermissionText
	readonly description?: PermissionText
	readonly definition: PluginDefinitionAddress | undefined
	readonly scopeId: string
	readonly [scopeDefBrand]: (value: Value) => Value
	eq(value: Value): Perm.ScopeSelector
	oneOf(values: readonly Value[]): Perm.ScopeSelector
	of(value: Value): Perm.ScopeEntry
}

export type ScopeTableDef<Scopes extends ScopeTypes = ScopeTypes> = {
	readonly [Key in keyof Scopes as PermissionName<Key>]: ScopeDef<
		ScopeValueFor<Scopes[Key]>,
		PermissionName<Key>
	>
}

export interface ActionDef<Action extends string = string> {
	readonly action: Action
	readonly label?: PermissionText
	readonly description: PermissionText
	readonly defaultEffect: ActionEffect
	readonly scopes?: readonly ScopeDef<any>[]
	readonly definition: PluginDefinitionAddress
	readonly [actionDefBrand]: true
}

export type ActionTableDef<Actions extends string | number = string> = {
	readonly [Name in Actions as PermissionName<Name>]: ActionDef<PermissionName<Name>>
}

export interface ActionPatternDef {
	readonly definition: PluginDefinitionAddress
	readonly pattern: string
	readonly [actionPatternBrand]: true
}

export interface PluginPermissionDeclaration<
	Scopes extends ScopeTypes = ScopeTypes,
	Actions extends string | number = string,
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

export interface ScopeIdentity {
	readonly scopeId: string
	readonly definition: PluginDefinitionAddress | undefined
	readonly key: string
	readonly codec: ScopeCodec
}

export interface ScopeDefMeta {
	readonly codec: ScopeCodec
	readonly owner: (() => ResolvedOwner) | undefined
	identity?: ScopeIdentity
}

export interface ActionDefMeta {
	readonly owner: () => ResolvedOwner
	readonly action: string
}

export interface ActionPatternMeta {
	readonly owner: () => ResolvedOwner
	readonly pattern: string
}

export interface PluginDeclarationMeta {
	readonly owner: () => ResolvedOwner
}

export const scopeDefinitions = /* @__PURE__ */ new WeakMap<object, ScopeDefMeta>()
export const actionDefs = /* @__PURE__ */ new WeakMap<object, ActionDefMeta>()
export const actionPatternDefs = /* @__PURE__ */ new WeakMap<object, ActionPatternMeta>()
export const pluginDeclarations = /* @__PURE__ */ new WeakMap<object, PluginDeclarationMeta>()

export function readScopeDefMeta(definition: unknown): ScopeDefMeta | undefined {
	if (!definition || typeof definition !== 'object') return undefined
	return scopeDefinitions.get(definition)
}

export function requireScopeDefMeta(definition: unknown): ScopeDefMeta {
	const meta = readScopeDefMeta(definition)
	if (!meta) {
		throw new TypeError('Expected a scope from definePerm.plugin or definePerm.rootScope')
	}
	return meta
}

export function definitionCodec(definition: unknown): ScopeCodec {
	return requireScopeDefMeta(definition).codec
}

export function scopeIdentity(
	scope: ScopeDef<any>,
	meta = requireScopeDefMeta(scope),
): ScopeIdentity {
	return (meta.identity ??= Object.freeze({
		scopeId: scope.scopeId,
		definition: scope.definition,
		key: scope.key,
		codec: meta.codec,
	}))
}

export function readActionDefMeta(input: unknown): ActionDefMeta | undefined {
	if (!input || typeof input !== 'object') return undefined
	return actionDefs.get(input)
}

export function assertPluginDeclaration(input: unknown): PluginDeclarationMeta {
	const meta = input && typeof input === 'object' ? pluginDeclarations.get(input) : undefined
	if (!meta) {
		throw new TypeError('Expected a permission declaration from definePerm.plugin')
	}
	return meta
}
