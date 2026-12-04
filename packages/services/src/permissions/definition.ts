import type { ScopeCodec, ScopeType, ScopeValue } from './codec.ts'

export type ActionEffect = 'allow' | 'deny'
export type ActionDescription = string | ((locale?: string) => string)

const actionPattern = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/

export function isActionName(value: unknown): value is string {
	return typeof value === 'string' && actionPattern.test(value)
}

export interface ActionDefinition<Action extends string = string> {
	readonly action: Action
	readonly description: ActionDescription
	readonly defaultEffect: ActionEffect
}

export type ActionTable = Readonly<Record<string, ActionDefinition>>

declare const actionTableBrand: unique symbol
declare const scopeDefinitionBrand: unique symbol

export type ActionDeclaration<Table extends ActionTable = ActionTable> = {
	readonly [Member in keyof Table]: Readonly<Pick<Table[Member], keyof ActionDefinition>>
} & { readonly [actionTableBrand]: true }

export interface ScopeDefinition<Value extends ScopeValue> {
	readonly key: string
	readonly type: ScopeType
	readonly [scopeDefinitionBrand]: Value
}

export interface SubjectDefinition<Value extends ScopeValue> {
	readonly prefix: string
	key(value: Value): string
	parse(text: string): Value | undefined
}

export const actionDeclarations = /* @__PURE__ */ new WeakSet<object>()
export const scopeDefinitions = /* @__PURE__ */ new WeakMap<object, ScopeCodec>()

export function assertActionDeclaration(input: unknown): asserts input is ActionDeclaration {
	if (!actionDeclarations.has(input as object)) {
		throw new TypeError('Expected an action table from definePerm.actions')
	}
}

export function definitionCodec(definition: object): ScopeCodec {
	const codec = scopeDefinitions.get(definition)
	if (!codec) throw new TypeError('Expected a scope declaration from definePerm.scope')
	return codec
}
